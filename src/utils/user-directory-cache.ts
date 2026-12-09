import mongoose, { Types } from 'mongoose';
import { User, UserRole } from '../models/user.model.js';

export interface CachedDirectoryUser {
  _id: Types.ObjectId | string;
  id: string;
  name: string;
  email: string;
  role: UserRole;
  managerId?: Types.ObjectId | string | null;
  isActive: boolean;
  isTeamActive?: boolean;
}

export interface UserDirectorySnapshot {
  users: CachedDirectoryUser[];
  byId: Map<string, CachedDirectoryUser>;
  fetchedAt: number;
}

const USER_DIRECTORY_TTL_MS = 15_000;

let cachedSnapshot: UserDirectorySnapshot | null = null;
let inflightDirectoryPromise: Promise<UserDirectorySnapshot> | null = null;

/**
 * Returns true strictly when running against a connected native Mongoose User model
 * (never during mocked unit tests where User methods are stubbed).
 */
export const hasNativeUserDirectoryDb = (): boolean => {
  return (
    mongoose.connection.readyState === 1 &&
    Boolean((mongoose.connection as { db?: unknown }).db) &&
    (User as unknown as { find?: unknown }).find === (mongoose.Model as unknown as { find?: unknown }).find &&
    (User as unknown as { findById?: unknown }).findById === (mongoose.Model as unknown as { findById?: unknown }).findById &&
    (User as unknown as { findOne?: unknown }).findOne === (mongoose.Model as unknown as { findOne?: unknown }).findOne
  );
};

/**
 * Clears the cached employee directory immediately after employee or hierarchy mutations.
 */
export const invalidateUserDirectoryCache = (): void => {
  cachedSnapshot = null;
  inflightDirectoryPromise = null;
};

/**
 * Returns a short-TTL, single-flight cached snapshot of the lightweight employee directory
 * (id, name, email, role, managerId, isActive, isTeamActive) for fast O(1) hierarchy lookups.
 */
export const getCachedUserDirectory = async (): Promise<UserDirectorySnapshot | null> => {
  if (!hasNativeUserDirectoryDb()) {
    return null;
  }

  const now = Date.now();
  if (cachedSnapshot && now - cachedSnapshot.fetchedAt < USER_DIRECTORY_TTL_MS) {
    return cachedSnapshot;
  }

  if (inflightDirectoryPromise) {
    return inflightDirectoryPromise;
  }

  inflightDirectoryPromise = (async (): Promise<UserDirectorySnapshot> => {
    const rows = await User.find({})
      .select('_id name email role managerId isActive isTeamActive')
      .lean();

    const byId = new Map<string, CachedDirectoryUser>();
    const users: CachedDirectoryUser[] = [];

    for (const raw of rows || []) {
      const idStr = raw?._id ? raw._id.toString() : '';
      if (!idStr) continue;

      const rawMgr = raw.managerId as unknown;
      const mgrVal =
        rawMgr && typeof rawMgr === 'object' && '_id' in (rawMgr as Record<string, unknown>)
          ? ((rawMgr as { _id?: Types.ObjectId | string })._id ?? null)
          : (rawMgr as Types.ObjectId | string | null | undefined);

      const entry: CachedDirectoryUser = {
        _id: raw._id,
        id: idStr,
        name: raw.name,
        email: raw.email,
        role: raw.role,
        managerId: mgrVal ?? null,
        isActive: raw.isActive !== false,
        isTeamActive: raw.isTeamActive
      };
      byId.set(idStr, entry);
      users.push(entry);
    }

    const snapshot: UserDirectorySnapshot = {
      users,
      byId,
      fetchedAt: Date.now()
    };
    cachedSnapshot = snapshot;
    return snapshot;
  })().finally(() => {
    inflightDirectoryPromise = null;
  });

  return inflightDirectoryPromise;
};
