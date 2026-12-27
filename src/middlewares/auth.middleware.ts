import { Request, Response, NextFunction } from "express";
import mongoose from "mongoose";
import { User, UserRole } from "../models/user.model.js";
import { authService, AUTH_COOKIE_NAME } from "../services/auth.service.js";
import { AuthUser } from "../types/auth.types.js";
import { sanitizeErrorMessage } from "../config/db.js";
import { env } from "../config/env.js";

// Extend Express Request interface to include authenticated user and parsed cookies
declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      cookies?: Record<string, string>;
    }
  }
}

/**
 * Parses cookies from Cookie header string.
 */
export const parseCookies = (cookieHeader?: string): Record<string, string> => {
  if (!cookieHeader) return {};
  const cookies: Record<string, string> = {};
  cookieHeader.split(";").forEach((part) => {
    const [rawKey, ...rawVal] = part.trim().split("=");
    if (rawKey) {
      const encodedValue = rawVal.join("=");
      try {
        cookies[rawKey] = decodeURIComponent(encodedValue);
      } catch {
        cookies[rawKey] = encodedValue;
      }
    }
  });
  return cookies;
};

/**
 * Safely extracts the origin from a Referer header without throwing on malformed input.
 */
export const extractRefererOrigin = (referer?: string): string | undefined => {
  if (!referer) return undefined;
  try {
    return new URL(referer).origin;
  } catch {
    return undefined;
  }
};

/**
 * Normalizes a configured or incoming HTTP/HTTPS origin using URL parsing.
 * Rejects wildcard "*", literal "null", non-http(s) schemes, and malformed values.
 */
export const normalizeOrigin = (raw?: string): string | null => {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "*" || trimmed.toLowerCase() === "null") {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
};

/**
 * Returns normalized exact origins explicitly allowed by CLIENT_ORIGIN.
 */
export const getConfiguredOrigins = (): string[] => {
  const rawList = env.CLIENT_ORIGIN
    ? env.CLIENT_ORIGIN.split(",")
    : ["http://localhost:5173"];
  const normalized = new Set<string>();
  for (const entry of rawList) {
    const origin = normalizeOrigin(entry);
    if (origin) normalized.add(origin);
  }
  return Array.from(normalized);
};

/**
 * Validates request origin against allowed origins for CSRF and CORS protection.
 */
export const isAllowedOrigin = (origin?: string): boolean => {
  if (!origin) return true;
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;

  const configuredOrigins = getConfiguredOrigins();
  if (configuredOrigins.includes(normalized)) return true;

  if (env.NODE_ENV === "development") {
    return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(normalized);
  }

  return false;
};

/**
 * Middleware ensuring incoming requests supply a valid, unexpired JWT access token,
 * via either Bearer Authorization header or persistent HttpOnly session cookie.
 * Validates the user's current existence, active status, and current role in MongoDB.
 * Never relies solely on claims stored in an old token.
 */
export const requireAuth = async (
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<Response | void> => {
  let token: string | undefined;
  let bearerToken: string | undefined;
  let isFromCookie = false;
  const cookies = req.cookies || parseCookies(req.headers.cookie);
  const cookieToken = cookies[AUTH_COOKIE_NAME];

  const authHeader = req.headers.authorization;

  if (authHeader) {
    if (!authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        error: "Unauthorized",
        message: "Authentication required. Missing or malformed Bearer token.",
      });
    }
    bearerToken = authHeader.slice(7).trim();
    if (!bearerToken) {
      return res.status(401).json({
        success: false,
        error: "Unauthorized",
        message: "Authentication required. Token missing.",
      });
    }
    token = bearerToken;
  }

  // Fall back to HttpOnly session cookie if no Authorization header provided
  if (!token && cookieToken) {
    token = cookieToken;
    isFromCookie = true;
  }

  if (!token) {
    return res.status(401).json({
      success: false,
      error: "Unauthorized",
      message: "Authentication required. Missing or malformed Bearer token.",
    });
  }

  // 1. Verify token signature and expiration (if a stale Bearer expired while a newer session cookie exists, recover safely via cookie)
  let payload: any;
  try {
    payload = authService.verifyToken(token);
  } catch (verifyErr: unknown) {
    const errName = (verifyErr as { name?: string })?.name;
    if (
      !isFromCookie &&
      errName === "TokenExpiredError" &&
      cookieToken &&
      cookieToken !== bearerToken
    ) {
      try {
        payload = authService.verifyToken(cookieToken);
        isFromCookie = true;
      } catch {
        return res.status(401).json({
          success: false,
          error: "Unauthorized",
          message: "Invalid, expired, or tampered authentication token.",
        });
      }
    } else {
      return res.status(401).json({
        success: false,
        error: "Unauthorized",
        message: "Invalid, expired, or tampered authentication token.",
      });
    }
  }

  // CSRF Defense for cookie-authenticated mutating requests (POST, PUT, PATCH, DELETE)
  if (
    isFromCookie &&
    ["POST", "PUT", "PATCH", "DELETE"].includes(req.method.toUpperCase())
  ) {
    const origin =
      req.headers.origin || extractRefererOrigin(req.headers.referer);
    if (origin && !isAllowedOrigin(origin)) {
      return res.status(403).json({
        success: false,
        error: "Forbidden",
        message: "CSRF validation failed: Unauthorized request origin.",
      });
    }
  }

  // 2. Verify current user existence and active status in MongoDB
  try {
    // If DB is disconnected, do NOT treat as 401 Unauthorized - return 503 so client preserves valid session
    if (
      mongoose.connection.readyState !== 1 &&
      (User.findById as any) === (mongoose.Model as any).findById
    ) {
      return res.status(503).json({
        success: false,
        error: "DatabaseUnavailable",
        message:
          "Database service is temporarily unavailable. Please retry shortly.",
      });
    }

    const userQuery = User.findById(payload.sub).select(
      "name email phone role isActive mustChangePassword",
    ) as unknown as {
      lean?: () => Promise<any>;
    } & Promise<any>;
    const user =
      typeof userQuery?.lean === "function"
        ? await userQuery.lean()
        : await userQuery;

    if (!user) {
      return res.status(401).json({
        success: false,
        error: "Unauthorized",
        message: "User account no longer exists.",
      });
    }

    if (!user.isActive) {
      return res.status(401).json({
        success: false,
        error: "Unauthorized",
        message: "User account has been deactivated.",
      });
    }

    // Enforce mandatory password change on backend.
    // Allow session verification and password setup endpoints,
    // while keeping all protected CRM business APIs restricted.
    const pathWithoutQuery = (req.originalUrl || req.url || "")
      .split("?")[0]
      .replace(/\/+$/, "");

    const requestMethod = req.method.toUpperCase();

    const isSessionVerificationEndpoint =
      requestMethod === "GET" && pathWithoutQuery === "/api/v1/auth/me";

    const isPasswordSetupBypassEndpoint =
      isSessionVerificationEndpoint ||
      pathWithoutQuery.endsWith("/auth/change-password") ||
      pathWithoutQuery.endsWith("/auth/skip-password-change");

    const isPasswordChangeSkippedForSession = Boolean(
      payload?.skipPasswordChange,
    );

    if (
      user.mustChangePassword &&
      !isPasswordChangeSkippedForSession &&
      !isPasswordSetupBypassEndpoint
    ) {
      return res.status(403).json({
        success: false,
        error: "PasswordChangeRequired",
        message:
          "Temporary password change required. You must change your temporary password before accessing CRM operations.",
      });
    }

    // Attach fresh database user identity and current role to the request
    req.user = {
      id: user._id.toString(),
      name: user.name,
      email: user.email,
      phone: user.phone || null,
      role: user.role,
      mustChangePassword:
        Boolean(user.mustChangePassword) && !isPasswordChangeSkippedForSession,
    };

    return next();
  } catch (dbErr: unknown) {
    console.error(
      "[requireAuth] Database verification error:",
      sanitizeErrorMessage(dbErr),
    );
    return res.status(503).json({
      success: false,
      error: "DatabaseUnavailable",
      message: "Database connection failed. Please retry shortly.",
    });
  }
};

/**
 * Middleware restricting endpoint access to specific authorized employee roles.
 * Must be used after requireAuth.
 */
export const requireRole = (...allowedRoles: UserRole[]) => {
  return (req: Request, res: Response, next: NextFunction): Response | void => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        error: "Unauthorized",
        message: "Authentication required.",
      });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        error: "Forbidden",
        message: `Access denied. Requires one of the following roles: ${allowedRoles.join(", ")}.`,
      });
    }

    return next();
  };
};
