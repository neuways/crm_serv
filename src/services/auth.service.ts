import crypto from "crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { Request, CookieOptions } from "express";
import mongoose from "mongoose";
import { OAuth2Client } from "google-auth-library";
import { User, IUser, UserRole } from "../models/user.model.js";
import {
  RefreshToken,
  IRefreshToken,
  RefreshTokenRevokeReason,
} from "../models/refresh-token.model.js";
import { env } from "../config/env.js";
import { isDatabaseError, withOptionalTransaction } from "../config/db.js";
import { normalizeEmail } from "../utils/normalization.js";
import {
  AuthUser,
  JWTPayload,
  LoginInput,
  LoginResult,
  SessionMetadata,
  GoogleLoginInput,
  GoogleTokenPayload,
  IGoogleTokenVerifier,
} from "../types/auth.types.js";

export const BCRYPT_SALT_ROUNDS = 12;
export const ACCESS_TOKEN_EXPIRES_IN = env.ACCESS_TOKEN_EXPIRES_IN || "15m";
export const REFRESH_TOKEN_EXPIRES_IN = env.REFRESH_TOKEN_EXPIRES_IN || "30d";
export const REFRESH_SESSION_ABSOLUTE_EXPIRES_IN =
  env.REFRESH_SESSION_ABSOLUTE_EXPIRES_IN || "90d";
export const JWT_EXPIRES_IN = ACCESS_TOKEN_EXPIRES_IN;
export const JWT_ISSUER = "nueways-crm-api";
export const JWT_AUDIENCE = "nueways-crm-client";
export const AUTH_COOKIE_NAME = "nueways_session";
export const REFRESH_COOKIE_NAME = "nueways_refresh";
export const REFRESH_COOKIE_PATH = "/api/v1/auth";

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;
// Bounded window strictly for distinguishing genuine concurrent / multi-instance
// rotation races from post-rotation replay attacks. Never issues new tokens for old token.
export const REFRESH_ROTATION_RACE_WINDOW_MS = 10_000;

const createAuthError = (
  message: string,
  statusCode: number,
  errorCode: string,
): Error & { statusCode: number; errorCode: string } => {
  const err = new Error(message) as Error & {
    statusCode: number;
    errorCode: string;
  };
  err.statusCode = statusCode;
  err.errorCode = errorCode;
  return err;
};

/**
 * Parses duration strings such as '15m', '8h', or '7d' into milliseconds.
 */
export const parseDurationToMs = (
  duration: string,
  fallbackMs: number,
): number => {
  const trimmed = duration.trim().toLowerCase();
  const match = /^(\d+)\s*(ms|s|m|h|d)$/.exec(trimmed);
  if (!match) {
    const numericSeconds = Number(trimmed);
    return Number.isFinite(numericSeconds) && numericSeconds > 0
      ? numericSeconds * 1000
      : fallbackMs;
  }

  const value = Number(match[1]);
  const unit = match[2];
  const multipliers: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
  };
  return value * (multipliers[unit] || 1000);
};

export const REFRESH_COOKIE_MAX_AGE_MS = parseDurationToMs(
  REFRESH_TOKEN_EXPIRES_IN,
  THIRTY_DAYS_MS,
);
export const AUTH_COOKIE_MAX_AGE_MS = REFRESH_COOKIE_MAX_AGE_MS;
export const ABSOLUTE_SESSION_MAX_AGE_MS = Math.max(
  REFRESH_COOKIE_MAX_AGE_MS,
  parseDurationToMs(REFRESH_SESSION_ABSOLUTE_EXPIRES_IN, NINETY_DAYS_MS),
);

const extractHostname = (hostOrUrl?: string): string | null => {
  if (!hostOrUrl) return null;
  const trimmed = hostOrUrl.trim();
  if (!trimmed) return null;
  try {
    const url = trimmed.includes("://")
      ? new URL(trimmed)
      : new URL(`http://${trimmed}`);
    return url.hostname.toLowerCase();
  } catch {
    return trimmed.split(":")[0].toLowerCase() || null;
  }
};

const resolveCookieSecurity = (
  req?: Request,
): {
  secure: boolean;
  sameSite: "lax" | "strict" | "none";
  domain?: string;
} => {
  const forwardedProtoRaw = req?.headers["x-forwarded-proto"];
  const forwardedProto =
    typeof forwardedProtoRaw === "string"
      ? forwardedProtoRaw.split(",")[0].trim().toLowerCase()
      : Array.isArray(forwardedProtoRaw) && forwardedProtoRaw.length > 0
        ? forwardedProtoRaw[0].split(",")[0].trim().toLowerCase()
        : "";

  const isHttps = req
    ? Boolean(req.secure || forwardedProto === "https")
    : env.NODE_ENV === "production";
  const originHost = extractHostname(
    typeof req?.headers.origin === "string" ? req.headers.origin : undefined,
  );
  const forwardedHostRaw = req?.headers["x-forwarded-host"];
  const forwardedHost =
    typeof forwardedHostRaw === "string"
      ? forwardedHostRaw.split(",")[0].trim()
      : Array.isArray(forwardedHostRaw) && forwardedHostRaw.length > 0
        ? forwardedHostRaw[0].split(",")[0].trim()
        : undefined;
  const serverHost = extractHostname(
    forwardedHost ||
      (typeof req?.headers.host === "string" ? req.headers.host : undefined),
  );
  const isCrossSite = Boolean(
    originHost && serverHost && originHost !== serverHost,
  );

  let sameSite: "lax" | "strict" | "none" = env.COOKIE_SAME_SITE || "lax";
  if (!env.COOKIE_SAME_SITE && isCrossSite && isHttps) {
    sameSite = "none";
  }

  const secure =
    sameSite === "none" ? true : req ? isHttps : env.NODE_ENV === "production";

  return {
    secure,
    sameSite,
    ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {}),
  };
};

export const getAuthCookieOptions = (
  req?: Request,
  maxAgeMs?: number,
): CookieOptions => {
  const security = resolveCookieSecurity(req);
  return {
    httpOnly: true,
    secure: security.secure,
    sameSite: security.sameSite,
    maxAge:
      maxAgeMs !== undefined
        ? Math.max(0, maxAgeMs)
        : AUTH_COOKIE_MAX_AGE_MS,
    path: "/",
    ...(security.domain ? { domain: security.domain } : {}),
  };
};

export const getRefreshCookieOptions = (
  req?: Request,
  maxAgeMs?: number,
): CookieOptions => {
  const security = resolveCookieSecurity(req);
  return {
    httpOnly: true,
    secure: security.secure,
    sameSite: security.sameSite,
    maxAge:
      maxAgeMs !== undefined
        ? Math.max(0, maxAgeMs)
        : REFRESH_COOKIE_MAX_AGE_MS,
    path: REFRESH_COOKIE_PATH,
    ...(security.domain ? { domain: security.domain } : {}),
  };
};

export const getClearCookieOptions = (req?: Request): CookieOptions => {
  const security = resolveCookieSecurity(req);
  return {
    httpOnly: true,
    secure: security.secure,
    sameSite: security.sameSite,
    path: "/",
    ...(security.domain ? { domain: security.domain } : {}),
  };
};

export const getClearRefreshCookieOptions = (req?: Request): CookieOptions => {
  const security = resolveCookieSecurity(req);
  return {
    httpOnly: true,
    secure: security.secure,
    sameSite: security.sameSite,
    path: REFRESH_COOKIE_PATH,
    ...(security.domain ? { domain: security.domain } : {}),
  };
};

const hashRefreshToken = (rawToken: string): string => {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
};

const isRefreshStoreAvailable = (): boolean => {
  const flaggedMock = Boolean(
    (RefreshToken as unknown as { _isMocked?: boolean })._isMocked,
  );
  const methodsOverridden =
    (RefreshToken.findOne as unknown) !== (mongoose.Model.findOne as unknown) ||
    (RefreshToken.create as unknown) !== (mongoose.Model.create as unknown);
  return (
    mongoose.connection.readyState === 1 || flaggedMock || methodsOverridden
  );
};

const findUserLeanSafe = async (userId: string): Promise<IUser | null> => {
  const query = User.findById(userId).select(
    "name email phone role isActive mustChangePassword",
  ) as unknown as {
    lean?: () => Promise<IUser | null>;
  } & Promise<IUser | null>;

  if (typeof query.lean === "function") {
    return query.lean();
  }
  return query;
};

/**
 * Production implementation verifying Google ID tokens via Google's official JWKS certificates.
 */
export class RealGoogleTokenVerifier implements IGoogleTokenVerifier {
  private client = new OAuth2Client();

  async verifyIdToken(
    idToken: string,
    audience: string,
  ): Promise<GoogleTokenPayload> {
    const ticket = await this.client.verifyIdToken({
      idToken,
      audience,
    });
    const payload = ticket.getPayload();
    if (!payload || !payload.sub || !payload.email) {
      throw new Error("Invalid Google token payload");
    }
    return {
      sub: payload.sub,
      email: payload.email,
      email_verified: Boolean(payload.email_verified),
      name: payload.name,
    };
  }
}

export class AuthService {
  private googleVerifier: IGoogleTokenVerifier = new RealGoogleTokenVerifier();
  private inflightRefreshByTokenHash = new Map<
    string,
    Promise<LoginResult & { refreshTokenExpiresAt?: Date }>
  >();

  /**
   * Allows automated tests to inject a mock verifier without compromising production security.
   */
  setGoogleVerifier(verifier: IGoogleTokenVerifier): void {
    this.googleVerifier = verifier;
  }
  /**
   * Hashes a plaintext password using bcryptjs with work factor 12.
   */
  async hashPassword(password: string): Promise<string> {
    return bcrypt.hash(password, BCRYPT_SALT_ROUNDS);
  }

  /**
   * Securely compares a plaintext password with a bcrypt hash.
   */
  async verifyPassword(password: string, hash: string): Promise<boolean> {
    return bcrypt.compare(password, hash);
  }

  /**
   * Signs a short-lived JWT access token (default 15m) using HS256 with issuer and audience claims.
   */
  generateToken(
    user: { id: string; email: string; role: UserRole },
    options?: { skipPasswordChange?: boolean },
  ): string {
    const payload: JWTPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      tokenType: "access",
      ...(options?.skipPasswordChange ? { skipPasswordChange: true } : {}),
    };

    return jwt.sign(payload, env.JWT_SECRET, {
      algorithm: "HS256",
      expiresIn: ACCESS_TOKEN_EXPIRES_IN as jwt.SignOptions["expiresIn"],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      jwtid: crypto.randomUUID(),
    });
  }

  /**
   * Verifies and decodes a JWT access token.
   * Strictly enforces HS256 algorithm, issuer, audience, and access tokenType.
   * Throws if expired, tampered, invalid algorithm, wrong issuer/audience, or invalid signature.
   */
  verifyToken(token: string): JWTPayload {
    const decoded = jwt.verify(token, env.JWT_SECRET, {
      algorithms: ["HS256"],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    }) as JWTPayload & { tokenType?: string };

    if (decoded.tokenType && decoded.tokenType !== "access") {
      throw new Error("Invalid token type.");
    }

    return decoded;
  }

  /**
   * Issues a cryptographic rotating refresh token linked to a device session family.
   * Sets the initial sliding inactivity expiration and anchors the 90-day absolute session cap.
   */
  private async issueRefreshSession(
    userId: string,
    metadata?: SessionMetadata,
    options?: {
      skipPasswordChange?: boolean;
      familyId?: string;
      expiresAt?: Date;
      sessionStartedAt?: Date;
      absoluteExpiresAt?: Date;
      overrideTokenHash?: string;
      rawToken?: string;
    },
  ): Promise<{ rawToken: string; expiresAt: Date } | undefined> {
    if (!isRefreshStoreAvailable()) {
      return undefined;
    }

    const nowMs = Date.now();
    const sessionStartedAt = options?.sessionStartedAt || new Date(nowMs);
    const absoluteExpiresAt =
      options?.absoluteExpiresAt ||
      new Date(sessionStartedAt.getTime() + ABSOLUTE_SESSION_MAX_AGE_MS);
    const slidingExpiresAt = new Date(
      Math.min(nowMs + REFRESH_COOKIE_MAX_AGE_MS, absoluteExpiresAt.getTime()),
    );

    const rawToken =
      options?.rawToken || crypto.randomBytes(48).toString("base64url");
    const tokenHash = options?.overrideTokenHash || hashRefreshToken(rawToken);
    const familyId = options?.familyId || crypto.randomUUID();
    const expiresAt = options?.expiresAt || slidingExpiresAt;

    await RefreshToken.create({
      userId,
      familyId,
      tokenHash,
      expiresAt,
      sessionStartedAt,
      absoluteExpiresAt,
      skipPasswordChange: Boolean(options?.skipPasswordChange),
      createdByIp: metadata?.ipAddress || null,
      userAgent: metadata?.userAgent || null,
    });

    return { rawToken, expiresAt };
  }

  /**
   * Authenticates an employee by email and password.
   * Enforces account active status and returns a short-lived access token + rotating refresh token.
   */
  async login(
    input: LoginInput,
    metadata?: SessionMetadata,
  ): Promise<LoginResult> {
    if (!input.email || typeof input.email !== "string") {
      throw new Error("Email is required");
    }

    if (!input.password || typeof input.password !== "string") {
      throw new Error("Password is required");
    }

    const normalizedEmail = normalizeEmail(input.email);
    if (!normalizedEmail) {
      throw new Error("Invalid email or password");
    }

    // Explicitly select passwordHash as it is excluded by default in schema (select: false)
    const user =
      (await User.findOne({ email: normalizedEmail }).select(
        "+passwordHash",
      )) ||
      (input.email !== normalizedEmail
        ? await User.findOne({ email: input.email }).select("+passwordHash")
        : null);

    // Generic error for nonexistent user or missing password hash (prevents account enumeration)
    if (!user || !user.passwordHash) {
      throw new Error("Invalid email or password");
    }

    // Verify password hash
    const isPasswordValid = await this.verifyPassword(
      input.password,
      user.passwordHash,
    );
    if (!isPasswordValid) {
      throw new Error("Invalid email or password");
    }

    // Enforce active status
    if (!user.isActive) {
      throw new Error("Account is deactivated. Contact an administrator.");
    }

    const authUser: AuthUser = {
      id: user._id.toString(),
      name: user.name,
      email: user.email,
      phone: user.phone || null,
      role: user.role,
      mustChangePassword: Boolean(user.mustChangePassword),
    };

    const token = this.generateToken(authUser);
    const issuedRefresh = await this.issueRefreshSession(authUser.id, metadata);

    return {
      token,
      ...(issuedRefresh
        ? {
            refreshToken: issuedRefresh.rawToken,
            refreshTokenExpiresAt: issuedRefresh.expiresAt,
          }
        : {}),
      expiresIn: ACCESS_TOKEN_EXPIRES_IN,
      user: authUser,
    };
  }

  /**
   * Authenticates an employee via verified Google ID token.
   * Enforces that the CRM account already exists, is active, and loads the role exclusively from MongoDB.
   * Performs safe atomic account linking without automatic user creation.
   */
  async loginWithGoogle(
    input: GoogleLoginInput,
    metadata?: SessionMetadata,
  ): Promise<LoginResult> {
    if (!env.GOOGLE_CLIENT_ID) {
      const err = new Error(
        "Google Sign-In is not configured on this server. GOOGLE_CLIENT_ID is missing.",
      );
      (err as any).statusCode = 503;
      throw err;
    }

    if (!input.idToken || typeof input.idToken !== "string") {
      const err = new Error("Google ID token is required");
      (err as any).statusCode = 400;
      throw err;
    }

    let payload: GoogleTokenPayload;
    try {
      payload = await this.googleVerifier.verifyIdToken(
        input.idToken,
        env.GOOGLE_CLIENT_ID,
      );
    } catch (_err) {
      const err = new Error(
        "Invalid, expired, or tampered Google authentication token.",
      );
      (err as any).statusCode = 401;
      throw err;
    }

    if (!payload.email_verified) {
      const err = new Error(
        "Google email address is not verified. Unverified accounts cannot access the CRM.",
      );
      (err as any).statusCode = 401;
      throw err;
    }

    const normalizedEmail = normalizeEmail(payload.email);
    if (!normalizedEmail) {
      const err = new Error("Invalid email in Google token.");
      (err as any).statusCode = 401;
      throw err;
    }

    // Step 1: Look up by previously linked stable googleSub
    let user = await User.findOne({ googleSub: payload.sub });

    if (user) {
      // Enforce active status
      if (!user.isActive) {
        const err = new Error(
          "Account is deactivated. Contact an administrator.",
        );
        (err as any).statusCode = 401;
        throw err;
      }

      // Security check: Verify email matches current profile
      if (user.email !== normalizedEmail) {
        const err = new Error(
          "Account identity conflict: Linked Google identity email does not match registered CRM profile. Contact an administrator.",
        );
        (err as any).statusCode = 401;
        throw err;
      }

      // If account still had mustChangePassword: true, invalidate temporary password and clear flag
      if (user.mustChangePassword) {
        const randomEntropy = crypto.randomBytes(32).toString("hex");
        user.passwordHash = await this.hashPassword(randomEntropy);
        user.mustChangePassword = false;
        await user.save();
      }
    } else {
      // Step 2: Unlinked Google identity. Query strictly for pre-existing CRM user by exact normalized email
      const candidateUser = await User.findOne({
        email: normalizedEmail,
      }).select("+googleSub");

      if (!candidateUser) {
        // Unknown account: Never automatically register CRM users
        const err = new Error(
          "Access Denied: No authorized CRM account was found matching this Google identity. Self-registration is disabled.",
        );
        (err as any).statusCode = 401;
        throw err;
      }

      if (!candidateUser.isActive) {
        const err = new Error(
          "Account is deactivated. Contact an administrator.",
        );
        (err as any).statusCode = 401;
        throw err;
      }

      // Reject if account is already linked to a different Google identity
      if (candidateUser.googleSub && candidateUser.googleSub !== payload.sub) {
        const err = new Error(
          "Account identity conflict: A different Google identity is already linked to this CRM account. Administrator-assisted linking is required.",
        );
        (err as any).statusCode = 401;
        throw err;
      }

      // Security: If employee was provisioned with a temporary password (mustChangePassword: true),
      // authenticating with Google invalidates the temporary password with 256-bit cryptographic entropy
      // and clears mustChangePassword, closing credential backdoors while granting immediate Google SSO access.
      const updateFields: Record<string, unknown> = {
        googleSub: payload.sub,
      };

      if (candidateUser.mustChangePassword) {
        const randomEntropy = crypto.randomBytes(32).toString("hex");
        updateFields.passwordHash = await this.hashPassword(randomEntropy);
        updateFields.mustChangePassword = false;
      }

      // Atomic account linking to prevent concurrent race conditions
      const linkedUser = await User.findOneAndUpdate(
        {
          _id: candidateUser._id,
          $or: [{ googleSub: { $exists: false } }, { googleSub: null }],
        },
        { $set: updateFields },
        { new: true },
      );

      if (!linkedUser) {
        // Handle concurrent linking attempts safely
        const fresh = await User.findById(candidateUser._id).select(
          "+googleSub",
        );
        if (fresh?.googleSub !== payload.sub) {
          const err = new Error(
            "Account linking conflict detected during concurrent sign-in. Administrator-assisted linking is required.",
          );
          (err as any).statusCode = 401;
          throw err;
        }
        user = fresh;
      } else {
        user = linkedUser;
      }
    }

    // Step 3: Populate role strictly from trusted MongoDB user record
    const authUser: AuthUser = {
      id: user._id.toString(),
      name: user.name,
      email: user.email,
      phone: user.phone || null,
      role: user.role,
      mustChangePassword: Boolean(user.mustChangePassword),
    };

    const token = this.generateToken(authUser);
    const issuedRefresh = await this.issueRefreshSession(authUser.id, metadata);

    return {
      token,
      ...(issuedRefresh
        ? {
            refreshToken: issuedRefresh.rawToken,
            refreshTokenExpiresAt: issuedRefresh.expiresAt,
          }
        : {}),
      expiresIn: ACCESS_TOKEN_EXPIRES_IN,
      user: authUser,
    };
  }

  /**
   * Computes bounded sliding refresh expiration:
   *   newExpiry = min(now + REFRESH_COOKIE_MAX_AGE_MS, sessionAbsoluteCap)
   * Preserves backward compatibility for legacy refresh tokens lacking sessionStartedAt/absoluteExpiresAt
   * without inventing an original session start date.
   */
  private resolveRefreshExpiryBounds(
    existingToken: IRefreshToken,
    nowMs: number,
  ): {
    nextExpiry: Date;
    sessionStartedAt: Date | null;
    absoluteExpiresAt: Date;
    isAbsoluteExpired: boolean;
  } {
    let sessionStartedAt: Date | null =
      existingToken.sessionStartedAt instanceof Date
        ? existingToken.sessionStartedAt
        : null;
    let absoluteCapMs: number;

    if (existingToken.absoluteExpiresAt instanceof Date) {
      absoluteCapMs = existingToken.absoluteExpiresAt.getTime();
    } else if (sessionStartedAt) {
      absoluteCapMs = sessionStartedAt.getTime() + ABSOLUTE_SESSION_MAX_AGE_MS;
    } else {
      // Safe bounded fallback for legacy 7-day tokens created prior to sessionStartedAt metadata:
      // anchor relative to record createdAt minus the prior 7-day window so total session age stays <= 90d.
      const anchorMs =
        existingToken.createdAt instanceof Date
          ? existingToken.createdAt.getTime()
          : nowMs;
      const legacyOffsetMs =
        ABSOLUTE_SESSION_MAX_AGE_MS > SEVEN_DAYS_MS ? SEVEN_DAYS_MS : 0;
      absoluteCapMs = anchorMs + (ABSOLUTE_SESSION_MAX_AGE_MS - legacyOffsetMs);
    }

    const isAbsoluteExpired = absoluteCapMs <= nowMs;
    const nextExpiry = new Date(
      Math.min(nowMs + REFRESH_COOKIE_MAX_AGE_MS, absoluteCapMs),
    );
    return {
      nextExpiry,
      sessionStartedAt,
      absoluteExpiresAt: new Date(absoluteCapMs),
      isAbsoluteExpired,
    };
  }

  /**
   * Refreshes an active session using a rotating refresh token cookie.
   * Coalesces concurrent in-flight refreshes for the same tokenHash to prevent false reuse detection
   * without weakening post-rotation replay revocation.
   */
  async refreshSession(
    rawRefreshToken: string,
    metadata?: SessionMetadata,
  ): Promise<LoginResult & { refreshTokenExpiresAt?: Date }> {
    if (!rawRefreshToken || typeof rawRefreshToken !== "string") {
      throw createAuthError(
        "Refresh token is missing or invalid.",
        401,
        "RefreshMissing",
      );
    }

    if (!isRefreshStoreAvailable()) {
      throw createAuthError(
        "Database service is temporarily unavailable. Please retry shortly.",
        503,
        "DatabaseUnavailable",
      );
    }

    const tokenHash = hashRefreshToken(rawRefreshToken);
    const inflight = this.inflightRefreshByTokenHash.get(tokenHash);
    if (inflight) {
      return inflight;
    }

    const work = this.executeRefreshSession(tokenHash, metadata).finally(() => {
      if (this.inflightRefreshByTokenHash.get(tokenHash) === work) {
        this.inflightRefreshByTokenHash.delete(tokenHash);
      }
    });
    this.inflightRefreshByTokenHash.set(tokenHash, work);
    return work;
  }

  private async executeRefreshSession(
    tokenHash: string,
    metadata?: SessionMetadata,
  ): Promise<LoginResult & { refreshTokenExpiresAt?: Date }> {
    let existingToken: IRefreshToken | null;
    try {
      existingToken = (await RefreshToken.findOne({
        tokenHash,
      })) as IRefreshToken | null;
    } catch (dbErr: unknown) {
      if (isDatabaseError(dbErr)) {
        const err = new Error(
          "Database service is temporarily unavailable. Please retry shortly.",
        ) as Error & {
          statusCode?: number;
          errorCode?: string;
        };
        err.statusCode = 503;
        err.errorCode = "DatabaseUnavailable";
        throw err;
      }
      throw dbErr;
    }

    if (!existingToken) {
      throw createAuthError(
        "Session is invalid or has expired. Please log in again.",
        401,
        "RefreshInvalid",
      );
    }

    if (existingToken.revokedAt) {
      // Distinguish a genuine short-window concurrent rotation conflict from
      // post-rotation replay reuse. NEVER issue new credentials from a rotated token.
      if (existingToken.revokedReason === "ROTATED") {
        const rotatedAgeMs =
          existingToken.revokedAt instanceof Date
            ? Date.now() - existingToken.revokedAt.getTime()
            : Number.MAX_SAFE_INTEGER;
        const isConcurrentRotationConflict =
          Boolean(existingToken.replacedByTokenHash) &&
          rotatedAgeMs >= 0 &&
          rotatedAgeMs <= REFRESH_ROTATION_RACE_WINDOW_MS;

        if (isConcurrentRotationConflict) {
          throw createAuthError(
            "A concurrent session refresh is already in progress. Please retry shortly.",
            409,
            "RefreshConflict",
          );
        }

        // Confirmed replay outside the narrow race window: revoke entire session family.
        try {
          await RefreshToken.updateMany(
            { familyId: existingToken.familyId, revokedAt: null },
            {
              $set: {
                revokedAt: new Date(Date.now()),
                revokedReason: "REUSE_DETECTED",
              },
            },
          );
        } catch {
          // Best-effort family revocation
        }
        throw createAuthError(
          "Session has been revoked or superseded. Please log in again.",
          401,
          "RefreshReuseDetected",
        );
      }

      throw createAuthError(
        "Session has been revoked or superseded. Please log in again.",
        401,
        "RefreshRevoked",
      );
    }

    const nowMs = Date.now();
    const now = new Date(nowMs);
    if (existingToken.expiresAt.getTime() <= nowMs) {
      throw createAuthError(
        "Session has expired. Please log in again.",
        401,
        "RefreshExpired",
      );
    }

    const { nextExpiry, sessionStartedAt, absoluteExpiresAt, isAbsoluteExpired } =
      this.resolveRefreshExpiryBounds(existingToken, nowMs);
    if (isAbsoluteExpired || nextExpiry.getTime() <= nowMs) {
      throw createAuthError(
        "Maximum session lifetime exceeded. Please log in again.",
        401,
        "RefreshAbsoluteExpired",
      );
    }

    let user: IUser | null;
    try {
      user = await findUserLeanSafe(existingToken.userId.toString());
    } catch (dbErr: unknown) {
      if (isDatabaseError(dbErr)) {
        const err = new Error(
          "Database service is temporarily unavailable. Please retry shortly.",
        ) as Error & {
          statusCode?: number;
          errorCode?: string;
        };
        err.statusCode = 503;
        err.errorCode = "DatabaseUnavailable";
        throw err;
      }
      throw dbErr;
    }

    if (!user) {
      await RefreshToken.updateMany(
        { familyId: existingToken.familyId, revokedAt: null },
        { $set: { revokedAt: now, revokedReason: "USER_DEACTIVATED" } },
      ).catch(() => undefined);

      throw createAuthError(
        "User account no longer exists.",
        401,
        "AccountDeactivated",
      );
    }

    if (!user.isActive) {
      await RefreshToken.updateMany(
        { userId: existingToken.userId, revokedAt: null },
        { $set: { revokedAt: now, revokedReason: "USER_DEACTIVATED" } },
      ).catch(() => undefined);

      throw createAuthError(
        "Account is deactivated. Contact an administrator.",
        401,
        "AccountDeactivated",
      );
    }

    // Rotate both records in one transaction; never fall back to separate writes.
    const nextRawToken = crypto.randomBytes(48).toString("base64url");
    const nextTokenHash = hashRefreshToken(nextRawToken);
    const unavailable = () =>
      Object.assign(
        new Error(
          "Database service is temporarily unavailable. Please retry shortly.",
        ),
        { statusCode: 503, errorCode: "DatabaseUnavailable" },
      );
    let rotation: {
      outcome: "rotated" | "conflict" | "reuse" | "revoked";
      skipPasswordChange?: boolean;
    };
    try {
      rotation = await withOptionalTransaction(async (session) => {
        if (!session) throw unavailable();
        const txNowMs = Date.now();
        const txNow = new Date(txNowMs);
        const rotatedOld = await RefreshToken.findOneAndUpdate(
          { _id: existingToken._id, revokedAt: null, expiresAt: { $gt: txNow } },
          {
            $set: {
              revokedAt: txNow,
              revokedReason: "ROTATED",
              replacedByTokenHash: nextTokenHash,
              lastUsedAt: txNow,
            },
          },
          { new: true, session },
        );
        if (!rotatedOld) {
          const current = await RefreshToken.findById(
            existingToken._id,
          ).session(session);
          if (current?.revokedReason === "ROTATED") {
            const rotatedAgeMs =
              current.revokedAt instanceof Date
                ? txNowMs - current.revokedAt.getTime()
                : Number.MAX_SAFE_INTEGER;
            if (
              Boolean(current.replacedByTokenHash) &&
              rotatedAgeMs >= 0 &&
              rotatedAgeMs <= REFRESH_ROTATION_RACE_WINDOW_MS
            ) {
              // Concurrent winner already rotated this token; do NOT revoke winning family.
              return { outcome: "conflict" as const };
            }
            await RefreshToken.updateMany(
              { familyId: existingToken.familyId, revokedAt: null },
              { $set: { revokedAt: txNow, revokedReason: "REUSE_DETECTED" } },
              { session },
            );
            // Return rather than throw so the reuse revocation transaction commits.
            return { outcome: "reuse" as const };
          }
          return { outcome: "revoked" as const };
        }
        const skipPasswordChange = Boolean(rotatedOld.skipPasswordChange);
        await RefreshToken.create(
          [
            {
              userId: rotatedOld.userId,
              familyId: rotatedOld.familyId,
              tokenHash: nextTokenHash,
              expiresAt: nextExpiry,
              ...(sessionStartedAt ? { sessionStartedAt } : {}),
              absoluteExpiresAt,
              skipPasswordChange,
              createdByIp: metadata?.ipAddress || null,
              userAgent: metadata?.userAgent || null,
            },
          ],
          { session },
        );
        return { outcome: "rotated" as const, skipPasswordChange };
      });
    } catch (error) {
      if (isDatabaseError(error)) throw unavailable();
      throw error;
    }
    if (rotation.outcome === "conflict") {
      throw createAuthError(
        "A concurrent session refresh is already in progress. Please retry shortly.",
        409,
        "RefreshConflict",
      );
    }
    if (rotation.outcome === "reuse") {
      throw createAuthError(
        "Refresh token reuse detected. Please log in again.",
        401,
        "RefreshReuseDetected",
      );
    }
    if (rotation.outcome !== "rotated") {
      throw createAuthError(
        "Refresh token is no longer valid. Please log in again.",
        401,
        "RefreshRevoked",
      );
    }
    const skipPasswordChange = Boolean(rotation.skipPasswordChange);

    const authUser: AuthUser = {
      id: user._id.toString(),
      name: user.name,
      email: user.email,
      phone: user.phone || null,
      role: user.role,
      mustChangePassword:
        Boolean(user.mustChangePassword) && !skipPasswordChange,
    };

    const accessToken = this.generateToken(authUser, { skipPasswordChange });

    return {
      token: accessToken,
      refreshToken: nextRawToken,
      refreshTokenExpiresAt: nextExpiry,
      expiresIn: ACCESS_TOKEN_EXPIRES_IN,
      user: authUser,
    };
  }

  /**
   * Revokes a specific refresh token family (e.g. on voluntary logout).
   */
  async revokeRefreshTokenByRaw(
    rawToken?: string,
    reason: RefreshTokenRevokeReason = "LOGOUT",
  ): Promise<void> {
    if (!rawToken || !isRefreshStoreAvailable()) {
      return;
    }

    const tokenHash = hashRefreshToken(rawToken);
    const existing = await RefreshToken.findOne({ tokenHash }).catch(
      () => null,
    );
    if (!existing) {
      return;
    }

    await RefreshToken.updateMany(
      { familyId: existing.familyId, revokedAt: null },
      { $set: { revokedAt: new Date(), revokedReason: reason } },
    ).catch(() => undefined);
  }

  /**
   * Revokes all active refresh sessions for a user (e.g. password change or deactivation).
   */
  async revokeAllUserRefreshTokens(
    userId: string,
    reason: RefreshTokenRevokeReason = "USER_DEACTIVATED",
  ): Promise<void> {
    if (!userId || !isRefreshStoreAvailable()) {
      return;
    }

    await RefreshToken.updateMany(
      { userId, revokedAt: null },
      { $set: { revokedAt: new Date(), revokedReason: reason } },
    ).catch(() => undefined);
  }

  /**
   * Updates an employee password, clears mustChangePassword, revokes all prior refresh
   * sessions, and securely issues a fresh session for the initiating device when permitted.
   */
  async changePassword(
    userId: string,
    input: { oldPassword: string; newPassword: string },
    metadata?: SessionMetadata,
  ): Promise<{
    passwordChanged: true;
    sessionReissued: boolean;
    requiresReauthentication?: boolean;
    token?: string;
    refreshToken?: string;
    refreshTokenExpiresAt?: Date;
    expiresIn?: string;
    user: AuthUser;
  }> {
    if (!input.oldPassword || typeof input.oldPassword !== "string") {
      const err = new Error("Current password is required");
      (err as any).statusCode = 400;
      throw err;
    }

    if (
      !input.newPassword ||
      typeof input.newPassword !== "string" ||
      input.newPassword.length < 8
    ) {
      const err = new Error("New password must be at least 8 characters long");
      (err as any).statusCode = 400;
      throw err;
    }

    if (input.oldPassword === input.newPassword) {
      const err = new Error(
        "New password must be different from current password",
      );
      (err as any).statusCode = 400;
      throw err;
    }

    const user = await User.findById(userId).select("+passwordHash");
    if (!user || !user.passwordHash) {
      const err = new Error("User account not found");
      (err as any).statusCode = 404;
      throw err;
    }

    if (!user.isActive) {
      const err = new Error(
        "Account is deactivated. Contact an administrator.",
      );
      (err as any).statusCode = 401;
      throw err;
    }

    const isMatch = await this.verifyPassword(
      input.oldPassword,
      user.passwordHash,
    );
    if (!isMatch) {
      const err = new Error("Current password is incorrect");
      (err as any).statusCode = 400;
      throw err;
    }

    user.passwordHash = await this.hashPassword(input.newPassword);
    user.mustChangePassword = false;
    await user.save();

    await this.revokeAllUserRefreshTokens(userId, "PASSWORD_CHANGED");

    const authUser: AuthUser = {
      id: user._id.toString(),
      name: user.name,
      email: user.email,
      phone: user.phone || null,
      role: user.role,
      mustChangePassword: false,
    };

    try {
      const issuedRefresh = await this.issueRefreshSession(authUser.id, metadata);
      if (!issuedRefresh) {
        return {
          passwordChanged: true,
          sessionReissued: false,
          requiresReauthentication: true,
          user: authUser,
        };
      }
      const token = this.generateToken(authUser);
      return {
        passwordChanged: true,
        sessionReissued: true,
        token,
        refreshToken: issuedRefresh.rawToken,
        refreshTokenExpiresAt: issuedRefresh.expiresAt,
        expiresIn: ACCESS_TOKEN_EXPIRES_IN,
        user: authUser,
      };
    } catch {
      return {
        passwordChanged: true,
        sessionReissued: false,
        requiresReauthentication: true,
        user: authUser,
      };
    }
  }

  /**
   * Defers mandatory password setup for the current session without invalidating
   * the employee's temporary password or clearing the database mustChangePassword flag.
   */
  async skipPasswordChange(
    userId: string,
    rawRefreshToken?: string,
  ): Promise<LoginResult & { refreshTokenExpiresAt?: Date }> {
    const user = await User.findById(userId).select(
      "name email phone role isActive mustChangePassword",
    );
    if (!user) {
      const err = new Error("User account not found");
      (err as any).statusCode = 404;
      throw err;
    }

    if (!user.isActive) {
      const err = new Error(
        "Account is deactivated. Contact an administrator.",
      );
      (err as any).statusCode = 401;
      throw err;
    }

    let refreshTokenExpiresAt: Date | undefined;
    if (rawRefreshToken && isRefreshStoreAvailable()) {
      const tokenHash = hashRefreshToken(rawRefreshToken);
      const activeRefresh = (await RefreshToken.findOne({
        tokenHash,
        revokedAt: null,
      }).catch(() => null)) as IRefreshToken | null;
      if (activeRefresh?.expiresAt instanceof Date) {
        refreshTokenExpiresAt = activeRefresh.expiresAt;
      }
      await RefreshToken.updateOne(
        { tokenHash, revokedAt: null },
        { $set: { skipPasswordChange: true } },
      ).catch(() => undefined);
    }

    const authUser: AuthUser = {
      id: user._id.toString(),
      name: user.name,
      email: user.email,
      phone: user.phone || null,
      role: user.role,
      mustChangePassword: false,
    };

    const token = this.generateToken(authUser, { skipPasswordChange: true });

    return {
      token,
      ...(refreshTokenExpiresAt ? { refreshTokenExpiresAt } : {}),
      expiresIn: ACCESS_TOKEN_EXPIRES_IN,
      user: authUser,
    };
  }
}

export const authService = new AuthService();
