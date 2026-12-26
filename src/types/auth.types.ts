import { UserRole } from '../models/user.model.js';

export interface LoginInput {
  email: string;
  password: string;
}

export interface GoogleLoginInput {
  idToken: string;
}

export interface GoogleTokenPayload {
  sub: string;
  email: string;
  email_verified: boolean;
  name?: string;
}

export interface IGoogleTokenVerifier {
  verifyIdToken(idToken: string, audience: string): Promise<GoogleTokenPayload>;
}

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  phone?: string | null;
  role: UserRole;
  mustChangePassword?: boolean;
}

export interface SessionMetadata {
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface LoginResult {
  token: string;
  refreshToken?: string;
  refreshTokenExpiresAt?: Date;
  expiresIn?: string;
  user: AuthUser;
}

export interface JWTPayload {
  sub: string;
  email: string;
  role: UserRole;
  skipPasswordChange?: boolean;
  tokenType?: 'access';
  iss?: string;
  aud?: string;
  jti?: string;
  iat?: number;
  exp?: number;
}
