import crypto from 'node:crypto';
import { Request, Response } from 'express';
import { z } from 'zod';
import {
  AuthService,
  authService,
  AUTH_COOKIE_NAME,
  REFRESH_COOKIE_NAME,
  getAuthCookieOptions,
  getRefreshCookieOptions,
  getClearCookieOptions,
  getClearRefreshCookieOptions,
  logAuthDiagnostic,
  normalizeRetryAttemptId,
} from '../services/auth.service.js';
import { isAllowedOrigin, extractRefererOrigin, parseCookies } from '../middlewares/auth.middleware.js';
import { isDatabaseError, sanitizeErrorMessage } from '../config/db.js';
import { fcmDispatchService } from '../services/fcm-dispatch.service.js';
import { SessionMetadata } from '../types/auth.types.js';

export const loginSchema = z.object({
  email: z
    .string({ required_error: 'Email is required' })
    .trim()
    .min(1, { message: 'Email cannot be empty' })
    .email({ message: 'Invalid email address format' }),
  password: z
    .string({ required_error: 'Password is required' })
    .min(1, { message: 'Password cannot be empty' })
});

export const googleLoginSchema = z.object({
  idToken: z
    .string({ required_error: 'Google ID token is required' })
    .trim()
    .min(1, { message: 'Google ID token cannot be empty' })
});

export const changePasswordSchema = z.object({
  oldPassword: z
    .string({ required_error: 'Current password is required' })
    .min(1, { message: 'Current password cannot be empty' }),
  newPassword: z
    .string({ required_error: 'New password is required' })
    .min(8, { message: 'New password must be at least 8 characters long' })
});

export class AuthController {
  constructor(private service: AuthService = authService) {}

  private getCorrelationId(req: Request): string {
    const incoming = req.headers['x-request-id'];
    if (typeof incoming === 'string') {
      const trimmed = incoming.trim();
      if (/^[A-Za-z0-9._:-]{6,80}$/.test(trimmed)) {
        return trimmed;
      }
    }
    return crypto.randomUUID();
  }

  private getSessionMetadata(req: Request): SessionMetadata {
    const userAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 300) : null;
    return {
      ipAddress: req.ip || null,
      userAgent
    };
  }

  private setSessionCookies(
    req: Request,
    res: Response,
    token: string,
    refreshToken?: string,
    refreshExpiresAt?: Date
  ): void {
    const remainingMs = refreshExpiresAt ? Math.max(0, refreshExpiresAt.getTime() - Date.now()) : undefined;
    res.cookie(AUTH_COOKIE_NAME, token, getAuthCookieOptions(req, remainingMs));
    if (refreshToken) {
      res.cookie(REFRESH_COOKIE_NAME, refreshToken, getRefreshCookieOptions(req, remainingMs));
    }
  }

  private clearSessionCookies(req: Request, res: Response): void {
    res.clearCookie(AUTH_COOKIE_NAME, getClearCookieOptions(req));
    res.clearCookie(REFRESH_COOKIE_NAME, getClearRefreshCookieOptions(req));
  }

  /**
   * HTTP POST handler for employee login.
   * Authenticates credentials and returns a short-lived access token with rotating refresh cookie.
   */
  login = async (req: Request, res: Response): Promise<Response> => {
    try {
      const parseResult = loginSchema.safeParse(req.body);
      if (!parseResult.success) {
        const messages = parseResult.error.issues.map((i) => i.message);
        return res.status(400).json({
          success: false,
          error: 'Validation Error',
          message: messages.join('. ')
        });
      }

      const result = await this.service.login(parseResult.data, this.getSessionMetadata(req));

      this.setSessionCookies(req, res, result.token, result.refreshToken, result.refreshTokenExpiresAt);

      return res.status(200).json({
        success: true,
        message: 'Login successful.',
        data: {
          token: result.token,
          ...(result.expiresIn ? { expiresIn: result.expiresIn } : {}),
          user: result.user
        }
      });
    } catch (err: unknown) {
      const message = (err as Error)?.message || '';

      // Generic authentication failure or account deactivation (HTTP 401)
      if (
        message.includes('Invalid email or password') ||
        message.includes('Account is deactivated')
      ) {
        return res.status(401).json({
          success: false,
          error: 'Unauthorized',
          message
        });
      }

      if (isDatabaseError(err)) {
        return res.status(503).json({
          success: false,
          error: 'DatabaseUnavailable',
          message: 'Database service is temporarily unavailable. Please retry shortly.'
        });
      }

      // Safe 500 for unexpected errors
      console.error('[AuthController] Unexpected login error:', sanitizeErrorMessage(err));
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'An unexpected error occurred during authentication.'
      });
    }
  };

  /**
   * HTTP POST handler for Google Sign-In authentication.
   * Authenticates verified Google ID token against active CRM user records.
   */
  googleLogin = async (req: Request, res: Response): Promise<Response> => {
    try {
      const parseResult = googleLoginSchema.safeParse(req.body);
      if (!parseResult.success) {
        const messages = parseResult.error.issues.map((i) => i.message);
        return res.status(400).json({
          success: false,
          error: 'Validation Error',
          message: messages.join('. ')
        });
      }

      const result = await this.service.loginWithGoogle(parseResult.data, this.getSessionMetadata(req));

      this.setSessionCookies(req, res, result.token, result.refreshToken, result.refreshTokenExpiresAt);

      return res.status(200).json({
        success: true,
        message: 'Google authentication successful.',
        data: {
          token: result.token,
          ...(result.expiresIn ? { expiresIn: result.expiresIn } : {}),
          user: result.user
        }
      });
    } catch (err: unknown) {
      const statusCode = (err as { statusCode?: number })?.statusCode || 500;
      const message =
        (err as Error)?.message || 'An unexpected error occurred during Google authentication.';

      if (statusCode === 503) {
        return res.status(503).json({
          success: false,
          error: 'Service Unavailable',
          message
        });
      }

      if (statusCode === 400) {
        return res.status(400).json({
          success: false,
          error: 'Validation Error',
          message
        });
      }

      if (statusCode === 401 || statusCode === 403) {
        return res.status(statusCode).json({
          success: false,
          error: statusCode === 403 ? 'Forbidden' : 'Unauthorized',
          message
        });
      }

      if (isDatabaseError(err)) {
        return res.status(503).json({
          success: false,
          error: 'DatabaseUnavailable',
          message: 'Database service is temporarily unavailable. Please retry shortly.'
        });
      }

      console.error('[AuthController] Unexpected Google login error:', sanitizeErrorMessage(err));
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'An unexpected error occurred during Google authentication.'
      });
    }
  };

  /**
   * HTTP POST handler for changing password (e.g. on first login or session).
   * Requires authenticated user.
   */
  changePassword = async (req: Request, res: Response): Promise<Response> => {
    try {
      if (!req.user?.id) {
        return res.status(401).json({
          success: false,
          error: 'Unauthorized',
          message: 'Authentication required.'
        });
      }

      const parseResult = changePasswordSchema.safeParse(req.body);
      if (!parseResult.success) {
        const messages = parseResult.error.issues.map((i) => i.message);
        return res.status(400).json({
          success: false,
          error: 'Validation Error',
          message: messages.join('. ')
        });
      }

      const result = await this.service.changePassword(
        req.user.id,
        parseResult.data,
        this.getSessionMetadata(req),
      );

      if (result.sessionReissued && result.token) {
        this.setSessionCookies(
          req,
          res,
          result.token,
          result.refreshToken,
          result.refreshTokenExpiresAt,
        );
        return res.status(200).json({
          success: true,
          message: 'Password changed successfully.',
          data: {
            token: result.token,
            ...(result.expiresIn ? { expiresIn: result.expiresIn } : {}),
            user: result.user,
            sessionReissued: true,
          },
        });
      }

      this.clearSessionCookies(req, res);
      logAuthDiagnostic('password_change_reauth_required', {
        requestId: this.getCorrelationId(req),
        status: 200,
        errorCode: 'SessionReissueFailed',
        trigger: 'password_change',
      });
      return res.status(200).json({
        success: true,
        message: 'Password updated successfully. Please sign in again with your new password.',
        data: {
          user: result.user,
          sessionReissued: false,
          requiresReauthentication: true,
        },
      });
    } catch (err: unknown) {
      const statusCode = (err as any)?.statusCode || 500;
      const message = (err as Error)?.message || 'An unexpected error occurred while changing password.';

      if (statusCode === 400 || statusCode === 401 || statusCode === 404) {
        return res.status(statusCode).json({
          success: false,
          error: statusCode === 400 ? 'Validation Error' : statusCode === 401 ? 'Unauthorized' : 'Not Found',
          message
        });
      }

      console.error('[AuthController] Unexpected changePassword error:', sanitizeErrorMessage(err));
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'An unexpected error occurred while changing password.'
      });
    }
  };

  /**
   * HTTP POST handler for deferring mandatory password setup for the current session (/auth/skip-password-change).
   */
  skipPasswordChange = async (req: Request, res: Response): Promise<Response> => {
    try {
      if (!req.user?.id) {
        return res.status(401).json({
          success: false,
          error: 'Unauthorized',
          message: 'Authentication required.'
        });
      }

      const cookies = req.cookies || parseCookies(req.headers.cookie);
      const result = await this.service.skipPasswordChange(req.user.id, cookies[REFRESH_COOKIE_NAME]);

      const remainingMs = result.refreshTokenExpiresAt
        ? Math.max(0, result.refreshTokenExpiresAt.getTime() - Date.now())
        : undefined;
      res.cookie(AUTH_COOKIE_NAME, result.token, getAuthCookieOptions(req, remainingMs));

      return res.status(200).json({
        success: true,
        message: 'Password setup skipped for now.',
        data: {
          token: result.token,
          ...(result.expiresIn ? { expiresIn: result.expiresIn } : {}),
          user: result.user
        }
      });
    } catch (err: unknown) {
      const statusCode = (err as any)?.statusCode || 500;
      const message = (err as Error)?.message || 'An unexpected error occurred while skipping password setup.';

      if (statusCode === 401 || statusCode === 404) {
        return res.status(statusCode).json({
          success: false,
          error: statusCode === 401 ? 'Unauthorized' : 'Not Found',
          message
        });
      }

      console.error('[AuthController] Unexpected skipPasswordChange error:', sanitizeErrorMessage(err));
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'An unexpected error occurred while skipping password setup.'
      });
    }
  };

  /**
   * HTTP GET handler for retrieving and restoring current authenticated user session (/auth/me).
   * Requires valid Bearer token or persistent HttpOnly session cookie.
   */
  getCurrentUser = async (req: Request, res: Response): Promise<Response> => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized',
        message: 'Authentication required.'
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Session verified.',
      data: {
        user: req.user
      }
    });
  };

  /**
   * HTTP POST handler for single-round-trip persistent session restoration (/auth/session).
   * Verifies an active access token if valid, or silently rotates the refresh cookie without
   * emitting an avoidable /auth/me 401 on reloads after 15m inactivity.
   */
  bootstrapSession = async (req: Request, res: Response): Promise<Response> => {
    const requestId = this.getCorrelationId(req);
    try {
      const origin = req.headers.origin || extractRefererOrigin(req.headers.referer);
      if (origin && !isAllowedOrigin(origin)) {
        logAuthDiagnostic('session_csrf_forbidden', {
          requestId,
          status: 403,
          errorCode: 'CsrfForbidden',
          trigger: 'invalid_origin',
        });
        return res.status(403).json({
          success: false,
          error: 'Forbidden',
          message: 'CSRF validation failed: Unauthorized request origin.',
        });
      }

      const cookies = req.cookies || parseCookies(req.headers.cookie);
      const candidates: string[] = [];
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith('Bearer ')) {
        const bearer = authHeader.slice(7).trim();
        if (bearer) candidates.push(bearer);
      }
      const cookieAccess = cookies[AUTH_COOKIE_NAME];
      if (cookieAccess && !candidates.includes(cookieAccess)) {
        candidates.push(cookieAccess);
      }

      const rawRefreshToken = cookies[REFRESH_COOKIE_NAME];
      const retryAttemptId = normalizeRetryAttemptId(req.body?.retryAttemptId);

      const result = await this.service.bootstrapSession(
        candidates,
        rawRefreshToken,
        this.getSessionMetadata(req),
        { retryAttemptId, requestId },
      );

      if (result.renewed) {
        this.setSessionCookies(
          req,
          res,
          result.token,
          result.refreshToken,
          result.refreshTokenExpiresAt,
        );
      }

      return res.status(200).json({
        success: true,
        message: result.renewed ? 'Session renewed.' : 'Session verified.',
        data: {
          token: result.token,
          ...(result.expiresIn ? { expiresIn: result.expiresIn } : {}),
          user: result.user,
          renewed: result.renewed,
        },
      });
    } catch (err: unknown) {
      const typedErr = err as Error & { statusCode?: number; errorCode?: string; rotatedAgeMs?: number };
      if (typedErr.statusCode === 409) {
        logAuthDiagnostic('session_refresh_conflict', {
          requestId,
          status: 409,
          errorCode: typedErr.errorCode || 'RefreshConflict',
          trigger: 'concurrent_rotation',
          rotatedAgeMs: typedErr.rotatedAgeMs,
        });
        return res.status(409).json({
          success: false,
          error: typedErr.errorCode || 'RefreshConflict',
          message:
            typedErr.message ||
            'A concurrent session refresh is already in progress. Please retry shortly.',
        });
      }

      if (typedErr.statusCode === 401) {
        const errorCode = typedErr.errorCode || 'Unauthorized';
        logAuthDiagnostic(errorCode === 'RefreshMissing' ? 'RefreshMissing' : 'session_unauthorized', {
          requestId,
          status: 401,
          errorCode,
          trigger: 'bootstrap_rejected',
          rotatedAgeMs: typedErr.rotatedAgeMs,
        });
        this.clearSessionCookies(req, res);
        return res.status(401).json({
          success: false,
          error: errorCode,
          message: typedErr.message || 'Session has expired or been revoked.',
        });
      }

      if (typedErr.statusCode === 503 || isDatabaseError(err)) {
        logAuthDiagnostic('DatabaseUnavailable', {
          requestId,
          status: 503,
          errorCode: 'DatabaseUnavailable',
          trigger: 'database_unavailable',
        });
        return res.status(503).json({
          success: false,
          error: 'DatabaseUnavailable',
          message:
            typedErr.message ||
            'Database service is temporarily unavailable. Please retry shortly.',
        });
      }

      logAuthDiagnostic('session_unexpected_error', {
        requestId,
        status: 500,
        errorCode: 'InternalServerError',
        trigger: 'unexpected_error',
      });
      console.error('[AuthController] Unexpected bootstrapSession error:', sanitizeErrorMessage(err));
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'An unexpected error occurred while restoring session.',
      });
    }
  };

  /**
   * HTTP POST handler for rotating refresh tokens and issuing a fresh access token (/auth/refresh).
   */
  refresh = async (req: Request, res: Response): Promise<Response> => {
    const requestId = this.getCorrelationId(req);
    try {
      const origin = req.headers.origin || extractRefererOrigin(req.headers.referer);
      if (origin && !isAllowedOrigin(origin)) {
        logAuthDiagnostic('refresh_csrf_forbidden', {
          requestId,
          status: 403,
          errorCode: 'CsrfForbidden',
          trigger: 'invalid_origin',
        });
        return res.status(403).json({
          success: false,
          error: 'Forbidden',
          message: 'CSRF validation failed: Unauthorized request origin.'
        });
      }

      const cookies = req.cookies || parseCookies(req.headers.cookie);
      const rawRefreshToken = cookies[REFRESH_COOKIE_NAME];

      if (!rawRefreshToken) {
        logAuthDiagnostic('refresh_failed', {
          requestId,
          status: 401,
          errorCode: 'RefreshMissing',
          trigger: 'missing_refresh_cookie',
        });
        return res.status(401).json({
          success: false,
          error: 'RefreshMissing',
          message: 'Refresh session not found.'
        });
      }

      const retryAttemptId = normalizeRetryAttemptId(req.body?.retryAttemptId);
      const result = await this.service.refreshSession(
        rawRefreshToken,
        this.getSessionMetadata(req),
        { retryAttemptId, requestId },
      );
      this.setSessionCookies(req, res, result.token, result.refreshToken, result.refreshTokenExpiresAt);

      return res.status(200).json({
        success: true,
        message: 'Session refreshed.',
        data: {
          token: result.token,
          ...(result.expiresIn ? { expiresIn: result.expiresIn } : {}),
          user: result.user
        }
      });
    } catch (err: unknown) {
      const typedErr = err as Error & { statusCode?: number; errorCode?: string; rotatedAgeMs?: number };
      if (typedErr.statusCode === 409) {
        logAuthDiagnostic('refresh_conflict', {
          requestId,
          status: 409,
          errorCode: typedErr.errorCode || 'RefreshConflict',
          trigger: 'concurrent_rotation',
          rotatedAgeMs: typedErr.rotatedAgeMs,
        });
        // Recoverable concurrent rotation conflict: DO NOT clear cookies belonging
        // to the winning concurrent refresh request.
        return res.status(409).json({
          success: false,
          error: typedErr.errorCode || 'RefreshConflict',
          message: typedErr.message || 'A concurrent session refresh is already in progress. Please retry shortly.'
        });
      }

      if (typedErr.statusCode === 401) {
        const errorCode = typedErr.errorCode || 'Unauthorized';
        const diagnosticEvent =
          errorCode === 'RefreshReuseDetected'
            ? 'REUSE_DETECTED'
            : errorCode === 'RefreshRevoked'
              ? 'SessionRevoked'
              : errorCode === 'RefreshExpired'
                ? 'RefreshExpired'
                : errorCode === 'RefreshAbsoluteExpired'
                  ? 'RefreshAbsoluteExpired'
                  : errorCode === 'AccountDeactivated'
                    ? 'AccountDeactivated'
                    : errorCode === 'RefreshMissing'
                      ? 'RefreshMissing'
                      : 'refresh_unauthorized';
        logAuthDiagnostic(diagnosticEvent, {
          requestId,
          status: 401,
          errorCode,
          trigger: 'refresh_rejected',
          rotatedAgeMs: typedErr.rotatedAgeMs,
        });
        this.clearSessionCookies(req, res);
        return res.status(401).json({
          success: false,
          error: errorCode,
          message: typedErr.message || 'Session has expired or been revoked.'
        });
      }

      if (typedErr.statusCode === 503 || isDatabaseError(err)) {
        logAuthDiagnostic('DatabaseUnavailable', {
          requestId,
          status: 503,
          errorCode: 'DatabaseUnavailable',
          trigger: 'database_unavailable',
        });
        return res.status(503).json({
          success: false,
          error: 'DatabaseUnavailable',
          message: typedErr.message || 'Database service is temporarily unavailable. Please retry shortly.'
        });
      }

      logAuthDiagnostic('refresh_unexpected_error', {
        requestId,
        status: 500,
        errorCode: 'InternalServerError',
        trigger: 'unexpected_error',
      });
      console.error('[AuthController] Unexpected refresh error:', sanitizeErrorMessage(err));
      return res.status(500).json({
        success: false,
        error: 'Internal Server Error',
        message: 'An unexpected error occurred while refreshing session.'
      });
    }
  };

  /**
   * HTTP POST handler for voluntary user logout (/auth/logout).
   * Revokes the current refresh token family and clears persistent HttpOnly cookies.
   */
  logout = async (req: Request, res: Response): Promise<Response> => {
    const cookies = req.cookies || parseCookies(req.headers.cookie);
    const deviceToken =
      typeof req.body?.deviceToken === 'string'
        ? req.body.deviceToken.trim()
        : typeof req.body?.token === 'string'
        ? req.body.token.trim()
        : typeof req.headers['x-device-token'] === 'string'
        ? req.headers['x-device-token'].trim()
        : undefined;
    const deviceId =
      typeof req.body?.deviceId === 'string'
        ? req.body.deviceId.trim()
        : typeof req.headers['x-device-id'] === 'string'
        ? req.headers['x-device-id'].trim()
        : undefined;

    if (deviceToken || deviceId) {
      let verifiedUserId: string | undefined = req.user?.id;
      if (!verifiedUserId) {
        const authHeader = req.headers.authorization;
        const bearerToken =
          authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : undefined;
        const candidateToken = bearerToken || cookies[AUTH_COOKIE_NAME];
        if (candidateToken) {
          try {
            verifiedUserId = this.service.verifyToken(candidateToken).sub;
          } catch {
            verifiedUserId = undefined;
          }
        }
      }

      if (verifiedUserId) {
        await fcmDispatchService
          .unregisterDeviceToken(verifiedUserId, { token: deviceToken, deviceId })
          .catch(() => undefined);
      }
    }

    await this.service.revokeRefreshTokenByRaw(cookies[REFRESH_COOKIE_NAME], 'LOGOUT').catch(() => undefined);
    this.clearSessionCookies(req, res);
    logAuthDiagnostic('manual_logout', {
      requestId: this.getCorrelationId(req),
      status: 200,
      errorCode: 'ManualLogout',
      trigger: 'explicit_logout',
    });
    return res.status(200).json({
      success: true,
      message: 'Logged out successfully.'
    });
  };
}

export const authController = new AuthController();
