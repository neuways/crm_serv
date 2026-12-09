import fs from 'node:fs';
import path from 'node:path';
import { App, cert, getApps, initializeApp, ServiceAccount } from 'firebase-admin/app';
import {
  BatchResponse,
  getMessaging,
  Message,
  MulticastMessage
} from 'firebase-admin/messaging';
import { env } from './env.js';
import { sanitizeErrorMessage } from './db.js';

export interface MessagingAdapter {
  send(message: Message): Promise<string>;
  sendEachForMulticast(message: MulticastMessage): Promise<BatchResponse>;
}

let firebaseApp: App | null = null;
let initAttempted = false;
let warnedMissingConfig = false;
let testMessagingOverride: MessagingAdapter | null = null;
let forceUnconfiguredForTests = false;

interface RawServiceAccountShape {
  project_id?: string;
  projectId?: string;
  client_email?: string;
  clientEmail?: string;
  private_key?: string;
  privateKey?: string;
}

const normalizePrivateKey = (key: string): string => {
  return key.replace(/\\n/g, '\n').trim();
};

const toServiceAccount = (raw: RawServiceAccountShape): ServiceAccount | null => {
  const projectId = (raw.projectId || raw.project_id || '').trim();
  const clientEmail = (raw.clientEmail || raw.client_email || '').trim();
  const rawPrivateKey = raw.privateKey || raw.private_key || '';
  const privateKey = rawPrivateKey ? normalizePrivateKey(rawPrivateKey) : '';

  if (!projectId || !clientEmail || !privateKey) {
    return null;
  }

  return {
    projectId,
    clientEmail,
    privateKey
  };
};

const resolveServiceAccountCandidates = (configuredPath: string): string[] => {
  const trimmed = configuredPath.trim();
  if (!trimmed) return [];
  if (path.isAbsolute(trimmed)) {
    return [trimmed];
  }

  const baseDir = typeof __dirname !== 'undefined' ? __dirname : process.cwd();
  const serverRootDir = path.resolve(baseDir, '../..');
  const workspaceRootDir = path.resolve(serverRootDir, '..');

  return Array.from(
    new Set([
      path.resolve(process.cwd(), trimmed),
      path.resolve(serverRootDir, trimmed),
      path.resolve(workspaceRootDir, trimmed)
    ])
  );
};

const loadServiceAccountFromEnv = (): ServiceAccount | null => {
  if (env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    try {
      const trimmed = env.FIREBASE_SERVICE_ACCOUNT_JSON.trim();
      const decoded = trimmed.startsWith('{')
        ? trimmed
        : Buffer.from(trimmed, 'base64').toString('utf-8');
      const parsed = JSON.parse(decoded) as RawServiceAccountShape;
      const account = toServiceAccount(parsed);
      if (account) return account;
    } catch (err: unknown) {
      console.error(
        '[FirebaseAdmin] Invalid FIREBASE_SERVICE_ACCOUNT_JSON format:',
        sanitizeErrorMessage(err)
      );
      return null;
    }
  }

  if (env.FIREBASE_SERVICE_ACCOUNT_PATH) {
    try {
      const candidates = resolveServiceAccountCandidates(env.FIREBASE_SERVICE_ACCOUNT_PATH);
      const resolvedPath = candidates.find(
        (candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile()
      );
      if (!resolvedPath) {
        if (env.NODE_ENV !== 'test') {
          console.warn('[FirebaseAdmin] Configured FIREBASE_SERVICE_ACCOUNT_PATH file was not found.');
        }
        return null;
      }

      const parsed = JSON.parse(
        fs.readFileSync(resolvedPath, 'utf-8')
      ) as RawServiceAccountShape;
      const account = toServiceAccount(parsed);
      if (!account) {
        console.error(
          '[FirebaseAdmin] Service account JSON at FIREBASE_SERVICE_ACCOUNT_PATH is missing required fields.'
        );
        return null;
      }
      return account;
    } catch (err: unknown) {
      console.error(
        '[FirebaseAdmin] Failed loading FIREBASE_SERVICE_ACCOUNT_PATH:',
        sanitizeErrorMessage(err)
      );
      return null;
    }
  }

  if (env.FIREBASE_PROJECT_ID && env.FIREBASE_CLIENT_EMAIL && env.FIREBASE_PRIVATE_KEY) {
    return toServiceAccount({
      projectId: env.FIREBASE_PROJECT_ID,
      clientEmail: env.FIREBASE_CLIENT_EMAIL,
      privateKey: env.FIREBASE_PRIVATE_KEY
    });
  }

  return null;
};

/**
 * Initializes the singleton Firebase Admin app once when valid credentials are present.
 * Degrades cleanly without throwing when credentials are not yet configured.
 */
export const ensureFirebaseAdminInitialized = (): App | null => {
  if (firebaseApp) {
    return firebaseApp;
  }

  const existingApps = getApps();
  if (existingApps.length > 0) {
    firebaseApp = existingApps[0];
    return firebaseApp;
  }

  if (initAttempted) {
    return null;
  }
  initAttempted = true;

  const serviceAccount = loadServiceAccountFromEnv();
  if (!serviceAccount) {
    if (!warnedMissingConfig && env.NODE_ENV !== 'test') {
      warnedMissingConfig = true;
      console.warn(
        '[FirebaseAdmin] Push credentials not configured (FIREBASE_PROJECT_ID / FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY or FIREBASE_SERVICE_ACCOUNT_JSON). Running with in-app notifications only until configured.'
      );
    }
    return null;
  }

  try {
    firebaseApp = initializeApp({
      credential: cert(serviceAccount),
      projectId: serviceAccount.projectId
    });
    console.log('[FirebaseAdmin] Initialized singleton Firebase Admin SDK cleanly.');
    return firebaseApp;
  } catch (err: unknown) {
    console.error(
      '[FirebaseAdmin] Failed to initialize Firebase Admin SDK:',
      sanitizeErrorMessage(err)
    );
    return null;
  }
};

export const isFirebasePushConfigured = (): boolean => {
  if (forceUnconfiguredForTests) {
    return false;
  }
  if (testMessagingOverride) {
    return true;
  }
  return Boolean(ensureFirebaseAdminInitialized());
};

export const getFirebaseMessagingAdapter = (): MessagingAdapter | null => {
  if (forceUnconfiguredForTests) {
    return null;
  }
  if (testMessagingOverride) {
    return testMessagingOverride;
  }
  const app = ensureFirebaseAdminInitialized();
  if (!app) {
    return null;
  }
  const messaging = getMessaging(app);
  return {
    send: (msg: Message) => messaging.send(msg),
    sendEachForMulticast: (msg: MulticastMessage) => messaging.sendEachForMulticast(msg)
  };
};

/**
 * Allows isolated automated tests to simulate unconfigured credentials cleanly.
 */
export const setFirebaseUnconfiguredForTests = (disabled: boolean): void => {
  forceUnconfiguredForTests = disabled;
};

/**
 * Allows isolated automated tests to inject or reset a mock FCM messaging adapter
 * without mutating production configuration or credentials.
 */
export const setFirebaseMessagingAdapterForTests = (adapter: MessagingAdapter | null): void => {
  testMessagingOverride = adapter;
};
