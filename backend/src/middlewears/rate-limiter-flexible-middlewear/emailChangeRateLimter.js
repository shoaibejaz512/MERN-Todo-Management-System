import { RateLimiterRes } from "rate-limiter-flexible";

import { emailChangeUserLimiter, emailChangeIpLimiter } from "./ratelimiter.js";

export const emailChangeRateLimit = async (req, res, next) => {
  try {
    // Route must be protected by verifyJWT first.
    const userId = req.user?.userId;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required.",
      });
    }

    const ip = req.ip;

    // First layer: authenticated user protection.
    await emailChangeUserLimiter.consume(userId);

    // Second layer: IP-based protection.
    await emailChangeIpLimiter.consume(ip);

    return next();
  } catch (error) {
    // Expected rate-limit rejection.
    if (error instanceof RateLimiterRes) {
      const retryAfter = Math.ceil(error.msBeforeNext / 1000);

      res.set("Retry-After", String(retryAfter));

      return res.status(429).json({
        success: false,
        message: "Too many email change attempts. Please try again later.",
        retryAfter,
      });
    }

    // Unexpected Redis or infrastructure failure.
    console.error("Email change rate limiter error:", error);

    // Fail closed for this security-sensitive endpoint.
    return res.status(503).json({
      success: false,
      message:
        "Email change service is temporarily unavailable. Please try again later.",
    });
  }
};
