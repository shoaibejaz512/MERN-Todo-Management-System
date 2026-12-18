import { Router } from "express";
import {
  sendPasswordResetOTP,
  loginUser,
  logoutUser,
  registerUser,
  verifyPasswordResetOtp,
  forgotPassword,
  refreshAccessToken,
  updateUserProfile,
  getAllUsers,
  getUserProfile,
  getCurrentUser,
  changePassword,
  deleteMyAccount,
  // emailChangeSecurity,
  verifyUpdateEmailOtp,
  generateEmailVerificationOtp,
  verifyEmail,
  generateUpdateEmailOtp,
  getUserStats,
  getUserActivity,
  getUserNotifications,
  getUserSessions,
  markNotificationAsRead,
  markAllNotificationsAsRead,
  resendEmailVerificationOTP,
  sessionRevocation,
  restoreMyAccount,
  securityEvents,
  searchUser,
} from "../controllers/user.auth.controller.js";
import { validate } from "../middlewears/validatorsMddleware/validation.middleware.js";
import { registerSchema } from "../validations/user.validation.js";
import { verifyJWT } from "../middlewears/auth/use.auth.middleware.js";
import { verifyEmailSchema, verifyOtpSchema } from "../validations/otp.validate.js";
import { otpRateLimiter } from "../middlewears/rate-limiter-flexible-middlewear/otpRateLimter.js";
import { loginRateLimit } from "../middlewears/rate-limiter-flexible-middlewear/loginRatelimiter.js";
import { registerRateLimit } from "../middlewears/rate-limiter-flexible-middlewear/registerRateLimiter.js";
import upload from "../middlewears/multer/upload.js";
import { protectLoginBruteForce } from "../middlewears/protectLoginBruteForce.js";
import { cacheInvalidationAudit } from "../controllers/cacheInvalidationAudit.controller.js";

import {apiLimiter} from "../middlewears/rate-limiter-flexible-middlewear/apiLimiter.js"
import { emailVerificationLimiter } from "../middlewears/rate-limiter-flexible-middlewear/verifyemailLimiter.js";
import { updateEmailOtpLimiter } from "../middlewears/rate-limiter-flexible-middlewear/updateemaillimiter.js";
import { requireRecentAuth } from "../middlewears/requireRecentAuth.js";
import { beginMfaSetup, confirmMfaSetup, regenerateRecoveryCodes, verifyMfaCode, verifyRecoveryCode } from "../controllers/mfa.controller.js";
import { validateRecoveryCodeBody, validateTotpBody } from "../validations/mfa.validation.js";
import { disableMfa } from "../service/mfa.service.js";
import { authorizeGroupPermission } from "../middlewears/authorizeGroupPermission.js";
import {emailChangeSecurity} from "../controllers/emailChange.controller.js";
import { accountDeletionReAuthentication } from "../middlewears/auth/accountDeletionReAuthentication.js";
import { getUserActivityHistory } from "../controllers/userActivity.controller.js";

const router = Router();

router
  .route("/register")
  .post(validate(registerSchema), registerRateLimit, registerUser);
router.route("/login").post(loginRateLimit,protectLoginBruteForce, loginUser);
router.route("/logout").post(verifyJWT, logoutUser);
router
  .route("/send-password-reset-otp")
  .post(otpRateLimiter, sendPasswordResetOTP);
router
  .route("/verify-password-reset-otp")
  .post(validate(verifyOtpSchema), verifyPasswordResetOtp);

router.route("/forgot-password").post(verifyJWT,forgotPassword);
router.route("/change-password").patch(verifyJWT, changePassword);
router.route("/refresh-token").post(refreshAccessToken);
router
  .route("/update-profile")
  .put(verifyJWT, upload.single("profileImage"), updateUserProfile);
router.route("/").get(verifyJWT, getAllUsers);
router.route("/delete-account").delete(verifyJWT,accountDeletionReAuthentication, deleteMyAccount);
router.route("/me").get(verifyJWT, getCurrentUser);
router.route("/:id").get(verifyJWT, getUserProfile);


router
  .route("/email/change")
  .post(verifyJWT, apiLimiter, emailChangeSecurity);

router
  .route("/email/change/verify")
  .post(verifyJWT, apiLimiter, verifyUpdateEmailOtp);

router.get(
  "/cache-invalidation-audit",
  verifyJWT,
  authorizeGroupPermission("ADMIN"),
  cacheInvalidationAudit
);

// Search users
router.get(
  "/search",
  verifyJWT,
  apiLimiter,
  searchUser
);


// Generate email verification OTP
router.post(
  "/email/verification/otp",
  verifyJWT,
  otpRateLimiter,
  generateEmailVerificationOtp
);

router.post(
  "/me/verify-email",
  verifyJWT,
  emailVerificationLimiter,
  validate(verifyEmailSchema),
  verifyEmail
);

router.post(
  "/me/update-email/send-otp",
  verifyJWT,
  otpRateLimiter,
  requireRecentAuth,
  updateEmailOtpLimiter,
  generateUpdateEmailOtp
);

router.get("/stats", verifyJWT, authorizeGroupPermission("ADMIN"),apiLimiter, getUserStats);

router.get(
  "/activity",
  verifyJWT,
  authorizeGroupPermission("ADMIN"),
  apiLimiter,
  getUserActivity
);

router.get("/notifications", verifyJWT, apiLimiter, getUserNotifications);

router.get("/session",verifyJWT,apiLimiter,getUserSessions);


router.patch("/:notificationId/read", verifyJWT, markNotificationAsRead);

// Mark all notifications as read
router.patch(
  "/read-all",
  verifyJWT,
  markAllNotificationsAsRead
);

router.post(
  "/me/email-verification/resend-otp",
  verifyJWT,
  otpRateLimiter,
  resendEmailVerificationOTP,
);


// Revoke a specific user session
router.delete(
  "/me/sessions/:sessionId",
  verifyJWT,
  apiLimiter,
  sessionRevocation
);

// Restore a soft-deleted user account
router.post(
  "/restore-account",
  restoreMyAccount
);

// Get authenticated user's security events
router.get(
  "/me/security-events",
  apiLimiter,
  verifyJWT,
  securityEvents
);

// TODO: PENDING AFTER COMPLETING THSI ROUTES ONLY MFA/2FA FEATURE IMPLEMENTED

router.post("/setup", verifyJWT,apiLimiter, beginMfaSetup);

router.post(
  "/setup/confirm",
  verifyJWT,
  apiLimiter,
  validateTotpBody,
  confirmMfaSetup
);

router.post(
  "/verify",
  verifyJWT,
  apiLimiter,
  validateTotpBody,
  verifyMfaCode
);

router.post(
  "/recovery/verify",
  verifyJWT,
  validateRecoveryCodeBody,
  verifyRecoveryCode
);

router.post(
  "/disable",
  verifyJWT,
  requireRecentAuth(),
  validateTotpBody,
  disableMfa
);

router.post(
  "/recovery/regenerate",
  verifyJWT,
  requireRecentAuth(),
  validateTotpBody,
  regenerateRecoveryCodes
);

router.get(
  "/history",
  verifyJWT,
  apiLimiter,
  getUserActivityHistory
);

export default router;