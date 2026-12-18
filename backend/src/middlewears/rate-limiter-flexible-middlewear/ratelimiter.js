import { RateLimiterMemory, RateLimiterRedis } from "rate-limiter-flexible";
import redisClient from "../../config/redis.config.js"; // Adjust to your actual path


export const apiRateLimiter = new RateLimiterMemory({
  points: 100,
  duration: 60,
  blockDuration:300,//block for 5 minutes
});


// ratelimiter.js


// Email change: authenticated user limit
export const emailChangeUserLimiter = new RateLimiterRedis({
  storeClient: redisClient,
  keyPrefix: "flowdo:email-change:user",
  points: 3,
  duration: 60 * 60, // 1 hour
  blockDuration: 15 * 60, // 15 minutes
});

// Email change: IP protection
export const emailChangeIpLimiter = new RateLimiterRedis({
  storeClient: redisClient,
  keyPrefix: "flowdo:email-change:ip",
  points: 10,
  duration: 60 * 60,
  blockDuration: 15 * 60,
});