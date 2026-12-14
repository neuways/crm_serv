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

export type FirebaseCredentialSource =
  | 'SERVICE_ACCOUNT_JSON'
  | 'SERVICE_ACCOUNT_PATH'
  | 'ENV_KEYPAIR'
  | 'TEST_OVERRIDE'
  | 'NONE';

export interface FirebaseHealthStatus {
  configured: boolean;
  initialized: boolean;
  messagingReady: boolean;
  credentialSource: FirebaseCredentialSource;
  projectId: string | null;
  webProjectId: string | null;
  projectMismatch: boolean;
  configError: string | null;
}

let firebaseApp: App | null = null;
let initAttempted = false;
let warnedMissingConfig = false;
let testMessagingOverride: MessagingAdapter | null = null;
let forceUnconfiguredForTests = false;
let activeCredentialSource: FirebaseCredentialSource = 'NONE';
let configuredProjectId: string | null = null;
let lastInitError: string | null = null;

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
      if (account) {
        activeCredentialSource = 'SERVICE_ACCOUNT_JSON';
        return account;
      }
      lastInitError = 'FIREBASE_SERVICE_ACCOUNT_JSON is missing project_id, client_email, or private_key.';
    } catch (err: unknown) {
      lastInitError = `Invalid FIREBASE_SERVICE_ACCOUNT_JSON format: ${sanitizeErrorMessage(err)}`;
      console.error('[FirebaseAdmin]', lastInitError);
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
        lastInitError = 'Configured FIREBASE_SERVICE_ACCOUNT_PATH file was not found.';
        if (env.NODE_ENV !== 'test') {
          console.warn(`[FirebaseAdmin] ${lastInitError}`);
        }
        return null;
      }

      const parsed = JSON.parse(
        fs.readFileSync(resolvedPath, 'utf-8')
      ) as RawServiceAccountShape;
      const account = toServiceAccount(parsed);
      if (!account) {
        lastInitError = 'Service account JSON at FIREBASE_SERVICE_ACCOUNT_PATH is missing required fields.';
        console.error(`[FirebaseAdmin] ${lastInitError}`);
        return null;
      }
      activeCredentialSource = 'SERVICE_ACCOUNT_PATH';
      return account;
    } catch (err: unknown) {
      lastInitError = `Failed loading FIREBASE_SERVICE_ACCOUNT_PATH: ${sanitizeErrorMessage(err)}`;
      console.error('[FirebaseAdmin]', lastInitError);
      return null;
    }
  }

  if (env.FIREBASE_PROJECT_ID && env.FIREBASE_CLIENT_EMAIL && env.FIREBASE_PRIVATE_KEY) {
    const account = toServiceAccount({
      projectId: env.FIREBASE_PROJECT_ID,
      clientEmail: env.FIREBASE_CLIENT_EMAIL,
      privateKey: env.FIREBASE_PRIVATE_KEY
    });
    if (account) {
      activeCredentialSource = 'ENV_KEYPAIR';
      return account;
    }
    lastInitError = 'FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, or FIREBASE_PRIVATE_KEY is empty after normalization.';
    return null;
  }

  if (env.FIREBASE_PROJECT_ID || env.FIREBASE_CLIENT_EMAIL || env.FIREBASE_PRIVATE_KEY) {
    lastInitError =
      'Incomplete Firebase keypair configuration: FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY must all be provided together.';
  } else {
    lastInitError = 'Firebase Admin push credentials are not configured.';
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
    configuredProjectId = serviceAccount.projectId || null;
    lastInitError = null;
    if (
      env.FIREBASE_WEB_PROJECT_ID &&
      configuredProjectId &&
      env.FIREBASE_WEB_PROJECT_ID !== configuredProjectId
    ) {
      lastInitError = `Firebase project mismatch: backend uses "${configuredProjectId}" while FIREBASE_WEB_PROJECT_ID is "${env.FIREBASE_WEB_PROJECT_ID}".`;
      console.error(`[FirebaseAdmin] ${lastInitError}`);
    } else if (env.NODE_ENV !== 'test') {
      console.log(`[FirebaseAdmin] Initialized singleton Firebase Admin SDK cleanly for project "${configuredProjectId}".`);
    }
    return firebaseApp;
  } catch (err: unknown) {
    lastInitError = `Failed to initialize Firebase Admin SDK: ${sanitizeErrorMessage(err)}`;
    console.error('[FirebaseAdmin]', lastInitError);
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
export const getFirebaseHealthStatus = (): FirebaseHealthStatus => {
  if (forceUnconfiguredForTests) {
    return {
      configured: false,
      initialized: false,
      messagingReady: false,
      credentialSource: 'NONE',
      projectId: null,
      webProjectId: env.FIREBASE_WEB_PROJECT_ID || null,
      projectMismatch: false,
      configError: 'Firebase disabled for isolated test mode.'
    };
  }

  if (testMessagingOverride) {
    return {
      configured: true,
      initialized: true,
      messagingReady: true,
      credentialSource: 'TEST_OVERRIDE',
      projectId: configuredProjectId || env.FIREBASE_PROJECT_ID || 'test-project',
      webProjectId: env.FIREBASE_WEB_PROJECT_ID || null,
      projectMismatch: false,
      configError: null
    };
  }

  const app = ensureFirebaseAdminInitialized();
  const webProjectId = env.FIREBASE_WEB_PROJECT_ID || null;
  const projectId = configuredProjectId || env.FIREBASE_PROJECT_ID || null;
  const projectMismatch = Boolean(webProjectId && projectId && webProjectId !== projectId);

  return {
    configured: Boolean(app),
    initialized: Boolean(app),
    messagingReady: Boolean(app) && !projectMismatch,
    credentialSource: activeCredentialSource,
    projectId,
    webProjectId,
    projectMismatch,
    configError: lastInitError
  };
};

export const setFirebaseMessagingAdapterForTests = (adapter: MessagingAdapter | null): void => {
  testMessagingOverride = adapter;
};
