import { Router } from "express";
import { authController } from "../controllers/auth.controller.js";
import { requireAuth } from "../middlewares/auth.middleware.js";

const authRouter = Router();

// Authenticate employee and issue access token and persistent refresh cookie
authRouter.post("/login", authController.login);

// Verify session and restore authenticated user
authRouter.get("/me", requireAuth, authController.getCurrentUser);

// Rotate refresh token and issue fresh short-lived access token
authRouter.post("/refresh", authController.refresh);

// Terminate session and clear authentication cookies
authRouter.post("/logout", authController.logout);

// Change current employee password
authRouter.post("/change-password", requireAuth, authController.changePassword);

// Defer temporary password setup for the current session
authRouter.post(
  "/skip-password-change",
  requireAuth,
  authController.skipPasswordChange,
);

export { authRouter };
