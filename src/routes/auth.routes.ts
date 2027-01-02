import { Router } from "express";
import { authController } from "../controllers/auth.controller.js";
import { requireAuth } from "../middlewares/auth.middleware.js";
import {
  AuthRateLimiterConfig,
  createAuthRateLimiters,
} from "../middlewares/rate-limit.middleware.js";

export const createAuthRouter = (rateLimitConfig?: AuthRateLimiterConfig): Router => {
  const router = Router();
  const limiters = createAuthRateLimiters(rateLimitConfig);

  // Authenticate employee and issue access token and persistent refresh cookie
  router.post("/login", limiters.loginLimiter, authController.login);

  // Verify session and restore authenticated user (decoupled from login brute-force limits)
  router.get(
    "/me",
    limiters.sessionVerifyPreLimiter,
    requireAuth,
    limiters.sessionVerifyUserLimiter,
    authController.getCurrentUser,
  );

  // Single-round-trip persistent session bootstrap (verifies access token OR silently rotates refresh cookie)
  router.post("/session", limiters.refreshLimiter, authController.bootstrapSession);

  // Rotate refresh token and issue fresh short-lived access token
  router.post("/refresh", limiters.refreshLimiter, authController.refresh);

  // Terminate session and clear authentication cookies
  router.post("/logout", authController.logout);

  // Change current employee password
  router.post(
    "/change-password",
    requireAuth,
    limiters.authMutationUserLimiter,
    authController.changePassword,
  );

  // Defer temporary password setup for the current session
  router.post(
    "/skip-password-change",
    requireAuth,
    limiters.authMutationUserLimiter,
    authController.skipPasswordChange,
  );

  return router;
};

const authRouter = createAuthRouter();

export { authRouter };
