import { bgGreen, green, red, redBright } from "colorette";
import redisClient from "../config/redis.config.js";
import {
  sendPasswordResetOtp,
  sendUpdateEmailOtp,
  sendWelcomeEmail,
} from "../service/nodemailers/emailService.js";
import ApiResponse from "../utils/apiResponseHandler.js";
import bcrypt from "bcryptjs";
import { User } from "../models/user.model.js";
import { signAccessToken, signRefreshToken } from "../utils/generateTokens.js";
import { setAuthCookies, clearAuthCookies } from "../utils/setAuthCookies.js";
import { uploadToCloudinary } from "../utils/fileupload.js";
import jwt from "jsonwebtoken";
import Session from "../models/user.session.model.js";
import SecurityEvent from "../models/securityEvent.model.js";
import { clearLoginAttemptState } from "../middlewears/protectLoginBruteForce.js";
import { REFRESH_TOKEN_TTL_MS } from "../constants.js";
import {
  getCache,
  setCache,
  deleteCache,
} from "../service/redis/redis.service.js";
import {
  emailVerificationOtpKey,
  passwordResetOtpKey,
  updateEmailOtp,
  userActivityKey,
  userKey,
  userNotificationKey,
  userNotificationVersionKey,
  userSessionKey,
  usersKey,
  userStatsKey,
} from "../utils/chacheKeys.js";
import { deleteFromCloudinary } from "../service/cloudinary.service.js";
import mongoose from "mongoose";
import crypto from "crypto";

import { invalidateCacheWithAudit } from "../service/cacheInvalidationAudit.service.js";

import logger from "../loggers/index.js";
import { escapeRegex } from "../utils/escaperegex.js";

import {
  setCacheIfNotExists,
  deleteCacheIfValueMatches,
} from "../service/redis/redis.service.js";
import { welcome_email_queue } from "../queues/welcome-email.queue.js";
import { invalidateCacheSafely } from "../utils/cacheInvalidation.js";
import { revokeUserSessions } from "../services/sessionRevocation.service.js";
import UserActivity from "../models/userActivity.model.js";

const registerUser = async (req, res) => {
  //get all the values
  const { name, email, password, bio } = req.body;
  try {
    //validate the input exist or not
    if (!name || !email || !password || !bio) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "all fields are required", false));
    }

    //check already user exist on our database
    const userIsExist = await User.findOne({ email: email });
    if (userIsExist) {
      return res
        .status(409)
        .json(new ApiResponse(409, null, "User already exists", false));
    }

    //hased password
    const hashedPassword = await bcrypt.hash(password, 12);
    const user = await User.create({
      name,
      email,
      password: hashedPassword,
      bio,
    });

    if (!user) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "User not created", false));
    }

    //generate access and refresh token
    const access_token = signAccessToken(user);
    const refres_token = signRefreshToken(user);
    user.refreshTokens.push({
      token: refres_token,
      userAgent: req.headers["user-agent"],
      ip: req.ip,
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    await user.save();

    // ============================================
    // CREATE USER REGISTRATION HISTORY
    // ============================================

    try {
      await UserActivity.create({
        // Whose history?
        userId: user._id,

        // Who performed the action?
        actorUserId: user._id,

        // No target user during registration
        targetUserId: null,

        // Activity classification
        category: "ACCOUNT",
        event: "ACCOUNT_CREATED",

        // Frontend-friendly description
        description: "Your FlowDo account was successfully created.",

        // Registration succeeded
        status: "SUCCESS",

        // Related entity
        entity: {
          type: "USER",
          id: user._id,
        },

        // Safe additional information
        metadata: {
          registrationMethod: "EMAIL_PASSWORD",
          accountType: "PERSONAL",
        },

        // Request tracking
        requestId: req.id || null,

        // No separate Session model ID supplied here
        sessionId: null,

        // Action originated from API
        source: "API",

        // Only this user can see this history
        visibility: "PRIVATE",

        // Prevent duplicate records
        idempotencyKey: `account-created:${user._id}`,
      });
    } catch (historyError) {
      // History failure must not make a successful registration
      // appear unsuccessful to the client.
      console.error(
        "Failed to create account registration history:",
        historyError.message
      );
    }

    await invalidateCacheSafely({
      keys: [usersKey(1, 10, "")],
      event: "USER_REGISTERED",
      entityType: "USER",
      entityId: user._id,
      actorId: user._id,
    });

    //set tokens to cookie
    setAuthCookies(res, access_token, refres_token);

    //push into email queue
    welcome_email_queue.push(user);

    //send successfull response to the user ✅✅
    console.log(green("User created successfully"));
    return res
      .status(201)
      .json(new ApiResponse(201, user, "User created successfully", true));
  } catch (error) {
    console.log(red(`User not created : ${error.message}`));
    return res
      .status(500)
      .json(new ApiResponse(500, null, error.message, false));
  }
};

// Best-effort recording for failed credential checks.
// Apply login rate limiting before this controller to prevent abuse.
const recordFailedLogin = async (req, userId = null) => {
  try {
    await SecurityEvent.create({
      userId,
      eventType: "LOGIN_FAILED",
      source: "AUTH",
      outcome: "FAILURE",
      severity: "MEDIUM",
      ipAddress: req.ip || null,
      userAgent: req.get("user-agent")?.slice(0, 512) || null,
      requestId: req.id || null,
      metadata: {
        reason: "Login credentials were rejected",
        failureCode: "INVALID_CREDENTIALS",
      },
    });
  } catch (error) {
    // Never log passwords, tokens, or request bodies.
    console.error("Failed to persist login failure event.");
  }
};

// ==========================================================
// LOGIN USER
// ==========================================================

const loginUser = async (req, res) => {
  let mongoSession;

  try {
    // 1. Validate input.
    const { email, password } = req.body ?? {};

    if (
      typeof email !== "string" ||
      typeof password !== "string" ||
      !email.trim() ||
      !password
    ) {
      return res
        .status(400)
        .json(
          new ApiResponse(400, null, "Email and password are required", false)
        );
    }

    // 2. Normalize email.
    const normalizedEmail = email.trim().toLowerCase();

    // 3. Find user.
    const user = await User.findOne({
      email: normalizedEmail,
    });

    // Keep the public error generic to avoid account enumeration.
    if (!user) {
      await recordFailedLogin(req);

      return res
        .status(401)
        .json(
          new ApiResponse(401, null, "Email or password is incorrect", false)
        );
    }

    // 4. Verify password.
    const isPasswordCorrect = await bcrypt.compare(password, user.password);

    if (!isPasswordCorrect) {
      await recordFailedLogin(req, user._id);

      return res
        .status(401)
        .json(
          new ApiResponse(401, null, "Email or password is incorrect", false)
        );
    }

    // 5. Validate the authenticated account ID.
    if (!mongoose.isValidObjectId(user._id)) {
      return res
        .status(500)
        .json(new ApiResponse(500, null, "Unable to process login", false));
    }

    // 6. Prepare session and request metadata.
    const now = new Date();
    const sessionId = new mongoose.Types.ObjectId();

    const ipAddress = req.ip || null;
    const userAgent = req.get("user-agent")?.slice(0, 512) || null;

    const expiresAt = new Date(now.getTime() + REFRESH_TOKEN_TTL_MS);

    // 7. Generate tokens bound to this session.
    const accessToken = signAccessToken(user, sessionId);
    const refreshToken = signRefreshToken(user, sessionId);

    // 8. Hash the refresh token before persistence.
    const refreshTokenHash = crypto
      .createHash("sha256")
      .update(refreshToken)
      .digest("hex");

    // 9. Fetch safe user data before starting the transaction.
    const loggedInUser = await User.findById(user._id)
      .select("-password -refreshTokens")
      .lean()
      .exec();

    if (!loggedInUser) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Unable to authenticate user", false));
    }

    // 10. Atomically persist the session and its audit event.
    // Requires MongoDB replica set / supported sharded cluster.
    mongoSession = await mongoose.startSession();

    await mongoSession.withTransaction(async () => {
      await Session.create(
        [
          {
            _id: sessionId,
            user: user._id,
            device: "Unknown Device",
            browser: "Unknown Browser",
            os: "Unknown OS",
            ipAddress,
            userAgent,
            createdAt: now,
            lastActiveAt: now,
            expiresAt,
            refreshTokenHash,
          },
        ],
        { session: mongoSession }
      );

      await SecurityEvent.create(
        [
          {
            userId: user._id,
            eventType: "LOGIN_SUCCESS",
            source: "AUTH",
            outcome: "SUCCESS",
            severity: "LOW",
            sessionId,
            ipAddress,
            userAgent,
            requestId: req.id || null,
            metadata: {
              reason: "User authenticated successfully",
            },
            createdAt: now,
          },
        ],
        { session: mongoSession }
      );

      await UserActivity.create(
        [
          {
            // Whose activity timeline?
            userId: user._id,

            // Who performed the action?
            actorUserId: user._id,

            // Activity classification
            category: "AUTHENTICATION",
            event: "LOGIN_SUCCESS",

            // Human-readable description
            description: "You successfully logged in to your account.",

            // Operation status
            status: "SUCCESS",

            // User identity at the time of login
            actorSnapshot: {
              userId: user._id,
              name: loggedInUser.name,
              profileImage: loggedInUser.profileImage || null,
            },

            // Related resource
            entity: {
              type: "SESSION",
              id: sessionId,
            },

            // Additional safe information
            metadata: {
              authenticationMethod: "PASSWORD",
              device: "Unknown Device",
              browser: "Unknown Browser",
              os: "Unknown OS",
            },

            // Request correlation
            requestId: req.id || null,

            // Associated session
            sessionId,

            source: "API",
            visibility: "PRIVATE",

            // Prevent duplicate records for this login operation
            idempotencyKey: `login:${sessionId.toString()}`,

            occurredAt: now,
          },
        ],
        { session: mongoSession }
      );
    });

    // 11. Clear brute-force tracking after successful authentication.
    // A Redis cleanup failure must not misreport the login as failed.
    try {
      await clearLoginAttemptState(req);
    } catch (error) {
      console.error("Failed to clear login-attempt state.");
    }

    // 12. Set cookies only after the database transaction commits.
    setAuthCookies(res, accessToken, refreshToken);

    // 13. Return the safe user object.
    return res
      .status(200)
      .json(new ApiResponse(200, loggedInUser, "User login successful", true));
  } catch (error) {
    // Log operational details only in server-side monitoring.
    console.error("Login operation failed.");

    return res
      .status(500)
      .json(new ApiResponse(500, null, "Login failed", false));
  } finally {
    if (mongoSession) {
      await mongoSession.endSession();
    }
  }
};

// ==========================================================
// LOGOUT USER
// ==========================================================

const logoutUser = async (req, res) => {
  const cookieOptions = {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
  };

  let mongoSession;

  try {
    // ============================================
    // 1. GET AUTHENTICATED USER AND SESSION
    // ============================================

    const userId = req.user?.userId;
    const sessionId = req.user?.sessionId;

    if (!userId || !sessionId) {
      res.clearCookie("accessToken", cookieOptions);
      res.clearCookie("refreshToken", cookieOptions);

      return res
        .status(401)
        .json(
          new ApiResponse(
            401,
            null,
            "Authentication session is required",
            false
          )
        );
    }

    if (
      !mongoose.Types.ObjectId.isValid(userId) ||
      !mongoose.Types.ObjectId.isValid(sessionId)
    ) {
      res.clearCookie("accessToken", cookieOptions);
      res.clearCookie("refreshToken", cookieOptions);

      return res
        .status(401)
        .json(
          new ApiResponse(401, null, "Invalid authentication session", false)
        );
    }

    const now = new Date();

    // ============================================
    // 2. START MONGODB TRANSACTION
    // ============================================

    mongoSession = await mongoose.startSession();

    let sessionRevoked = false;

    await mongoSession.withTransaction(async () => {
      // ============================================
      // 3. REVOKE CURRENT SESSION
      // ============================================

      const revokedSession = await Session.updateOne(
        {
          _id: sessionId,
          user: userId,
          revokedAt: null,
        },
        {
          $set: {
            revokedAt: now,
          },
        },
        {
          session: mongoSession,
        }
      );

      // No active session was found.
      // Avoid creating duplicate logout activities.
      if (revokedSession.modifiedCount === 0) {
        return;
      }

      sessionRevoked = true;

      // ============================================
      // 4. FETCH ACTOR SNAPSHOT
      // ============================================

      const user = await User.findById(userId)
        .select("name profileImage")
        .session(mongoSession)
        .lean();

      // ============================================
      // 5. CREATE USER ACTIVITY
      // ============================================

      await UserActivity.create(
        [
          {
            userId: userId,

            actorUserId: userId,

            category: "AUTHENTICATION",

            event: "LOGOUT",

            description: "You logged out of your account.",

            status: "SUCCESS",

            actorSnapshot: user
              ? {
                  userId: user._id,
                  name: user.name,
                  profileImage: user.profileImage || null,
                }
              : null,

            entity: {
              type: "SESSION",
              id: sessionId,
            },

            metadata: {
              reason: "USER_LOGOUT",
              sessionRevoked: true,
            },

            requestId: req.id || null,

            sessionId: sessionId,

            source: "API",

            visibility: "PRIVATE",

            idempotencyKey: `logout:${sessionId}`,

            occurredAt: now,
          },
        ],
        {
          session: mongoSession,
        }
      );
    });

    // ============================================
    // 6. INVALIDATE SESSION CACHE
    // ============================================

    if (sessionRevoked) {
      try {
        await invalidateCacheSafely({
          keys: [userSessionKey(userId)],
          event: "USER_SESSION_REVOKED",
          entityType: "SESSION",
          entityId: sessionId,
          actorId: userId,
        });
      } catch (cacheError) {
        console.error("Logout cache invalidation failed.");
      }
    }

    // ============================================
    // 7. CLEAR AUTHENTICATION COOKIES
    // ============================================

    res.clearCookie("accessToken", cookieOptions);
    res.clearCookie("refreshToken", cookieOptions);

    // ============================================
    // 8. SEND RESPONSE
    // ============================================

    return res
      .status(200)
      .json(new ApiResponse(200, null, "User logged out successfully", true));
  } catch (error) {
    console.error("Logout failed:", error.message);

    // Best-effort cookie cleanup.
    res.clearCookie("accessToken", cookieOptions);
    res.clearCookie("refreshToken", cookieOptions);

    return res
      .status(500)
      .json(
        new ApiResponse(
          500,
          null,
          "Logout could not be completed. Please try again.",
          false
        )
      );
  } finally {
    if (mongoSession) {
      await mongoSession.endSession();
    }
  }
};

const sendPasswordResetOTP = async (req, res) => {
  const genericMessage =
    "If an account exists with this email, password reset instructions will be sent.";

  let user = null;

  // ============================================
  // ACTIVITY LOGGER
  // ============================================

  const recordPasswordResetActivity = async (status) => {
    try {
      const requestId = req.id || crypto.randomUUID();

      await UserActivity.create({
        userId: user._id,

        // Password reset is an unauthenticated action.
        actorUserId: null,

        // Account owner affected by this request.
        targetUserId: user._id,

        category: "SECURITY",

        event: "PASSWORD_RESET_REQUESTED",

        description:
          status === "SUCCESS"
            ? "Password reset OTP email was sent."
            : "Password reset OTP email delivery failed.",

        status,

        targetSnapshot: {
          userId: user._id,
          name: user.name,
          profileImage: user.profileImage || null,
        },

        entity: {
          type: "USER",
          id: user._id,
        },

        metadata: {
          method: "EMAIL_OTP",
          deliveryStatus: status === "SUCCESS" ? "SENT" : "FAILED",
        },

        requestId,

        sessionId: null,

        source: "API",

        visibility: "PRIVATE",

        idempotencyKey: `password-reset-request:${user._id}:${requestId}`,

        occurredAt: new Date(),
      });
    } catch (activityError) {
      // Activity failure must not break password reset.
      console.error(
        "Password reset activity logging failed:",
        activityError.message
      );
    }
  };

  try {
    // ============================================
    // 1. VALIDATE AND NORMALIZE EMAIL
    // ============================================

    const email = req.body?.email;

    if (typeof email !== "string" || !email.trim()) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Valid email is required", false));
    }

    const normalizedEmail = email.trim().toLowerCase();

    // ============================================
    // 2. FIND USER
    // ============================================

    user = await User.findOne({
      email: normalizedEmail,
    }).select("_id name email profileImage");

    // ============================================
    // 3. PREVENT EMAIL ENUMERATION
    // ============================================

    if (!user) {
      return res
        .status(200)
        .json(new ApiResponse(200, null, genericMessage, true));
    }

    const emailKey = user.email.toLowerCase();

    const otpKey = passwordResetOtpKey(emailKey);

    const cooldownKey = `password:cooldown:${emailKey}`;

    // ============================================
    // 4. PREVENT REPEATED OTP REQUESTS
    // ============================================

    const cooldown = await setCache(cooldownKey, "1", {
      EX: 60,
      NX: true,
    });

    if (cooldown !== "OK") {
      return res
        .status(429)
        .json(
          new ApiResponse(
            429,
            null,
            "Please wait before requesting another OTP",
            false
          )
        );
    }

    // ============================================
    // 5. GENERATE SECURE OTP
    // ============================================

    const passwordResetOTP = crypto.randomInt(100000, 1000000).toString();

    // ============================================
    // 6. HASH OTP
    // ============================================

    const hashedOTP = await bcrypt.hash(passwordResetOTP, 10);

    // ============================================
    // 7. STORE OTP IN REDIS
    // ============================================

    await setCache(otpKey, hashedOTP, {
      EX: 300,
    });

    // ============================================
    // 8. SEND PASSWORD RESET EMAIL
    // ============================================

    try {
      await sendPasswordResetOtp(user, passwordResetOTP);
    } catch (emailError) {
      // Remove OTP if email delivery fails.
      await deleteCache(otpKey);

      console.error("Password reset email failed:", emailError.message);

      // Record failed password reset request.
      await recordPasswordResetActivity("FAILED");

      return res
        .status(200)
        .json(new ApiResponse(200, null, genericMessage, true));
    }

    // ============================================
    // 9. RECORD SUCCESSFUL ACTIVITY
    // ============================================

    await recordPasswordResetActivity("SUCCESS");

    // ============================================
    // 10. SAFE RESPONSE
    // ============================================

    return res
      .status(200)
      .json(new ApiResponse(200, null, genericMessage, true));
  } catch (error) {
    console.error("sendPasswordResetOTP error:", error.message);

    return res
      .status(500)
      .json(
        new ApiResponse(
          500,
          null,
          "Unable to process your password reset request",
          false
        )
      );
  }
};

const verifyPasswordResetOtp = async (req, res) => {
  const { email, otp } = req.body;
  try {
    //STEP:1 OTP IS GIVEN
    if (!otp || !email) {
      return res
        .status(400)
        .json(
          new ApiResponse(400, null, "both OTP and email is required", false)
        );
    }
    //STEP:2 FIND USER
    const user = await User.findOne({ email });
    if (!user) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "User not found", false));
    }

    //STEP:3 CHECK IS OTP IN THE DATABASE OR NOT
    if (!user.passwordResetToken) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "No password reset OTP found", false));
    }

    //CHECK THE EXPIRATION DATE OF PASSWORD REST OTP
    if (
      !user.passwordResetTokenExpires ||
      user.passwordResetTokenExpires < Date.now()
    ) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "OTP has expired", false));
    }

    //STEP:4 DECODE THE HASHED OTP FROM DATABASE
    const checkOtp = await bcrypt.compare(otp, user.passwordResetToken);
    if (!checkOtp) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid OTP", false));
    }

    //STEP5:CLEAR THE PASSWORD RESET OTP FROM DATABASE
    user.passwordResetToken = undefined;
    user.passwordResetTokenExpires = undefined;
    user.isPasswordResetOtpVerified = true;
    await user.save();

    // OTP verified...
    const resetToken = jwt.sign(
      {
        userId: user._id,
        purpose: "password-reset",
      },
      process.env.RESET_PASSWORD_SECRET,
      {
        expiresIn: "10m",
      }
    );

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          resetToken,
        },
        "OTP verified successfully",
        true
      )
    );
  } catch (error) {
    return res
      .status(500)
      .json(new ApiResponse(500, null, error.message, false));
  }
};

const forgotPassword = async (req, res) => {
  const { resetToken, newPassword } = req.body;

  try {
    // STEP 1: Validate input
    if (!resetToken || !newPassword) {
      return res
        .status(400)
        .json(
          new ApiResponse(
            400,
            null,
            "Reset token and new password are required",
            false
          )
        );
    }

    // STEP 2: Verify reset token
    let decoded;

    try {
      decoded = jwt.verify(resetToken, process.env.RESET_PASSWORD_SECRET);
    } catch (error) {
      return res
        .status(401)
        .json(
          new ApiResponse(401, null, "Reset token expired or invalid", false)
        );
    }

    // STEP 3: Verify token purpose
    if (decoded.purpose !== "password-reset") {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Invalid reset token", false));
    }

    // STEP 4: Find user
    const user = await User.findById(decoded.userId);

    if (!user) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "User not found", false));
    }

    // STEP 5: Hash new password
    user.password = await bcrypt.hash(newPassword, 12);

    // STEP 6: Save updated password
    await user.save();

    // STEP 7: Revoke ALL active sessions
    const revocationResult = await revokeUserSessions({
      userId: user._id,
    });

    // STEP 8: Record password reset activity
    try {
      await UserActivity.create({
        userId: user._id,
        actorUserId: user._id,

        category: "SECURITY",
        event: "PASSWORD_RESET_COMPLETED",

        description: "Account password was successfully reset.",

        status: "SUCCESS",

        actorSnapshot: {
          userId: user._id,
          name: user.name,
          profileImage: user.profileImage || null,
        },

        entity: {
          type: "USER",
          id: user._id,
        },

        metadata: {
          revokedSessions: revocationResult.revokedCount,
          requiresLogin: true,
        },

        requestId: req.requestId || req.id || null,

        sessionId: null,

        source: "API",
        visibility: "PRIVATE",
      });
    } catch (activityError) {
      console.error(
        "Password reset activity logging failed:",
        activityError.message
      );
    }

    // STEP 9: Invalidate Redis session cache
    try {
      await invalidateCacheWithAudit({
        keys: [userSessionKey(user._id.toString())],
        event: "USER_PASSWORD_RESET",
        entityType: "USER",
        entityId: user._id.toString(),
        actorId: user._id.toString(),
      });
    } catch (cacheError) {
      console.error(
        "Password reset cache invalidation failed:",
        cacheError.message
      );
    }

    // STEP 10: Success response
    return res.status(200).json(
      new ApiResponse(
        200,
        {
          revokedSessions: revocationResult.revokedCount,
          requiresLogin: true,
        },
        "Password reset successfully. Please login again.",
        true
      )
    );
  } catch (error) {
    console.error("Forgot password error:", error.message);

    return res
      .status(500)
      .json(new ApiResponse(500, null, "Unable to reset password", false));
  }
};

const changePassword = async (req, res) => {
  const { oldPassword, newPassword } = req.body;

  try {
    // STEP 1: Validate input
    if (!oldPassword || !newPassword) {
      return res
        .status(400)
        .json(
          new ApiResponse(
            400,
            null,
            "Old password and new password are required",
            false
          )
        );
    }

    // STEP 2: Find user
    const user = await User.findById(req.user.userId);

    if (!user) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "User not found", false));
    }

    // STEP 3: Verify current password
    const isOldPasswordCorrect = await bcrypt.compare(
      oldPassword,
      user.password
    );

    if (!isOldPasswordCorrect) {
      return res
        .status(401)
        .json(
          new ApiResponse(401, null, "Current password is incorrect", false)
        );
    }

    // STEP 4: Ensure new password is different
    const isSamePassword = await bcrypt.compare(newPassword, user.password);

    if (isSamePassword) {
      return res
        .status(400)
        .json(
          new ApiResponse(
            400,
            null,
            "New password must be different from current password",
            false
          )
        );
    }

    // STEP 5: Hash new password
    user.password = await bcrypt.hash(newPassword, 12);

    // STEP 6: Save password
    await user.save();

    // STEP 7: Revoke all OTHER sessions
    const result = await revokeUserSessions({
      userId: user._id,
      excludeSessionId: req.user.sessionId,
    });

    // STEP 8: Record password change activity
    try {
      await UserActivity.create({
        userId: user._id,
        actorUserId: user._id,

        category: "SECURITY",
        event: "PASSWORD_CHANGED",

        description: "Account password was successfully changed.",

        status: "SUCCESS",

        actorSnapshot: {
          userId: user._id,
          name: user.name,
          profileImage: user.profileImage || null,
        },

        entity: {
          type: "USER",
          id: user._id,
        },

        metadata: {
          revokedSessions: result.revokedCount,
          currentSessionPreserved: true,
        },

        requestId: req.requestId || req.id || null,

        sessionId: req.user.sessionId || null,

        source: "API",
        visibility: "PRIVATE",
      });
    } catch (activityError) {
      console.error(
        "Password change activity logging failed:",
        activityError.message
      );
    }

    // STEP 9: Invalidate session-related cache
    try {
      await invalidateCacheWithAudit({
        keys: [userSessionKey(user._id.toString())],
        event: "USER_PASSWORD_CHANGED",
        entityType: "USER",
        entityId: user._id.toString(),
        actorId: user._id.toString(),
      });
    } catch (cacheError) {
      console.error("Session cache invalidation failed:", cacheError.message);
    }

    // STEP 10: Success response
    return res.status(200).json(
      new ApiResponse(
        200,
        {
          revokedSessions: result.revokedCount,
          currentSessionPreserved: true,
        },
        "Password changed successfully. Other devices have been logged out.",
        true
      )
    );
  } catch (error) {
    console.error("Change password error:", error.message);

    return res
      .status(500)
      .json(new ApiResponse(500, null, "Unable to change password", false));
  }
};

// TODO:SEPRATE THE CODE OF THIS CONTROLLER IN GOO WAY

const ACCESS_SECRET = process.env.JWT_ACCESS_SECRET;
const REFRESH_SECRET = process.env.JWT_REFRESH_SECRET;

if (!ACCESS_SECRET || !REFRESH_SECRET) {
  throw new Error("JWT secrets must be configured");
}

const hashToken = (token) =>
  crypto.createHash("sha256").update(token, "utf8").digest("hex");

const hashesMatch = (incomingHash, storedHash) => {
  if (typeof storedHash !== "string" || !/^[a-f0-9]{64}$/i.test(storedHash)) {
    return false;
  }

  return crypto.timingSafeEqual(
    Buffer.from(incomingHash, "hex"),
    Buffer.from(storedHash, "hex")
  );
};

const unauthorized = (res, message) =>
  res.status(401).json(new ApiResponse(401, null, message, false));

const clearCookiesAndReject = (res, message) => {
  clearAuthCookies(res);
  return unauthorized(res, message);
};

// Never log raw access or refresh tokens.
const logSuspiciousRefresh = ({ userId, sessionId, req }) => {
  console.warn(
    JSON.stringify({
      event: "REFRESH_TOKEN_REUSE_SUSPECTED",
      userId: String(userId),
      sessionId: String(sessionId),
      ipAddress: req.ip,
      userAgent: req.get("user-agent"),
      timestamp: new Date().toISOString(),
    })
  );
};

const refreshAccessToken = async (req, res) => {
  const incomingToken = req.cookies?.refreshToken;

  if (!incomingToken) {
    clearAuthCookies(res);

    return unauthorized(res, "Refresh token is required. Please log in again.");
  }

  let decoded;

  try {
    decoded = jwt.verify(incomingToken, REFRESH_SECRET, {
      algorithms: ["HS256"],
    });
  } catch (error) {
    clearAuthCookies(res);

    const message =
      error.name === "TokenExpiredError"
        ? "Refresh token expired. Please log in again."
        : "Invalid refresh token. Please log in again.";

    return unauthorized(res, message);
  }

  if (
    !decoded ||
    typeof decoded === "string" ||
    !decoded.userId ||
    !decoded.sessionId ||
    !mongoose.isValidObjectId(decoded.userId) ||
    !mongoose.isValidObjectId(decoded.sessionId) ||
    typeof decoded.jti !== "string" ||
    !decoded.jti
  ) {
    return clearCookiesAndReject(res, "Invalid refresh token payload.");
  }

  const now = new Date();
  const incomingHash = hashToken(incomingToken);

  try {
    const userExists = await User.exists({
      _id: decoded.userId,
    });

    if (!userExists) {
      return clearCookiesAndReject(
        res,
        "Invalid refresh token. Please log in again."
      );
    }

    const session = await Session.findOne({
      _id: decoded.sessionId,
      user: decoded.userId,
      revokedAt: null,
      expiresAt: { $gt: now },
    }).select("+refreshTokenHash");

    if (!session) {
      return clearCookiesAndReject(
        res,
        "Session expired or revoked. Please log in again."
      );
    }

    // A valid signed token with a different current hash
    // is suspicious. Revoke only this affected session.
    if (!hashesMatch(incomingHash, session.refreshTokenHash)) {
      const revokeResult = await Session.updateOne(
        {
          _id: session._id,
          user: decoded.userId,
          revokedAt: null,
          refreshTokenHash: session.refreshTokenHash,
        },
        {
          $set: { revokedAt: new Date() },
        }
      );

      if (revokeResult.modifiedCount === 1) {
        logSuspiciousRefresh({
          userId: decoded.userId,
          sessionId: decoded.sessionId,
          req,
        });

        await invalidateCacheSafely({
          keys: [userSessionKey(decoded.userId)],
          event: "REFRESH_TOKEN_REUSE_SUSPECTED",
          entityType: "SESSION",
          entityId: String(session._id),
          actorId: String(decoded.userId),
        });
      }

      return clearCookiesAndReject(
        res,
        "Refresh token reuse suspected. Please log in again."
      );
    }

    const user = { _id: decoded.userId };
    const sessionId = session._id;

    const newAccessToken = signAccessToken(user, sessionId);
    const newRefreshToken = signRefreshToken(user, sessionId);
    const newRefreshHash = hashToken(newRefreshToken);

    // Prevent accidental no-op rotation.
    if (newRefreshHash === incomingHash) {
      throw new Error("Refresh-token rotation generated an identical token");
    }

    const updatedSession = await Session.findOneAndUpdate(
      {
        _id: session._id,
        user: decoded.userId,
        revokedAt: null,
        expiresAt: { $gt: new Date() },
        refreshTokenHash: incomingHash,
      },
      {
        $set: {
          refreshTokenHash: newRefreshHash,
          expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
          lastActiveAt: new Date(),
        },
      },
      {
        new: true,
        runValidators: true,
      }
    ).select("_id");

    if (!updatedSession) {
      // Another request may have rotated the token first.
      // Reject this request; do not issue its generated tokens.
      clearAuthCookies(res);

      return unauthorized(
        res,
        "Refresh request could not be completed. Please log in again."
      );
    }

    setAuthCookies(res, newAccessToken, newRefreshToken);

    return res
      .status(200)
      .json(
        new ApiResponse(
          200,
          { accessToken: newAccessToken },
          "Access token refreshed successfully",
          true
        )
      );
  } catch (error) {
    // Database failures are not proof of token theft.
    console.error("refreshAccessToken error:", error.message);

    clearAuthCookies(res);

    return res
      .status(503)
      .json(
        new ApiResponse(
          503,
          null,
          "Authentication service temporarily unavailable",
          false
        )
      );
  }
};

const updateUserProfile = async (req, res) => {
  try {
    // STEP 1: Get data from request
    const { name, email, bio } = req.body;
    const { id } = req.params;

    //VALIDATE THE ID
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid id", false));
    }

    // STEP 2: Validate required fields
    if (!name?.trim() || !email?.trim()) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Name and email are required", false));
    }

    // STEP 3: Normalize input
    const normalizedName = name.trim();
    const normalizedEmail = email.trim().toLowerCase();
    const normalizedBio = bio?.trim() || "";

    // STEP 4: Find user
    const existingUser = await User.findById(id);

    if (!existingUser) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "User not found", false));
    }

    // STEP 5: Check duplicate email
    const duplicateEmail = await User.findOne({
      email: normalizedEmail,
      _id: { $ne: id },
    });

    if (duplicateEmail) {
      return res
        .status(409)
        .json(new ApiResponse(409, null, "Email already exists", false));
    }

    // Keep old image information
    const oldProfileImage = existingUser.profileImage;

    // STEP 6: Upload new profile image if provided
    let newProfileImage = existingUser.profileImage;

    if (req.file) {
      const result = await uploadToCloudinary(req.file.buffer);

      newProfileImage = {
        url: result.secure_url,
        publicId: result.public_id,
      };
    }

    // STEP 7: Update user
    existingUser.name = normalizedName;
    existingUser.email = normalizedEmail;
    existingUser.bio = normalizedBio;
    existingUser.profileImage = newProfileImage;

    const user = await existingUser.save();

    // STEP 8: Remove sensitive fields from response
    user.password = undefined;
    user.refreshTokens = undefined;
    user.passwordResetToken = undefined;
    user.passwordResetTokenExpires = undefined;

    // STEP 9: Invalidate user profile cache

    // STEP 9: Invalidate user profile cache + audit

    const auditResult = await invalidateCacheWithAudit({
      keys: [userKey(id)],
      event: "USER_PROFILE_UPDATED",
      entityType: "USER",
      entityId: id,
      actorId: req.user.userId,
    });

    if (!auditResult.success) {
      console.error("Profile updated, but cache invalidation failed:", id);
    }

    // STEP 10: Delete old Cloudinary image
    // Only delete if a new image was uploaded
    // and an old image actually existed.
    if (
      req.file &&
      oldProfileImage?.publicId &&
      oldProfileImage.publicId !== newProfileImage.publicId
    ) {
      try {
        await deleteFromCloudinary(oldProfileImage.publicId);
      } catch (cloudinaryError) {
        console.error(
          `Old profile image deletion failed: ${cloudinaryError.message}`
        );
      }
    }

    // STEP 11: Record profile activity
    if (changedFields.length > 0) {
      try {
        await UserActivity.create({
          userId: user._id,
          actorUserId: req.user.userId,

          category: "ACCOUNT",
          event: "PROFILE_UPDATED",

          description: "Account profile information was updated.",

          status: "SUCCESS",

          actorSnapshot: {
            userId: user._id,
            name: user.name,
            profileImage: user.profileImage?.url || null,
          },

          entity: {
            type: "USER",
            id: user._id,
          },

          metadata: {
            changedFields,
          },

          requestId: req.requestId || req.id || null,
          sessionId: req.user.sessionId || null,

          source: "API",
          visibility: "PRIVATE",
        });
      } catch (activityError) {
        console.error(
          "Profile activity logging failed:",
          activityError.message
        );
      }
    }

    // STEP 12: Record profile image activity
    if (profileImageChanged) {
      try {
        await UserActivity.create({
          userId: user._id,
          actorUserId: req.user.userId,

          category: "ACCOUNT",
          event: "PROFILE_IMAGE_UPDATED",

          description: "Account profile image was updated.",

          status: "SUCCESS",

          actorSnapshot: {
            userId: user._id,
            name: user.name,
            profileImage: user.profileImage?.url || null,
          },

          entity: {
            type: "USER",
            id: user._id,
          },

          metadata: {
            imageUpdated: true,
          },

          requestId: req.requestId || req.id || null,
          sessionId: req.user.sessionId || null,

          source: "API",
          visibility: "PRIVATE",
        });
      } catch (activityError) {
        console.error(
          "Profile image activity logging failed:",
          activityError.message
        );
      }
    }

    // STEP 11: Return success response
    return res
      .status(200)
      .json(new ApiResponse(200, user, "Profile updated successfully", true));
  } catch (error) {
    console.error(`Profile update error: ${error.message}`);

    return res
      .status(500)
      .json(new ApiResponse(500, null, "Failed to update profile", false));
  }
};

// other users profile
const getUserProfile = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid user ID", false));
    }

    const cacheKey = userKey(id);

    // Check Redis cache first
    const cachedUser = await getCache(cacheKey);

    if (cachedUser) {
      return res
        .status(200)
        .json(
          new ApiResponse(
            200,
            cachedUser,
            "User profile fetched successfully",
            true
          )
        );
    }

    // Cache miss → fetch from MongoDB
    const user = await User.findById(id)
      .select(
        "-password -refreshTokens -passwordResetToken -passwordResetTokenExpires"
      )
      .lean();

    if (!user) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "User not found", false));
    }

    // Store user in Redis
    await setCache(cacheKey, user, 300);

    return res
      .status(200)
      .json(
        new ApiResponse(200, user, "User profile fetched successfully", true)
      );
  } catch (error) {
    return res
      .status(500)
      .json(new ApiResponse(500, null, error.message, false));
  }
};

const getAllUsers = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const search = req.query.search?.trim() || "";

    const skip = (page - 1) * limit;

    // Create unique cache key for pagination + search
    const cacheKey = usersKey(page, limit, search);

    // Check Redis cache first
    const cachedUsers = await getCache(cacheKey);

    if (cachedUsers) {
      return res
        .status(200)
        .json(
          new ApiResponse(200, cachedUsers, "Users fetched successfully", true)
        );
    }

    // Build search query
    const searchQuery = search
      ? {
          $or: [
            {
              name: {
                $regex: search,
                $options: "i",
              },
            },
            {
              email: {
                $regex: search,
                $options: "i",
              },
            },
          ],
        }
      : {};

    // Fetch users and total count
    const [users, total] = await Promise.all([
      User.find(searchQuery)
        .select(
          "-password -refreshToken -passwordResetToken -passwordResetTokenExpires"
        )
        .skip(skip)
        .limit(limit)
        .lean(),

      User.countDocuments(searchQuery),
    ]);

    // Prepare response data
    const responseData = {
      users,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };

    // Store complete response in Redis
    await setCache(cacheKey, responseData, 300);

    return res
      .status(200)
      .json(
        new ApiResponse(200, responseData, "Users fetched successfully", true)
      );
  } catch (error) {
    return res
      .status(500)
      .json(new ApiResponse(500, null, error.message, false));
  }
};

//requested user profile
const getCurrentUser = async (req, res) => {
  try {
    const userId = req.user.userId;
    let cacheKey = userKey(userId);
    let cachedUser = await getCache(cacheKey);
    if (cachedUser) {
      return res
        .status(200)
        .json(
          new ApiResponse(
            200,
            cachedUser,
            "Get current user profile successfully",
            true
          )
        );
    }
    //STEP:1 FIND USER BY ID
    const user = await User.findById(userId)
      .select(
        "-password -refreshToken -passwordResetToken -passwordResetTokenExpires"
      )
      .lean();
    //STEP:2 VALIDATE THE USER EXIST OR NOT
    if (!user) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "User not found", false));
    }

    await setCache(cacheKey, user, 300); // Cache the user data for 5 minutes

    //STEP:3 RETURN SUCCESS RESPONSE TO THE USER
    return res
      .status(200)
      .json(
        new ApiResponse(
          200,
          user,
          "Get current user profile successfully",
          true
        )
      );
  } catch (error) {
    return res
      .status(500)
      .json(new ApiResponse(500, null, error.message, false));
  }
};

/**
 * @route   DELETE /api/users/me
 * @access  Private (authMiddleware -> rateLimiter -> reAuthentication)
 * @desc    Soft-deletes the authenticated user's account, revokes sessions
 *          and invalidates all related Redis cache entries.
 *          Permanent purge is handled by a background job after the grace period.
 */

// * -------------------------------------------------pending understand this ------------------------------------------------------------------------

const deleteMyAccount = async (req, res, next) => {
  const GRACE_PERIOD_DAYS = 30;
  const MS_IN_DAY = 24 * 60 * 60 * 1000;
  const SCAN_COUNT = 100;

  const userId = String(req.user.userId);

  try {
    const now = new Date();

    // 1. Atomic, idempotent soft delete
    const user = await User.findOneAndUpdate(
      { _id: userId, isDeleted: { $ne: true } },
      {
        $set: {
          isDeleted: true,
          deletedAt: now,
          scheduledPurgeAt: new Date(
            now.getTime() + GRACE_PERIOD_DAYS * MS_IN_DAY
          ),
          refreshTokens: [],
        },
      },
      {
        new: false,
        select: "_id email name profileImage",
      }
    ).lean();

    if (!user) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "User not found", false));
    }

    // 2. Record account deletion activity
    try {
      await UserActivity.create({
        userId: user._id,
        actorUserId: user._id,
        targetUserId: user._id,

        category: "ACCOUNT",
        event: "ACCOUNT_DELETION_REQUESTED",

        description:
          "Account deletion requested. The account is scheduled for permanent deletion after 30 days.",

        status: "SUCCESS",

        actorSnapshot: {
          userId: user._id,
          name: user.name || "User",
          profileImage: user.profileImage || null,
        },

        targetSnapshot: {
          userId: user._id,
          name: user.name || "User",
          profileImage: user.profileImage || null,
        },

        entity: {
          type: "USER",
          id: user._id,
        },

        metadata: {
          gracePeriodDays: GRACE_PERIOD_DAYS,
          scheduledPurgeAt: new Date(
            now.getTime() + GRACE_PERIOD_DAYS * MS_IN_DAY
          ),
        },

        requestId: req.id || null,

        sessionId: mongoose.Types.ObjectId.isValid(req.user.sessionId)
          ? req.user.sessionId
          : null,

        source: "API",
        visibility: "PRIVATE",

        idempotencyKey: `account-deletion:${user._id}:${now.getTime()}`,

        occurredAt: now,
      });
    } catch (activityError) {
      // Activity logging must not undo a successful account deletion.
      logger.error("Failed to record account deletion activity", {
        userId,
        error: activityError.message,
      });
    }

    // 3. Clear authentication cookies
    clearAuthCookies(res);

    // 4. Cache invalidation (best effort)
    const deleteByPattern = async (pattern) => {
      const stream = redisClient.scanStream({
        match: pattern,
        count: SCAN_COUNT,
      });

      for await (const keys of stream) {
        if (keys.length) {
          await redisClient.unlink(...keys);
        }
      }
    };

    const cacheResults = await Promise.allSettled([
      // Exact keys
      deleteCache(userKey(userId)),
      deleteCache(userStatsKey(userId)),
      deleteCache(userNotificationVersionKey(userId)),
      deleteCache(updateEmailOtp(userId)),

      // Email-scoped OTPs
      deleteCache(emailVerificationOtpKey(user.email)),
      deleteCache(passwordResetOtpKey(user.email)),

      // Pattern-based keys
      deleteByPattern(`user:activity:${userId}:*`),
      deleteByPattern(`user:notifications:${userId}:*`),
      deleteByPattern("users:profile:*"),
    ]);

    cacheResults.forEach((result, index) => {
      if (result.status === "rejected") {
        logger.error("Cache invalidation failed on account deletion", {
          userId,
          step: index,
          error: result.reason?.message,
        });
      }
    });

    // 5. Log successful deletion request
    logger.info("Account soft-deleted", {
      userId,
      ip: req.ip,
    });

    return res
      .status(200)
      .json(new ApiResponse(200, null, "Account deleted successfully", true));
  } catch (error) {
    logger.error("deleteMyAccount failed", {
      userId,
      error: error.message,
    });

    return next(error);
  }
};

const searchUser = async (req, res) => {
  try {
    const { q, page = "1", limit = "10" } = req.query;

    // 1. Validate search query
    if (typeof q !== "string" || !q.trim()) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Search query is required", false));
    }

    const searchQuery = q.trim();

    if (searchQuery.length < 2 || searchQuery.length > 50) {
      return res
        .status(400)
        .json(
          new ApiResponse(
            400,
            null,
            "Search query must be between 2 and 50 characters",
            false
          )
        );
    }

    // 2. Validate pagination
    const currentPage = Number(page);
    const pageLimit = Number(limit);

    if (
      !Number.isSafeInteger(currentPage) ||
      !Number.isSafeInteger(pageLimit) ||
      currentPage < 1 ||
      pageLimit < 1 ||
      pageLimit > 50
    ) {
      return res
        .status(400)
        .json(
          new ApiResponse(400, null, "Invalid pagination parameters", false)
        );
    }

    const skip = (currentPage - 1) * pageLimit;

    // Protect against excessively large offsets
    if (!Number.isSafeInteger(skip) || skip > 100000) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Page limit exceeded", false));
    }

    // 3. Authenticated user
    const userId = req.user?.userId;

    if (!userId) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Unauthorized", false));
    }

    // 4. Normalize search query
    const normalizedQuery = searchQuery.toLowerCase();
    const safeRegex = new RegExp(escapeRegex(normalizedQuery), "i");

    // 5. MongoDB query
    const filter = {
      name: { $regex: safeRegex },
      isDeleted: { $ne: true },
      _id: { $ne: userId },
    };

    // 6. User-specific Redis cache key
    const cacheKey = `user:search:v1:${userId}:${normalizedQuery}:${currentPage}:${pageLimit}`;

    // 7. Check Redis (fail open if Redis is unavailable)
    try {
      const cachedUsers = await getCache(cacheKey);

      if (cachedUsers) {
        return res
          .status(200)
          .json(
            new ApiResponse(
              200,
              cachedUsers,
              "Users retrieved successfully",
              true
            )
          );
      }
    } catch (cacheError) {
      console.error("Search cache read error:", cacheError.message);
    }

    // 8. Fetch users and total count
    const [users, totalUsers] = await Promise.all([
      User.find(filter)
        .select("name profileImage bio")
        .sort({ name: 1, _id: 1 })
        .skip(skip)
        .limit(pageLimit)
        .lean(),

      User.countDocuments(filter),
    ]);

    // 9. Pagination metadata
    const totalPages = Math.ceil(totalUsers / pageLimit);

    const responseData = {
      users,
      pagination: {
        currentPage,
        pageLimit,
        totalUsers,
        totalPages,
        hasNextPage: currentPage < totalPages,
        hasPrevPage: currentPage > 1 && totalUsers > 0,
      },
    };

    // 10. Cache results (60 seconds)
    try {
      await setCache(cacheKey, responseData, 60);
    } catch (cacheError) {
      console.error("Search cache write error:", cacheError.message);
    }

    // 11. Return response
    return res
      .status(200)
      .json(
        new ApiResponse(
          200,
          responseData,
          users.length ? "Users retrieved successfully" : "No users found",
          true
        )
      );
  } catch (error) {
    console.error("Search users error:", error);

    return res
      .status(500)
      .json(new ApiResponse(500, null, "Internal server error", false));
  }
};

//save otp inside redis not db

const generateEmailVerificationOtp = async (req, res) => {
  let cacheKey;
  let cacheValue;

  const OTP_TTL = 300; // 5 minutes

  try {
    // STEP 1: Validate authenticated user ID
    const userId = req.user?.userId;

    if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Unauthorized request", false));
    }

    // STEP 2: Find user
    const user = await User.findById(userId)
      .select("_id email name profileImage isVerified")
      .lean();

    if (!user) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "User not found", false));
    }

    // STEP 3: Check verification status
    if (user.isVerified) {
      return res
        .status(409)
        .json(new ApiResponse(409, null, "Email is already verified", false));
    }

    // STEP 4: Validate OTP hashing secret
    const pepper = process.env.EMAIL_OTP_PEPPER;

    if (!pepper || pepper.length < 32) {
      logger.error("EMAIL_OTP_PEPPER is missing or too short");

      return res
        .status(500)
        .json(
          new ApiResponse(
            500,
            null,
            "Unable to process verification request",
            false
          )
        );
    }

    // STEP 5: Generate Redis key
    cacheKey = emailVerificationOtpKey(user._id);

    // STEP 6: Generate cryptographically secure OTP
    const otp = crypto.randomInt(100000, 1000000).toString();

    // STEP 7: Hash OTP using HMAC-SHA256
    const otpHash = crypto
      .createHmac("sha256", pepper)
      .update(otp)
      .digest("hex");

    cacheValue = JSON.stringify({
      otpHash,
      email: user.email.trim().toLowerCase(),
    });

    // STEP 8: Atomically store OTP
    const stored = await setCache(cacheKey, cacheValue, OTP_TTL);

    if (!stored) {
      return res
        .status(429)
        .json(
          new ApiResponse(
            429,
            null,
            "Verification OTP already sent. Please try again later.",
            false
          )
        );
    }

    // STEP 9: Deliver verification email
    try {
      await sendEmail({
        to: user.email,
        subject: "Verify your FlowDo email",
        text: `Your FlowDo verification OTP is ${otp}. It expires in 5 minutes. Do not share this code with anyone.`,
      });
    } catch (emailError) {
      // Delete only this request's OTP.
      await deleteCacheIfValueMatches(cacheKey, cacheValue);

      logger.error(
        {
          err: emailError,
          userId,
        },
        "Email verification delivery failed"
      );

      return res
        .status(502)
        .json(
          new ApiResponse(
            502,
            null,
            "Unable to deliver verification email. Please try again later.",
            false
          )
        );
    }

    // STEP 10: Record successful OTP delivery
    try {
      await UserActivity.create({
        userId: user._id,
        actorUserId: user._id,

        category: "EMAIL",
        event: "EMAIL_VERIFICATION_REQUESTED",

        description: "Requested an email verification OTP.",

        status: "SUCCESS",

        actorSnapshot: {
          userId: user._id,
          name: user.name || "User",
          profileImage: user.profileImage || null,
        },

        entity: {
          type: "EMAIL",
          id: null,
        },

        metadata: {
          expiresInSeconds: OTP_TTL,
        },

        requestId: req.id || null,

        sessionId: mongoose.Types.ObjectId.isValid(req.user?.sessionId)
          ? req.user.sessionId
          : null,

        source: "API",
        visibility: "PRIVATE",

        idempotencyKey: `email-verification:${user._id}:${req.id || new mongoose.Types.ObjectId()}`,

        occurredAt: new Date(),
      });
    } catch (activityError) {
      // Activity failure must not affect successful email delivery.
      logger.error(
        {
          err: activityError,
          userId,
        },
        "Failed to record email verification activity"
      );
    }

    // STEP 11: Success response
    logger.info({ userId }, "Email verification OTP generated and delivered");

    return res
      .status(200)
      .json(
        new ApiResponse(200, null, "Verification OTP sent successfully", true)
      );
  } catch (error) {
    logger.error(
      {
        err: error,
        userId: req.user?.userId,
      },
      "Generate email verification OTP failed"
    );

    return res
      .status(500)
      .json(new ApiResponse(500, null, "Internal server error", false));
  }
};

// Keep lock duration longer than the expected transaction duration.
const EMAIL_VERIFY_LOCK_TTL = 60;

// OTP comparison and lock release scripts.
const RELEASE_LOCK_SCRIPT = `
  if redis.call("GET", KEYS[1]) == ARGV[1] then
    return redis.call("DEL", KEYS[1])
  end

  return 0
`;

const verifyEmail = async (req, res) => {
  const { userId } = req.user;
  const { otp } = req.body;

  const cacheKey = emailVerificationOtpKey(userId);
  const lockKey = `email:verify:lock:${userId}`;

  let lockToken;
  let session;
  let user;
  let notification;

  try {
    // ============================================
    // STEP 1: ACQUIRE DISTRIBUTED REDIS LOCK
    // ============================================

    lockToken = crypto.randomUUID();

    const lockAcquired = await redisClient.set(
      lockKey,
      lockToken,
      "EX",
      EMAIL_VERIFY_LOCK_TTL,
      "NX"
    );

    if (lockAcquired !== "OK") {
      lockToken = null;

      return res
        .status(409)
        .json(
          new ApiResponse(
            409,
            null,
            "Email verification is already in progress",
            false
          )
        );
    }

    // ============================================
    // STEP 2: GET OTP FROM REDIS
    // ============================================

    const storedOtp = await getCache(cacheKey);

    if (!storedOtp) {
      return res
        .status(400)
        .json(
          new ApiResponse(
            400,
            null,
            "Verification OTP has expired or was not found",
            false
          )
        );
    }

    // ============================================
    // STEP 3: PARSE OTP DATA
    // ============================================

    let otpData;

    try {
      otpData =
        typeof storedOtp === "string" ? JSON.parse(storedOtp) : storedOtp;
    } catch {
      return res
        .status(400)
        .json(
          new ApiResponse(
            400,
            null,
            "Invalid or expired verification OTP",
            false
          )
        );
    }

    if (
      !otpData ||
      typeof otpData.otpHash !== "string" ||
      typeof otpData.email !== "string"
    ) {
      return res
        .status(400)
        .json(
          new ApiResponse(
            400,
            null,
            "Invalid or expired verification OTP",
            false
          )
        );
    }

    // Validate SHA-256 hex digest format.
    if (!/^[a-f0-9]{64}$/i.test(otpData.otpHash)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid verification OTP", false));
    }

    // ============================================
    // STEP 4: FIND AUTHENTICATED USER
    // ============================================

    const existingUser = await User.findById(userId)
      .select("name email isVerified")
      .lean();

    if (!existingUser) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "User not found", false));
    }

    if (existingUser.isVerified) {
      return res
        .status(409)
        .json(new ApiResponse(409, null, "Email is already verified", false));
    }

    // ============================================
    // STEP 5: VERIFY OTP EMAIL OWNERSHIP
    // ============================================

    const normalizedStoredEmail = otpData.email.trim().toLowerCase();

    const normalizedUserEmail = existingUser.email?.trim().toLowerCase();

    if (!normalizedUserEmail || normalizedStoredEmail !== normalizedUserEmail) {
      return res
        .status(409)
        .json(
          new ApiResponse(
            409,
            null,
            "Email address has changed. Generate a new OTP.",
            false
          )
        );
    }

    // ============================================
    // STEP 6: TIMING-SAFE OTP COMPARISON
    // ============================================

    const submittedOtpHash = crypto
      .createHash("sha256")
      .update(otp, "utf8")
      .digest();

    const storedOtpHash = Buffer.from(otpData.otpHash, "hex");

    if (
      submittedOtpHash.length !== storedOtpHash.length ||
      !crypto.timingSafeEqual(submittedOtpHash, storedOtpHash)
    ) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid verification OTP", false));
    }

    // ============================================
    // STEP 7: START MONGODB TRANSACTION
    // ============================================

    session = await mongoose.startSession();

    await session.withTransaction(
      async () => {
        // Always read fresh user data inside transaction.
        user = await User.findById(userId)
          .select("name email profileImage bio isVerified")
          .session(session);

        if (!user) {
          const error = new Error("User not found");
          error.statusCode = 404;
          throw error;
        }

        if (user.isVerified) {
          const error = new Error("Email is already verified");
          error.statusCode = 409;
          throw error;
        }

        // Prevent verification if email changed.
        if (user.email?.trim().toLowerCase() !== normalizedStoredEmail) {
          const error = new Error(
            "Email address has changed. Generate a new OTP."
          );

          error.statusCode = 409;
          throw error;
        }

        // ========================================
        // STEP 8: UPDATE USER VERIFICATION STATUS
        // ========================================

        user.isVerified = true;

        await user.save({ session });

        // ========================================
        // STEP 9: CREATE NOTIFICATION
        // ========================================

        [notification] = await Notification.create(
          [
            {
              user: user._id,
              sender: user._id,
              type: "EMAIL_VERIFIED",
              title: "Email Verified",
              message: `${user.name}, your email has been verified.`,
            },
          ],
          { session }
        );
      },
      {
        readConcern: { level: "snapshot" },
        writeConcern: { w: "majority" },
        readPreference: "primary",
        maxCommitTimeMS: 10000,
      }
    );

    // ============================================
    // STEP 10: DELETE OTP AFTER COMMIT
    // ============================================

    try {
      await deleteCache(cacheKey);
    } catch (cacheError) {
      // Do not reverse successful MongoDB transaction.
      console.error(
        "OTP deletion failed after verification:",
        cacheError.message
      );
    }

    // ============================================
    // STEP 11: INVALIDATE USER PROFILE CACHE
    // ============================================

    try {
      // STEP 10: Invalidate user profile cache
      const cacheInvalidation = await invalidateCacheWithAudit({
        keys: [`user:profile:${userId}`],
        event: "USER_EMAIL_VERIFIED",
        entityType: "USER",
        entityId: userId,
        actorId: userId,
      });

      if (!cacheInvalidation.success) {
        console.error("User profile cache invalidation failed", {
          userId,
          event: "USER_EMAIL_VERIFIED",
        });
      }
    } catch (cacheError) {
      console.error(
        "User profile cache invalidation failed:",
        cacheError.message
      );
    }

    // ============================================
    // STEP 12: EMIT SOCKET NOTIFICATION
    // ============================================

    try {
      io.to(`user:${userId}`).emit("notification", notification);
    } catch (socketError) {
      console.error(
        "Socket notification emission failed:",
        socketError.message
      );
    }

    // ============================================
    // STEP 13: SUCCESS RESPONSE
    // ============================================

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          id: user._id,
          name: user.name,
          profileImage: user.profileImage,
          bio: user.bio,
          isVerified: user.isVerified,
        },
        "Email verified successfully",
        true
      )
    );
  } catch (error) {
    console.error("Email verification failed:", error.message);

    const statusCode = [404, 409].includes(error.statusCode)
      ? error.statusCode
      : 500;

    return res
      .status(statusCode)
      .json(
        new ApiResponse(
          statusCode,
          null,
          statusCode === 500 ? "Internal server error" : error.message,
          false
        )
      );
  } finally {
    // ============================================
    // STEP 14: CLOSE MONGODB SESSION
    // ============================================

    if (session) {
      try {
        await session.endSession();
      } catch (sessionError) {
        console.error("MongoDB session cleanup failed:", sessionError.message);
      }
    }

    // ============================================
    // STEP 15: RELEASE REDIS DISTRIBUTED LOCK
    // ============================================

    if (lockToken) {
      try {
        await redis.eval(RELEASE_LOCK_SCRIPT, 1, lockKey, lockToken);
      } catch (lockError) {
        console.error(
          "Redis verification lock release failed:",
          lockError.message
        );
      }
    }
  }
};

// ============================================================
// Generate OTP for Email Update
// ============================================================

const generateUpdateEmailOtp = async (req, res) => {
  let otpKey;
  let cooldownKey;
  let otpCreated = false;
  let cooldownAcquired = false;

  try {
    // STEP 1: Validate authenticated user
    const userId = req.user?.userId;

    if (!userId) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Unauthorized", false));
    }

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid user ID", false));
    }

    // STEP 2: Find authenticated user
    const user = await User.findById(userId)
      .select("_id name email profileImage")
      .lean();

    if (!user) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "User not found", false));
    }

    // STEP 3: Define Redis keys
    otpKey = updateEmailOtp(userId);
    cooldownKey = `update-email-otp:cooldown:${userId}`;

    // STEP 4: Check existing OTP
    const existingOtp = await getCache(otpKey);

    if (existingOtp) {
      return res
        .status(429)
        .json(
          new ApiResponse(
            429,
            null,
            "An OTP has already been sent. Please check your email.",
            false
          )
        );
    }

    // STEP 5: Acquire cooldown
    const cooldownResult = await setCache(cooldownKey, "1", {
      NX: true,
      EX: 60,
    });

    if (cooldownResult !== "OK") {
      return res
        .status(429)
        .json(
          new ApiResponse(
            429,
            null,
            "Please wait before requesting another OTP.",
            false
          )
        );
    }

    cooldownAcquired = true;

    // STEP 6: Generate secure OTP
    const otp = crypto.randomInt(100000, 1000000).toString();

    // STEP 7: Hash OTP
    const hashedOtp = crypto.createHash("sha256").update(otp).digest("hex");

    // STEP 8: Store OTP
    const stored = await setCache(otpKey, hashedOtp, 300);

    if (!stored) {
      await deleteCache(cooldownKey);
      cooldownAcquired = false;

      return res
        .status(500)
        .json(
          new ApiResponse(
            500,
            null,
            "Unable to generate OTP. Please try again later.",
            false
          )
        );
    }

    otpCreated = true;

    // STEP 9: Send OTP email
    try {
      await sendUpdateEmailOtp(user, otp);
    } catch (emailError) {
      await Promise.allSettled([deleteCache(otpKey), deleteCache(cooldownKey)]);

      otpCreated = false;
      cooldownAcquired = false;

      logger.error(
        {
          err: emailError,
          userId,
        },
        "Update email OTP delivery failed"
      );

      return res
        .status(500)
        .json(
          new ApiResponse(
            500,
            null,
            "Unable to send OTP. Please try again later.",
            false
          )
        );
    }

    // STEP 10: Record successful email change request
    try {
      await UserActivity.create({
        userId: user._id,
        actorUserId: user._id,

        category: "EMAIL",
        event: "EMAIL_CHANGE_REQUESTED",

        description: "Requested an OTP to change the account email address.",

        status: "SUCCESS",

        actorSnapshot: {
          userId: user._id,
          name: user.name || "User",
          profileImage: user.profileImage || null,
        },

        entity: {
          type: "EMAIL",
          id: null,
        },

        metadata: {
          otpExpiresInSeconds: 300,
          cooldownSeconds: 60,
        },

        requestId: req.id || null,

        sessionId: mongoose.Types.ObjectId.isValid(req.user?.sessionId)
          ? req.user.sessionId
          : null,

        source: "API",
        visibility: "PRIVATE",

        idempotencyKey: `email-change-request:${user._id}:${req.id || new mongoose.Types.ObjectId()}`,

        occurredAt: new Date(),
      });
    } catch (activityError) {
      // Activity logging failure must not affect OTP delivery.
      logger.error(
        {
          err: activityError,
          userId,
        },
        "Failed to record email change request activity"
      );
    }

    // STEP 11: Success response
    logger.info({ userId }, "Update email OTP generated and delivered");

    return res
      .status(200)
      .json(
        new ApiResponse(
          200,
          null,
          "OTP sent successfully. Please check your email.",
          true
        )
      );
  } catch (error) {
    // STEP 12: Clean up only resources acquired by this request
    const cleanup = [];

    if (otpCreated && otpKey) {
      cleanup.push(deleteCache(otpKey));
    }

    if (cooldownAcquired && cooldownKey) {
      cleanup.push(deleteCache(cooldownKey));
    }

    await Promise.allSettled(cleanup);

    logger.error(
      {
        err: error,
        userId: req.user?.userId,
      },
      "Generate update email OTP failed"
    );

    return res
      .status(500)
      .json(
        new ApiResponse(
          500,
          null,
          "Unable to process your request. Please try again later.",
          false
        )
      );
  }
};

const verifyUpdateEmailOtp = async (req, res) => {
  const session = await mongoose.startSession();

  try {
    // ----------------------------------------------------------
    // 1. Get authenticated user
    // ----------------------------------------------------------

    const userId = req.user?.userId;

    if (!userId) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Unauthorized", false));
    }

    // ----------------------------------------------------------
    // 2. Get request data
    // ----------------------------------------------------------

    const { otp, email } = req.body;

    // ----------------------------------------------------------
    // 3. Validate user ID
    // ----------------------------------------------------------

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid user id", false));
    }

    // ----------------------------------------------------------
    // 4. Validate OTP
    // ----------------------------------------------------------

    if (!otp || !/^\d{6}$/.test(otp)) {
      return res
        .status(400)
        .json(
          new ApiResponse(400, null, "OTP must be a valid 6-digit code", false)
        );
    }

    // ----------------------------------------------------------
    // 5. Validate email
    // ----------------------------------------------------------

    if (!email || typeof email !== "string") {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Email is required", false));
    }

    const normalizedEmail = email.trim().toLowerCase();

    // Basic email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    if (!emailRegex.test(normalizedEmail)) {
      return res
        .status(400)
        .json(
          new ApiResponse(
            400,
            null,
            "Please provide a valid email address",
            false
          )
        );
    }

    // ----------------------------------------------------------
    // 6. Redis keys
    // ----------------------------------------------------------

    const otpKey = updateEmailOtp(userId);

    const attemptKey = `update-email-otp:attempts:${userId}`;

    // ----------------------------------------------------------
    // 7. Get stored hashed OTP
    // ----------------------------------------------------------

    const storedHashedOtp = await getCache(otpKey);

    if (!storedHashedOtp) {
      return res
        .status(400)
        .json(
          new ApiResponse(400, null, "OTP has expired or was not found", false)
        );
    }

    // ----------------------------------------------------------
    // 8. Check OTP attempts
    //
    // Maximum 5 incorrect attempts.
    // ----------------------------------------------------------

    const attempts = Number(await getCache(attemptKey)) || 0;

    if (attempts >= 5) {
      await deleteCache(otpKey);
      await deleteCache(attemptKey);

      return res
        .status(429)
        .json(
          new ApiResponse(
            429,
            null,
            "Too many incorrect OTP attempts. Please request a new OTP.",
            false
          )
        );
    }

    // ----------------------------------------------------------
    // 9. Hash submitted OTP
    // ----------------------------------------------------------

    const hashedOtp = crypto.createHash("sha256").update(otp).digest("hex");

    // ----------------------------------------------------------
    // 10. Compare OTP securely
    // ----------------------------------------------------------

    const storedBuffer = Buffer.from(storedHashedOtp, "hex");

    const providedBuffer = Buffer.from(hashedOtp, "hex");

    const isOtpValid =
      storedBuffer.length === providedBuffer.length &&
      crypto.timingSafeEqual(storedBuffer, providedBuffer);

    if (!isOtpValid) {
      const newAttempts = attempts + 1;

      // Keep attempt counter for the remaining OTP lifetime.
      await setCache(attemptKey, newAttempts.toString(), 300);

      if (newAttempts >= 5) {
        await deleteCache(otpKey);
        await deleteCache(attemptKey);

        return res
          .status(429)
          .json(
            new ApiResponse(
              429,
              null,
              "Too many incorrect OTP attempts. Please request a new OTP.",
              false
            )
          );
      }

      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid OTP", false));
    }

    // ----------------------------------------------------------
    // 11. Start MongoDB transaction
    // ----------------------------------------------------------

    let updatedUser;
    let notification;

    await session.withTransaction(async () => {
      // --------------------------------------------------------
      // 12. Get current user
      // --------------------------------------------------------

      const user = await User.findById(userId)
        .select("_id name email")
        .session(session);

      if (!user) {
        throw new Error("USER_NOT_FOUND");
      }

      // --------------------------------------------------------
      // 13. Check if new email is same as current email
      // --------------------------------------------------------

      if (user.email.toLowerCase() === normalizedEmail) {
        throw new Error("SAME_EMAIL");
      }

      // --------------------------------------------------------
      // 14. Check if email already belongs to another user
      // --------------------------------------------------------

      const existingUser = await User.findOne({
        email: normalizedEmail,
        _id: { $ne: userId },
      })
        .select("_id")
        .session(session);

      if (existingUser) {
        throw new Error("EMAIL_ALREADY_EXISTS");
      }

      // --------------------------------------------------------
      // 15. Update user's email
      // --------------------------------------------------------

      user.email = normalizedEmail;

      await user.save({ session });

      updatedUser = user;

      // --------------------------------------------------------
      // 16. Create notification
      // --------------------------------------------------------

      notification = await Notification.create(
        [
          {
            user: userId,
            type: "EMAIL_UPDATED",
            title: "Email updated successfully",
            message:
              "Your FlowDo account email address has been updated successfully.",
            data: {
              email: normalizedEmail,
            },
          },
        ],
        { session }
      );

      notification = notification[0];
    });

    // ----------------------------------------------------------
    // 17. Delete OTP and attempt counter
    //
    // OTP cannot be reused after successful verification.
    // ----------------------------------------------------------

    await Promise.allSettled([
      deleteCache(otpKey),
      deleteCache(attemptKey),
      deleteCache(`update-email-otp:cooldown:${userId}`),
    ]);

    // ----------------------------------------------------------
    // 18. Return success
    // ----------------------------------------------------------

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          email: updatedUser.email,
        },
        "Email updated successfully",
        true
      )
    );
  } catch (error) {
    // ----------------------------------------------------------
    // Handle known errors
    // ----------------------------------------------------------

    if (error.message === "USER_NOT_FOUND") {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "User not found", false));
    }

    if (error.message === "SAME_EMAIL") {
      return res
        .status(400)
        .json(
          new ApiResponse(
            400,
            null,
            "This email is already associated with your account",
            false
          )
        );
    }

    if (error.message === "EMAIL_ALREADY_EXISTS") {
      return res
        .status(409)
        .json(
          new ApiResponse(409, null, "This email is already registered", false)
        );
    }

    console.error("Verify update email OTP error:", error.message);

    return res
      .status(500)
      .json(new ApiResponse(500, null, "Failed to update email", false));
  } finally {
    await session.endSession();
  }
};

const getUserStats = async (req, res) => {
  try {
    const userId = req.user?.userId;

    if (!userId) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Unauthorized", false));
    }

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid user ID", false));
    }

    // ----------------------------------------------------------
    // 1. Redis cache key
    // ----------------------------------------------------------

    const cacheKey = userStatsKey(userId);

    // ----------------------------------------------------------
    // 2. Check Redis
    // ----------------------------------------------------------

    const cachedStats = null;
    try {
      cachedStats = await getCache(cacheKey);
    } catch (error) {
      logger.error({ error, userId }, "Redis cache read failed");
    }
    if (cachedStats) {
      return res
        .status(200)
        .json(
          new ApiResponse(
            200,
            cachedStats,
            "User stats fetched successfully",
            true
          )
        );
    }

    // ----------------------------------------------------------
    // 3. Cache MISS -> MongoDB
    // ----------------------------------------------------------

    const userObjectId = new mongoose.Types.ObjectId(userId);

    const [singleTodoStats, groupTodoStats] = await Promise.all([
      SingleTodo.aggregate([
        {
          $match: {
            createdBy: userObjectId,
            isDeleted: false,
            isArchived: false,
          },
        },
        {
          $group: {
            _id: null,

            total: { $sum: 1 },

            completed: {
              $sum: {
                $cond: [{ $eq: ["$status", "COMPLETED"] }, 1, 0],
              },
            },

            pending: {
              $sum: {
                $cond: [{ $eq: ["$status", "PENDING"] }, 1, 0],
              },
            },

            ongoing: {
              $sum: {
                $cond: [{ $eq: ["$status", "ON_GOING"] }, 1, 0],
              },
            },

            incomplete: {
              $sum: {
                $cond: [{ $eq: ["$status", "IN_COMPLETE"] }, 1, 0],
              },
            },

            start: {
              $sum: {
                $cond: [{ $eq: ["$status", "START"] }, 1, 0],
              },
            },
          },
        },
      ]),

      Todo.aggregate([
        {
          $match: {
            $or: [
              { createdBy: userObjectId },
              {
                "participants.user": userObjectId,
              },
            ],
            isDeleted: false,
            isArchived: false,
          },
        },
        {
          $group: {
            _id: null,

            total: { $sum: 1 },

            completed: {
              $sum: {
                $cond: [{ $eq: ["$status", "COMPLETED"] }, 1, 0],
              },
            },

            pending: {
              $sum: {
                $cond: [{ $eq: ["$status", "PENDING"] }, 1, 0],
              },
            },

            ongoing: {
              $sum: {
                $cond: [{ $eq: ["$status", "ON_GOING"] }, 1, 0],
              },
            },

            incomplete: {
              $sum: {
                $cond: [{ $eq: ["$status", "IN_COMPLETE"] }, 1, 0],
              },
            },

            start: {
              $sum: {
                $cond: [{ $eq: ["$status", "START"] }, 1, 0],
              },
            },
          },
        },
      ]),
    ]);

    // ----------------------------------------------------------
    // 4. Default values
    // ----------------------------------------------------------

    const personal = singleTodoStats[0] || {
      total: 0,
      completed: 0,
      pending: 0,
      ongoing: 0,
      incomplete: 0,
      start: 0,
    };

    const collaborative = groupTodoStats[0] || {
      total: 0,
      completed: 0,
      pending: 0,
      ongoing: 0,
      incomplete: 0,
      start: 0,
    };

    // ----------------------------------------------------------
    // 5. Overall stats
    // ----------------------------------------------------------

    const totalTasks = personal.total + collaborative.total;

    const completedTasks = personal.completed + collaborative.completed;

    const pendingTasks = personal.pending + collaborative.pending;

    const ongoingTasks = personal.ongoing + collaborative.ongoing;

    const incompleteTasks = personal.incomplete + collaborative.incomplete;

    const startTasks = personal.start + collaborative.start;

    const completionPercentage =
      totalTasks === 0
        ? 0
        : Number(((completedTasks / totalTasks) * 100).toFixed(2));

    // ----------------------------------------------------------
    // 6. Prepare stats
    // ----------------------------------------------------------

    const stats = {
      overview: {
        totalTasks,
        completedTasks,
        pendingTasks,
        ongoingTasks,
        incompleteTasks,
        startTasks,
        completionPercentage,
      },

      personal,

      collaborative,
    };

    // ----------------------------------------------------------
    // 7. Store in Redis
    // ----------------------------------------------------------

    await setCache(
      cacheKey,
      stats,
      "EX",
      300 // 5 minutes
    );

    // ----------------------------------------------------------
    // 8. Response
    // ----------------------------------------------------------

    return res
      .status(200)
      .json(
        new ApiResponse(200, stats, "User stats fetched successfully", true)
      );
  } catch (error) {
    console.error("getUserStats error:", error);

    return res
      .status(500)
      .json(new ApiResponse(500, null, "Failed to fetch user stats", false));
  }
};

const getUserActivity = async (req, res) => {
  try {
    // ----------------------------------------------------------
    // 1. Get authenticated user ID
    // ----------------------------------------------------------

    const userId = req.user?.userId;

    if (!userId) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Unauthorized", false));
    }

    // ----------------------------------------------------------
    // 2. Validate user ID
    // ----------------------------------------------------------

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid user ID", false));
    }

    const userObjectId = new mongoose.Types.ObjectId(userId);

    // ----------------------------------------------------------
    // 3. Pagination
    // ----------------------------------------------------------

    const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);

    const limit = Math.min(
      Math.max(Number.parseInt(req.query.limit, 10) || 10, 1),
      50
    );

    const skip = (page - 1) * limit;

    // ----------------------------------------------------------
    // 4. Activity type filter
    // ----------------------------------------------------------

    const type = req.query.type || "all";

    // ----------------------------------------------------------
    // 5. Create Redis cache key
    // ----------------------------------------------------------

    const cacheKey = userActivityKey(userId, page, limit, type);

    // ----------------------------------------------------------
    // 6. Check Redis cache
    // ----------------------------------------------------------

    const cachedActivity = await getCache(cacheKey);

    if (cachedActivity) {
      return res
        .status(200)
        .json(
          new ApiResponse(
            200,
            JSON.parse(cachedActivity),
            "User activities fetched successfully",
            true
          )
        );
    }

    // ----------------------------------------------------------
    // 7. Get user's group tasks
    // ----------------------------------------------------------

    const userTasks = await Todo.find({
      $or: [
        {
          createdBy: userObjectId,
        },
        {
          "participants.user": userObjectId,
        },
      ],

      isDeleted: false,
    })
      .select("_id")
      .lean();

    const todoIds = userTasks.map((todo) => todo._id);

    // ----------------------------------------------------------
    // 8. Build activity filter
    // ----------------------------------------------------------

    const activityFilter = {
      todo: {
        $in: todoIds,
      },
    };

    if (type !== "all") {
      activityFilter.type = type;
    }

    // ----------------------------------------------------------
    // 9. Fetch activities + total count
    // ----------------------------------------------------------

    const [activities, total] = await Promise.all([
      TaskActivity.find(activityFilter)
        .populate({
          path: "actor",
          select: "name profileImage",
        })
        .populate({
          path: "targetUser",
          select: "name profileImage",
        })
        .populate({
          path: "todo",
          select: "title",
        })
        .sort({
          createdAt: -1,
        })
        .skip(skip)
        .limit(limit)
        .lean(),

      TaskActivity.countDocuments(activityFilter),
    ]);

    // ----------------------------------------------------------
    // 10. Pagination
    // ----------------------------------------------------------

    const totalPages = Math.ceil(total / limit);

    const result = {
      activities,

      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNextPage: page < totalPages,
        hasPreviousPage: page > 1,
      },
    };

    // ----------------------------------------------------------
    // 11. Store result in Redis
    // ----------------------------------------------------------

    await setCache(cacheKey, result, "EX", 30);

    // ----------------------------------------------------------
    // 12. Send response
    // ----------------------------------------------------------

    return res
      .status(200)
      .json(
        new ApiResponse(
          200,
          result,
          "User activities fetched successfully",
          true
        )
      );
  } catch (error) {
    console.error("getUserActivity error:", error);

    return res
      .status(500)
      .json(
        new ApiResponse(500, null, "Failed to fetch user activities", false)
      );
  }
};

const getUserNotifications = async (req, res) => {
  try {
    // ----------------------------------------------------------
    // 1. Get authenticated user ID
    // ----------------------------------------------------------

    const userId = req.user?.userId;

    if (!userId) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Unauthorized", false));
    }

    // ----------------------------------------------------------
    // 2. Validate user ID
    // ----------------------------------------------------------

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid user id", false));
    }

    // ----------------------------------------------------------
    // 3. Parse and validate pagination
    // ----------------------------------------------------------

    const page = Math.max(Number.parseInt(req.query.page, 10) || 1, 1);

    const limit = Math.min(
      Math.max(Number.parseInt(req.query.limit, 10) || 10, 1),
      50
    );

    const skip = (page - 1) * limit;

    // ----------------------------------------------------------
    // 4. Generate Redis cache key
    // ----------------------------------------------------------

    const cacheKey = userNotificationKey(userId, page, limit);

    // ----------------------------------------------------------
    // 5. Check Redis cache
    // ----------------------------------------------------------

    let cachedNotifications = null;

    try {
      cachedNotifications = await getCache(cacheKey);
    } catch (redisError) {
      // Redis failure should not break the API.
      console.error(
        "Redis notification cache read failed:",
        redisError.message
      );
    }

    if (cachedNotifications) {
      return res
        .status(200)
        .json(
          new ApiResponse(
            200,
            cachedNotifications,
            "Notifications retrieved successfully",
            true
          )
        );
    }

    // ----------------------------------------------------------
    // 6. Fetch notifications and total count in parallel
    // ----------------------------------------------------------

    const [notifications, totalNotifications] = await Promise.all([
      Notification.find({
        user: userId,
      })
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),

      Notification.countDocuments({
        user: userId,
      }),
    ]);

    // ----------------------------------------------------------
    // 7. Calculate pagination metadata
    // ----------------------------------------------------------

    const totalPages = Math.ceil(totalNotifications / limit);

    const data = {
      notifications,

      pagination: {
        currentPage: page,
        limit,
        totalNotifications,
        totalPages,
        hasNextPage: page < totalPages,
        hasPreviousPage: page > 1,
      },
    };

    // ----------------------------------------------------------
    // 8. Store fresh data in Redis
    // ----------------------------------------------------------

    try {
      await setCache(cacheKey, data, 600);
    } catch (redisError) {
      // Redis failure should not affect successful DB response.
      console.error(
        "Redis notification cache write failed:",
        redisError.message
      );
    }

    // ----------------------------------------------------------
    // 9. Send response
    // ----------------------------------------------------------

    return res
      .status(200)
      .json(
        new ApiResponse(200, data, "Notifications retrieved successfully", true)
      );
  } catch (error) {
    console.error("Get user notifications error:", error);

    return res
      .status(500)
      .json(
        new ApiResponse(500, null, "Failed to retrieve notifications", false)
      );
  }
};

const getUserSessions = async (req, res) => {
  try {
    // 1. Validate authenticated user
    const userId = req.user?.userId;

    if (!userId) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Unauthorized", false));
    }

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid user ID", false));
    }

    const currentSessionId = req.user?.sessionId;
    const cacheKey = userSessionKey(userId);

    // 2. Try Redis cache
    const cachedSessions = await getCache(cacheKey);

    if (cachedSessions) {
      const formattedSessions = cachedSessions.map((session) => ({
        ...session,
        isCurrent:
          Boolean(currentSessionId) &&
          session.id.toString() === currentSessionId.toString(),
      }));

      return res
        .status(200)
        .json(
          new ApiResponse(
            200,
            formattedSessions,
            formattedSessions.length
              ? "User sessions retrieved successfully"
              : "No active sessions found",
            true
          )
        );
    }

    // 3. Fetch active sessions from MongoDB
    const sessions = await Session.find({
      user: userId,
      expiresAt: { $gt: new Date() },
    })
      .select(
        "_id device browser os ipAddress userAgent createdAt lastActiveAt expiresAt"
      )
      .sort({ lastActiveAt: -1 })
      .lean();

    // 4. Format response data
    const formattedSessions = sessions.map((session) => ({
      id: session._id.toString(),
      device: session.device,
      browser: session.browser,
      os: session.os,
      ipAddress: session.ipAddress,
      userAgent: session.userAgent,
      createdAt: session.createdAt,
      lastActiveAt: session.lastActiveAt,
      expiresAt: session.expiresAt,
      isCurrent:
        Boolean(currentSessionId) &&
        session._id.toString() === currentSessionId.toString(),
    }));

    // 5. Cache session data for 30 seconds
    // A cache failure should not prevent the database response.
    try {
      await setCache(cacheKey, formattedSessions, 30);
    } catch (cacheError) {
      console.error("User sessions cache write failed:", cacheError.message);
    }

    // 6. Return response
    return res
      .status(200)
      .json(
        new ApiResponse(
          200,
          formattedSessions,
          formattedSessions.length
            ? "User sessions retrieved successfully"
            : "No active sessions found",
          true
        )
      );
  } catch (error) {
    console.error("Get user sessions error:", error.message);

    return res
      .status(500)
      .json(
        new ApiResponse(500, null, "Failed to retrieve user sessions", false)
      );
  }
};

const markNotificationAsRead = async (req, res) => {
  try {
    // 1. Validate authenticated user
    const userId = req.user?.userId;

    if (!userId) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Unauthorized", false));
    }

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid user ID", false));
    }

    // 2. Validate notification ID
    const { notificationId } = req.params;

    if (!notificationId || !mongoose.Types.ObjectId.isValid(notificationId)) {
      return res
        .status(400)
        .json(
          new ApiResponse(400, null, "Valid notification ID is required", false)
        );
    }

    // 3. Atomically mark the user's notification as read
    // Ownership is enforced in the query itself.
    const notification = await Notification.findOneAndUpdate(
      {
        _id: notificationId,
        user: userId,
      },
      {
        $set: { isRead: true },
      },
      {
        new: true,
        runValidators: true,
      }
    ).lean();

    if (!notification) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "Notification not found", false));
    }

    // 4. Invalidate notification-list caches by advancing the version.
    // The notification list controller must use the same version key.
    try {
      const versionKey = userNotificationVersionKey(userId);

      // Redis INCR is atomic. Initialize the version if it doesn't exist.
      await redisClient.incr(versionKey);

      // Keep the version key available; adjust TTL to your cache policy.
      await redisClient.expire(versionKey, 60 * 60 * 24 * 30);
    } catch (cacheError) {
      // The database update succeeded, but stale cached pages may remain.
      console.error(
        "Notification cache invalidation failed:",
        cacheError.message
      );

      // In production, use a retry/outbox strategy if cache consistency
      // must be guaranteed during Redis outages.
    }

    // 5. Return updated notification
    return res
      .status(200)
      .json(
        new ApiResponse(200, notification, "Notification marked as read", true)
      );
  } catch (error) {
    console.error("markNotificationAsRead error:", error.message);

    return res
      .status(500)
      .json(
        new ApiResponse(500, null, "Failed to mark notification as read", false)
      );
  }
};

const markAllNotificationsAsRead = async (req, res) => {
  try {
    // 1. Validate authenticated user
    const userId = req.user?.userId;

    if (!userId) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Unauthorized", false));
    }

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid user ID", false));
    }

    // 2. Mark all unread notifications as read
    const result = await Notification.updateMany(
      {
        user: userId,
        isRead: false,
      },
      {
        $set: { isRead: true },
      }
    );

    // 3. Invalidate notification caches only when data changed
    if (result.modifiedCount > 0) {
      try {
        const versionKey = userNotificationVersionKey(userId);

        // Incrementing the version invalidates cached pages that use
        // userNotificationVersionedKey().
        await redisClient.incr(versionKey);
        await redisClient.expire(versionKey, 60 * 60 * 24 * 30);
      } catch (cacheError) {
        // MongoDB has already been updated.
        console.error(
          "Notification cache invalidation failed:",
          cacheError.message
        );
      }
    }

    // 4. Return result
    return res.status(200).json(
      new ApiResponse(
        200,
        {
          modifiedCount: result.modifiedCount,
        },
        result.modifiedCount > 0
          ? "All notifications marked as read"
          : "No unread notifications found",
        true
      )
    );
  } catch (error) {
    console.error("markAllNotificationsAsRead error:", error.message);

    return res
      .status(500)
      .json(
        new ApiResponse(
          500,
          null,
          "Failed to mark all notifications as read",
          false
        )
      );
  }
};

const resendEmailVerificationOTP = async (req, res) => {
  let otpKey;
  let cooldownKey;
  let otpStored = false;
  let cooldownAcquired = false;

  try {
    // STEP 1: Validate authenticated user
    const userId = req.user?.userId;

    if (!userId) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Unauthorized", false));
    }

    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid user ID", false));
    }

    // STEP 2: Find user
    const user = await User.findById(userId)
      .select("_id email name profileImage isVerified")
      .lean();

    if (!user) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "User not found", false));
    }

    // STEP 3: Check verification status
    if (user.isVerified) {
      return res
        .status(409)
        .json(
          new ApiResponse(409, null, "Your email is already verified", false)
        );
    }

    // STEP 4: Define Redis keys
    otpKey = emailVerificationOtpKey(userId);
    cooldownKey = `email:verification:resend:${userId}`;

    // STEP 5: Acquire resend cooldown
    const cooldownCreated = await redisClient.set(cooldownKey, "1", {
      NX: true,
      EX: 60,
    });

    if (cooldownCreated !== "OK") {
      const ttl = await redisClient.ttl(cooldownKey);
      const retryAfter = Math.max(ttl, 1);

      return res
        .status(429)
        .json(
          new ApiResponse(
            429,
            { retryAfter },
            `Please wait ${retryAfter} seconds before requesting another OTP`,
            false
          )
        );
    }

    cooldownAcquired = true;

    // STEP 6: Generate secure OTP
    const otp = crypto.randomInt(100000, 1000000).toString();

    // STEP 7: Hash OTP using bcrypt
    const hashedOtp = await bcrypt.hash(otp, 10);

    // STEP 8: Store OTP with five-minute expiration
    const stored = await redisClient.set(otpKey, hashedOtp, {
      EX: 300,
    });

    if (stored !== "OK") {
      return res
        .status(500)
        .json(
          new ApiResponse(
            500,
            null,
            "Unable to generate verification OTP",
            false
          )
        );
    }

    otpStored = true;

    // STEP 9: Send verification email
    try {
      await sendEmailVerificationOtp(user, otp);
    } catch (emailError) {
      await Promise.allSettled([
        redisClient.del(otpKey),
        redisClient.del(cooldownKey),
      ]);

      otpStored = false;
      cooldownAcquired = false;

      logger.error(
        {
          err: emailError,
          userId,
        },
        "Email verification OTP delivery failed"
      );

      return res
        .status(500)
        .json(
          new ApiResponse(
            500,
            null,
            "Unable to send verification email. Please try again later.",
            false
          )
        );
    }

    // STEP 10: Record successful resend activity
    try {
      await UserActivity.create({
        userId: user._id,
        actorUserId: user._id,

        category: "EMAIL",
        event: "EMAIL_VERIFICATION_REQUESTED",

        description: "Requested a new email verification OTP.",

        status: "SUCCESS",

        actorSnapshot: {
          userId: user._id,
          name: user.name || "User",
          profileImage: user.profileImage || null,
        },

        entity: {
          type: "EMAIL",
          id: null,
        },

        metadata: {
          action: "RESEND",
          expiresInSeconds: 300,
          cooldownSeconds: 60,
        },

        requestId: req.id || null,

        sessionId: mongoose.Types.ObjectId.isValid(req.user?.sessionId)
          ? req.user.sessionId
          : null,

        source: "API",
        visibility: "PRIVATE",

        idempotencyKey: `email-verification-resend:${user._id}:${req.id || new mongoose.Types.ObjectId()}`,

        occurredAt: new Date(),
      });
    } catch (activityError) {
      // Activity logging must not affect successful OTP delivery.
      logger.error(
        {
          err: activityError,
          userId,
        },
        "Failed to record email verification resend activity"
      );
    }

    // STEP 11: Return success
    logger.info({ userId }, "Email verification OTP resent successfully");

    return res.status(200).json(
      new ApiResponse(
        200,
        {
          expiresIn: 300,
          resendAfter: 60,
        },
        "A new verification OTP has been sent to your email",
        true
      )
    );
  } catch (error) {
    // STEP 12: Cleanup resources acquired by this request
    const cleanupTasks = [];

    if (otpStored && otpKey) {
      cleanupTasks.push(redisClient.del(otpKey));
    }

    if (cooldownAcquired && cooldownKey) {
      cleanupTasks.push(redisClient.del(cooldownKey));
    }

    await Promise.allSettled(cleanupTasks);

    logger.error(
      {
        err: error,
        userId: req.user?.userId,
      },
      "Resend email verification OTP failed"
    );

    return res
      .status(500)
      .json(
        new ApiResponse(
          500,
          null,
          "Failed to resend email verification OTP",
          false
        )
      );
  }
};

// ----------------------------------------------------------
// Revoke a specific user session
// Route example: DELETE /api/v1/users/sessions/:sessionId
// Authentication middleware must run before this controller.
// ----------------------------------------------------------

const sessionRevocation = async (req, res) => {
  try {
    // STEP 1: Get authenticated user and target session
    const userId = req.user?.userId;
    const { sessionId } = req.params;

    if (!userId) {
      return res
        .status(401)
        .json(new ApiResponse(401, null, "Authentication required", false));
    }

    // STEP 2: Validate session ID
    if (!sessionId || !mongoose.isValidObjectId(sessionId)) {
      return res
        .status(400)
        .json(new ApiResponse(400, null, "Invalid session ID", false));
    }

    const now = new Date();

    // STEP 3: Atomically revoke session belonging to this user
    const revokedSession = await Session.findOneAndUpdate(
      {
        _id: sessionId,
        user: userId,
        expiresAt: { $gt: now },
        revokedAt: null,
      },
      {
        $set: {
          revokedAt: now,
        },
      },
      {
        new: true,
        runValidators: true,
        projection: { _id: 1 },
      }
    );

    if (!revokedSession) {
      return res
        .status(404)
        .json(new ApiResponse(404, null, "Active session not found", false));
    }

    // STEP 4: Invalidate cached sessions
    await invalidateCacheSafely({
      keys: [userSessionKey(userId)],
      event: "SESSION_REVOKED",
      entityType: "SESSION",
      entityId: revokedSession._id,
      actorId: userId,
    });

    // STEP 5: Record session revocation activity
    try {
      await UserActivity.create({
        userId: userId,
        actorUserId: userId,

        category: "AUTHENTICATION",
        event: "SESSION_REVOKED",

        description: "A user session was revoked successfully.",

        status: "SUCCESS",

        entity: {
          type: "SESSION",
          id: revokedSession._id,
        },

        metadata: {
          revokedOwnSession: req.user.sessionId === sessionId,
        },

        requestId: req.id || null,

        sessionId: mongoose.isValidObjectId(req.user.sessionId)
          ? req.user.sessionId
          : null,

        source: "API",
        visibility: "PRIVATE",

        idempotencyKey: `session-revoked:${revokedSession._id}`,

        occurredAt: now,
      });
    } catch (activityError) {
      logger.error(
        {
          err: activityError,
          userId,
          sessionId: revokedSession._id,
        },
        "Failed to record session revocation activity"
      );
    }

    // STEP 6: Clear cookies if current session was revoked
    if (req.user.sessionId === sessionId) {
      const cookieOptions = {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "strict",
        path: "/",
      };

      res.clearCookie("accessToken", cookieOptions);
      res.clearCookie("refreshToken", cookieOptions);
    }

    // STEP 7: Return safe response
    return res
      .status(200)
      .json(
        new ApiResponse(
          200,
          { sessionId: revokedSession._id },
          "Session revoked successfully",
          true
        )
      );
  } catch (error) {
    logger.error(
      {
        err: error,
        userId: req.user?.userId,
        sessionId: req.params?.sessionId,
      },
      "Session revocation failed"
    );

    return res
      .status(500)
      .json(new ApiResponse(500, null, "Unable to revoke session", false));
  }
};

// Extra import needed at the top of your controller file (rest already imported):
// import bcryptjs from "bcryptjs";

/**
 * @route   POST /api/users/restore
 * @access  Public (user is logged out after deletion) -> MUST be rate limited
 * @desc    Restores a soft-deleted account within the grace period
 *          after verifying email + password.
 */
const restoreMyAccount = async (req, res, next) => {
  const BCRYPT_COST = 10;
  const SCAN_COUNT = 100;

  // Single generic message for every credential/eligibility failure
  // to prevent account enumeration.
  const invalidResponse = () =>
    res
      .status(401)
      .json(
        new ApiResponse(
          401,
          null,
          "Invalid credentials or account cannot be restored",
          false
        )
      );

  try {
    const { email, password } = req.body ?? {};

    // 1. Input validation (typeof checks also block NoSQL operator injection)
    if (
      typeof email !== "string" ||
      typeof password !== "string" ||
      !email.trim() ||
      !password
    ) {
      return res
        .status(400)
        .json(
          new ApiResponse(400, null, "Email and password are required", false)
        );
    }

    const normalizedEmail = email.trim().toLowerCase();

    // 2. Find a deleted account still inside its grace period
    //    (withDeleted bypasses the pre-find soft-delete filter)
    const user = await User.findOne({
      email: normalizedEmail,
      isDeleted: true,
      scheduledPurgeAt: { $gt: new Date() },
    })
      .setOptions({ withDeleted: true })
      .select("_id email password")
      .lean();

    // 3. Password verification (constant-time behaviour)
    //    If no user matched, still burn a bcrypt cycle so response time
    //    does not reveal whether the account exists.
    if (!user) {
      await bcryptjs.hash(password, BCRYPT_COST);
      return invalidResponse();
    }

    const isPasswordValid = await bcryptjs.compare(password, user.password);
    if (!isPasswordValid) {
      logger.warn("Account restore: wrong password", {
        userId: String(user._id),
        ip: req.ip,
      });
      return invalidResponse();
    }

    // 4. Atomic restore. Filter re-checks state, so a purge job running
    //    at the same moment or a double request cannot cause inconsistency.
    let restoredUser;
    try {
      restoredUser = await User.findOneAndUpdate(
        {
          _id: user._id,
          isDeleted: true,
          scheduledPurgeAt: { $gt: new Date() },
        },
        {
          $set: { isDeleted: false },
          $unset: { deletedAt: "", scheduledPurgeAt: "" },
        },
        { new: true, select: "_id" }
      )
        .setOptions({ withDeleted: true })
        .lean();
    } catch (dbError) {
      // Partial unique index conflict: someone registered the same
      // email/username while this account was deleted.
      if (dbError?.code === 11000) {
        logger.warn("Account restore blocked by duplicate key", {
          userId: String(user._id),
          keyPattern: dbError.keyPattern,
        });
        return res
          .status(409)
          .json(
            new ApiResponse(
              409,
              null,
              "Account cannot be restored because the email or username is already in use",
              false
            )
          );
      }
      throw dbError;
    }

    if (!restoredUser) {
      // Lost a race (already restored or purged)
      return invalidResponse();
    }

    // 6. Record account restoration activity
    try {
      await UserActivity.create({
        userId: user._id,
        actorUserId: user._id,

        category: "ACCOUNT",
        event: "ACCOUNT_RESTORED",

        description: "Your account was successfully restored.",

        status: "SUCCESS",

        actorSnapshot: {
          userId: user._id,
          name: "Account Owner",
          profileImage: null,
        },

        entity: {
          type: "USER",
          id: user._id,
        },

        metadata: {
          restorationMethod: "PASSWORD_VERIFICATION",
          restoredAt: new Date(),
          ip: req.ip,
        },

        requestId: req.id ?? null,

        source: "API",
        visibility: "PRIVATE",

        idempotencyKey: `account-restored:${user._id}:${restoredUser._id}`,
      });
    } catch (activityError) {
      logger.error("Failed to record account restoration activity", {
        userId: String(user._id),
        error: activityError.message,
      });
    }

    // 5. Cache invalidation (best-effort, never fails the request).
    //    The user reappears in listings, so stale list pages must go.
    const deleteByPattern = async (pattern) => {
      const stream = redisClient.scanStream({
        match: pattern,
        count: SCAN_COUNT,
      });
      for await (const keys of stream) {
        if (keys.length) await redisClient.unlink(...keys);
      }
    };

    const cacheResults = await Promise.allSettled([
      deleteCache(userKey(String(user._id))),
      deleteByPattern("users:profile:*"),
    ]);

    cacheResults.forEach((result, index) => {
      if (result.status === "rejected") {
        logger.error("Cache invalidation failed on account restore", {
          userId: String(user._id),
          step: index,
          error: result.reason?.message,
        });
      }
    });

    logger.info("Account restored", { userId: String(user._id), ip: req.ip });

    // 6. No auto-login: sessions were revoked on deletion, so the user
    //    signs in through the normal login flow (keeps one auth entry point).
    return res
      .status(200)
      .json(
        new ApiResponse(
          200,
          null,
          "Account restored successfully. Please log in.",
          true
        )
      );
  } catch (error) {
    logger.error("restoreMyAccount failed", { error: error.message });
    return next(error);
  }
};

const securityEvents = async (req, res) => {
  try {
    // 1. Ensure the authenticated user exists.
    const userId = req.user?.userId;

    if (!userId || !mongoose.isValidObjectId(userId)) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    // 2. Parse pagination parameters.
    const page = Number(req.query.page ?? 1);
    const limit = Number(req.query.limit ?? 20);

    if (
      !Number.isSafeInteger(page) ||
      !Number.isSafeInteger(limit) ||
      page < 1 ||
      limit < 1 ||
      limit > 100
    ) {
      return res.status(400).json({
        success: false,
        message: "Page must be positive and limit must be between 1 and 100.",
      });
    }

    const skip = (page - 1) * limit;

    if (!Number.isSafeInteger(skip)) {
      return res.status(400).json({
        success: false,
        message: "Invalid pagination parameters.",
      });
    }

    // 3. Build a filter scoped to the authenticated user.
    const filter = { userId };

    const { eventType, outcome, severity, from, to } = req.query;

    const EVENT_TYPES = [
      "LOGIN_SUCCESS",
      "LOGIN_FAILED",
      "LOGOUT",
      "PASSWORD_CHANGED",
      "PASSWORD_CHANGE_FAILED",
      "PASSWORD_RESET_REQUESTED",
      "PASSWORD_RESET_COMPLETED",
      "EMAIL_VERIFICATION_SUCCEEDED",
      "EMAIL_CHANGED",
      "EMAIL_CHANGE_FAILED",
      "SESSION_CREATED",
      "SESSION_REVOKED",
      "ALL_SESSIONS_REVOKED",
      "ACCOUNT_LOCKED",
      "ACCOUNT_UNLOCKED",
      "ACCOUNT_DELETED",
      "SUSPICIOUS_ACTIVITY",
      "ACCESS_DENIED",
    ];

    const OUTCOMES = ["SUCCESS", "FAILURE", "BLOCKED"];

    const SEVERITIES = ["LOW", "MEDIUM", "HIGH", "CRITICAL"];

    if (eventType !== undefined) {
      if (typeof eventType !== "string" || !EVENT_TYPES.includes(eventType)) {
        return res.status(400).json({
          success: false,
          message: "Invalid security event type.",
        });
      }

      filter.eventType = eventType;
    }

    if (outcome !== undefined) {
      if (typeof outcome !== "string" || !OUTCOMES.includes(outcome)) {
        return res.status(400).json({
          success: false,
          message: "Invalid event outcome.",
        });
      }

      filter.outcome = outcome;
    }

    if (severity !== undefined) {
      if (typeof severity !== "string" || !SEVERITIES.includes(severity)) {
        return res.status(400).json({
          success: false,
          message: "Invalid event severity.",
        });
      }

      filter.severity = severity;
    }

    // 4. Apply an optional date range.
    if (from !== undefined || to !== undefined) {
      const startDate = from !== undefined ? new Date(from) : null;
      const endDate = to !== undefined ? new Date(to) : null;

      if (
        (startDate &&
          (typeof from !== "string" ||
            !Number.isFinite(startDate.getTime()))) ||
        (endDate &&
          (typeof to !== "string" || !Number.isFinite(endDate.getTime())))
      ) {
        return res.status(400).json({
          success: false,
          message: "Invalid date filter.",
        });
      }

      if (startDate && endDate && startDate > endDate) {
        return res.status(400).json({
          success: false,
          message: "'from' must be before or equal to 'to'.",
        });
      }

      filter.createdAt = {};

      if (startDate) {
        filter.createdAt.$gte = startDate;
      }

      if (endDate) {
        filter.createdAt.$lte = endDate;
      }
    }

    // 5. Fetch events and count matching records.
    const [events, total] = await Promise.all([
      SecurityEvent.find(filter)
        .select(
          [
            "_id",
            "eventType",
            "source",
            "outcome",
            "severity",
            "ipAddress",
            "userAgent",
            "requestId",
            "metadata",
            "createdAt",
          ].join(" ")
        )
        .sort({ createdAt: -1, _id: -1 })
        .skip(skip)
        .limit(limit)
        .maxTimeMS(5000)
        .lean()
        .exec(),

      SecurityEvent.countDocuments(filter).maxTimeMS(5000).exec(),
    ]);

    // 6. Return paginated results.
    return res.status(200).json({
      success: true,
      message: "Security events retrieved successfully.",
      data: {
        events,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
          hasNextPage: page * limit < total,
          hasPreviousPage: page > 1,
        },
      },
    });
  } catch (error) {
    // Do not expose internal database errors to clients.
    console.error("Security events controller error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to retrieve security events.",
    });
  }
};

export {
  registerUser,
  loginUser,
  logoutUser,
  sendPasswordResetOTP,
  verifyPasswordResetOtp,
  forgotPassword,
  refreshAccessToken,
  updateUserProfile,
  getAllUsers,
  getUserProfile,
  getCurrentUser,
  changePassword,
  deleteMyAccount,
  searchUser,
  generateEmailVerificationOtp,
  verifyEmail,
  generateUpdateEmailOtp,
  verifyUpdateEmailOtp,
  getUserStats,
  getUserActivity,
  getUserNotifications,
  getUserSessions,
  markNotificationAsRead,
  markAllNotificationsAsRead,
  resendEmailVerificationOTP,
  sessionRevocation,
  securityEvents,
  restoreMyAccount,
};
