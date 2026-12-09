import mongoose, { Types } from 'mongoose';
import { User, UserRole } from '../models/user.model.js';
import { normalizeNotificationRole } from './notification-routes.js';

export interface HierarchyActorInput {
  id?: string | null;
  role?: string | null;
  name?: string | null;
}

export interface HierarchyEnquiryContext {
  _id?: unknown;
  assignedTo?: unknown;
  managerId?: unknown;
  [key: string]: unknown;
}

export interface ResolvedNotificationRecipient {
  id: string;
  role: UserRole;
  name?: string;
}

export interface ResolveHierarchyRecipientsInput {
  actor?: HierarchyActorInput | null;
  enquiry?: HierarchyEnquiryContext | null;
  subjectUserId?: unknown;
  additionalUserIds?: unknown[];
  includeActorHierarchy?: boolean;
  includeSubjectHierarchy?: boolean;
  includeActiveAdmins?: boolean;
}

interface NormalizedUserRecord {
  id: string;
  role: UserRole;
  name?: string;
  managerId: string | null;
  isActive: boolean;
  isTeamActive: boolean;
}

const MAX_SUPERVISOR_HOPS = 4;

/**
 * Returns true when User model queries can run against either a live DB or test mocks.
 */
export function canQueryHierarchyUsers(): boolean {
  return mongoose.connection.readyState === 1 || Boolean((User as unknown as { _isMocked?: boolean })._isMocked);
}

/**
 * Safely extracts a string user ID from an ObjectId, string, or populated user subdocument.
 */
export function extractHierarchyUserId(rawRef: unknown): string | null {
  if (!rawRef) return null;
  if (typeof rawRef === 'string') {
    const trimmed = rawRef.trim();
    return trimmed && trimmed !== '[object Object]' ? trimmed : null;
  }
  if (rawRef instanceof Types.ObjectId) {
    return rawRef.toHexString();
  }
  if (rawRef instanceof Uint8Array || Buffer.isBuffer(rawRef)) {
    return rawRef.length === 12 ? Buffer.from(rawRef).toString('hex') : null;
  }
  if (typeof rawRef === 'object') {
    const obj = rawRef as {
      _id?: unknown;
      id?: unknown;
      toHexString?: () => string;
      toString?: () => string;
    };
    if (typeof obj.toHexString === 'function') {
      return obj.toHexString();
    }
    if (obj._id !== undefined && obj._id !== rawRef) {
      return extractHierarchyUserId(obj._id);
    }
    if (typeof obj.id === 'string' || obj.id instanceof Types.ObjectId) {
      return extractHierarchyUserId(obj.id);
    }
    if (typeof obj.toString === 'function') {
      const str = obj.toString().trim();
      return str && str !== '[object Object]' ? str : null;
    }
  }
  return null;
}

function normalizeUserRecord(raw: unknown): NormalizedUserRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const doc = raw as Record<string, unknown>;
  const id = extractHierarchyUserId(doc._id ?? doc.id);
  const role = normalizeNotificationRole(typeof doc.role === 'string' ? doc.role : null);
  if (!id || !role) return null;

  return {
    id,
    role,
    name: typeof doc.name === 'string' ? doc.name : undefined,
    managerId: extractHierarchyUserId(doc.managerId),
    isActive: doc.isActive !== false,
    isTeamActive: doc.isTeamActive !== false
  };
}

/**
 * Retrieves all active Admin user records safely across both live MongoDB and mocked test environments.
 */
export async function getActiveAdminRecipients(excludeUserId?: string): Promise<ResolvedNotificationRecipient[]> {
  if (!canQueryHierarchyUsers()) return [];

  try {
    const admins = await User.find({ role: 'ADMIN', isActive: true }).select('_id name role isActive');
    const seen = new Set<string>();
    const results: ResolvedNotificationRecipient[] = [];

    for (const rawAdmin of admins || []) {
      const record = normalizeUserRecord(rawAdmin);
      if (!record || !record.isActive || record.role !== 'ADMIN') continue;
      if (excludeUserId && record.id === excludeUserId) continue;
      if (seen.has(record.id)) continue;
      seen.add(record.id);
      results.push({ id: record.id, role: 'ADMIN', name: record.name });
    }

    return results;
  } catch {
    return [];
  }
}

async function fetchUserByIdMemoized(
  rawRef: unknown,
  cache: Map<string, NormalizedUserRecord | null>
): Promise<NormalizedUserRecord | null> {
  const id = extractHierarchyUserId(rawRef);
  if (!id) return null;
  if (cache.has(id)) {
    return cache.get(id) ?? null;
  }

  try {
    // Keep await directly on .select(...) without trailing .lean() so all test mocks remain compatible.
    const doc = await User.findById(id).select('_id name role isActive isTeamActive managerId');
    const normalized = normalizeUserRecord(doc);
    cache.set(id, normalized);
    return normalized;
  } catch {
    cache.set(id, null);
    return null;
  }
}

function addRecipientIfEligible(
  target: Map<string, ResolvedNotificationRecipient>,
  user: NormalizedUserRecord | null
): void {
  if (!user || !user.isActive) return;
  if (!target.has(user.id)) {
    target.set(user.id, {
      id: user.id,
      role: user.role,
      name: user.name
    });
  }
}

/**
 * Walks upward from a starting active employee using User.managerId relationships:
 * - SALES -> TL -> Manager
 * - TEAM_LEADER -> Manager
 * - MANAGER -> none (Admins handled globally when active)
 * - ADMIN -> none (Admins handled globally when active)
 *
 * Includes active supervisors only, guards against circular managerId links,
 * and avoids leaking across unrelated teams.
 */
async function collectUserWithHierarchyChain(
  startRef: unknown,
  fallbackSupervisorRef: unknown,
  cache: Map<string, NormalizedUserRecord | null>,
  recipients: Map<string, ResolvedNotificationRecipient>
): Promise<void> {
  const rootUser = await fetchUserByIdMemoized(startRef, cache);
  if (!rootUser || !rootUser.isActive) {
    return;
  }

  addRecipientIfEligible(recipients, rootUser);

  if (rootUser.role !== 'SALES' && rootUser.role !== 'TEAM_LEADER') {
    return;
  }

  const visited = new Set<string>([rootUser.id]);
  let cursorId =
    rootUser.managerId ??
    (rootUser.isTeamActive ? extractHierarchyUserId(fallbackSupervisorRef) : null);
  let hops = 0;

  while (cursorId && hops < MAX_SUPERVISOR_HOPS) {
    if (visited.has(cursorId)) {
      break;
    }
    visited.add(cursorId);

    const supervisor = await fetchUserByIdMemoized(cursorId, cache);
    if (!supervisor) {
      break;
    }

    const isAllowedSupervisorRole =
      rootUser.role === 'SALES'
        ? supervisor.role === 'TEAM_LEADER' || supervisor.role === 'MANAGER' || supervisor.role === 'ADMIN'
        : supervisor.role === 'MANAGER' || supervisor.role === 'ADMIN';

    if (isAllowedSupervisorRole && supervisor.isActive) {
      addRecipientIfEligible(recipients, supervisor);
    }

    // Stop once top of reporting team (MANAGER or ADMIN) is reached
    if (supervisor.role === 'MANAGER' || supervisor.role === 'ADMIN') {
      break;
    }

    // Do not cross upward through a team-detached intermediate TL
    if (!supervisor.isTeamActive && !supervisor.managerId) {
      break;
    }

    cursorId = supervisor.managerId;
    hops++;
  }
}

/**
 * Centralized hierarchical recipient resolver for Neuways CRM.
 *
 * Hierarchy matrix:
 * - Sales Agent activity -> Acting Sales Agent + TL + Manager + Active Admins
 * - Team Leader activity -> Acting TL + Manager + Active Admins
 * - Manager activity     -> Acting Manager + Active Admins
 * - Admin activity       -> Active Admins only (assignee hierarchy requires explicit opt-in for special events)
 *
 * Rules:
 * - Never excludes the acting employee when active and eligible.
 * - Filters strictly to active CRM users resolved from User records.
 * - Deduplicates recipients appearing across multiple paths (e.g., actor === assigned owner === supervisor).
 */
export async function resolveActorAndSubjectRecipients(
  input: ResolveHierarchyRecipientsInput
): Promise<ResolvedNotificationRecipient[]> {
  if (!canQueryHierarchyUsers()) {
    return [];
  }

  const actorRole = normalizeNotificationRole(input.actor?.role);
  const {
    actor,
    enquiry,
    subjectUserId,
    additionalUserIds = [],
    includeActorHierarchy = true,
    includeSubjectHierarchy = actorRole !== 'ADMIN',
    includeActiveAdmins = true
  } = input;

  const userCache = new Map<string, NormalizedUserRecord | null>();
  const recipients = new Map<string, ResolvedNotificationRecipient>();

  const resolvedSubjectId =
    extractHierarchyUserId(subjectUserId) ?? extractHierarchyUserId(enquiry?.assignedTo);
  const enquiryFallbackManagerId = extractHierarchyUserId(enquiry?.managerId);

  // 1. Lead assignee / subject hierarchy (when acting on an assigned lead/task)
  if (includeSubjectHierarchy && resolvedSubjectId) {
    await collectUserWithHierarchyChain(
      resolvedSubjectId,
      enquiryFallbackManagerId,
      userCache,
      recipients
    );
  }

  // 2. Acting employee & their upward hierarchy (actor is NEVER removed)
  const actorId = extractHierarchyUserId(actor?.id);
  if (includeActorHierarchy && actorId && actorRole) {
    const actorFallbackSup =
      !resolvedSubjectId || resolvedSubjectId === actorId ? enquiryFallbackManagerId : null;
    await collectUserWithHierarchyChain(actorId, actorFallbackSup, userCache, recipients);
  }

  // 3. Explicit additional active stakeholders (e.g., designated meeting/site-visit manager)
  for (const extraRef of additionalUserIds) {
    const extraId = extractHierarchyUserId(extraRef);
    if (!extraId) continue;
    const extraUser = await fetchUserByIdMemoized(extraId, userCache);
    addRecipientIfEligible(recipients, extraUser);
  }

  // 4. All active Admins
  if (includeActiveAdmins) {
    const activeAdmins = await getActiveAdminRecipients();
    for (const adm of activeAdmins) {
      if (!recipients.has(adm.id)) {
        recipients.set(adm.id, adm);
      }
    }
  }

  return Array.from(recipients.values());
}

/**
 * Resolves roles and active eligibility for an explicit list of user IDs (e.g. RE_ENQUIRY / DUPLICATE_ENQUIRY).
 */
export async function resolveRecipientsByIds(rawIds: unknown[]): Promise<ResolvedNotificationRecipient[]> {
  if (!canQueryHierarchyUsers() || !Array.isArray(rawIds) || rawIds.length === 0) {
    return [];
  }

  const userCache = new Map<string, NormalizedUserRecord | null>();
  const recipients = new Map<string, ResolvedNotificationRecipient>();

  for (const rawRef of rawIds) {
    const user = await fetchUserByIdMemoized(rawRef, userCache);
    addRecipientIfEligible(recipients, user);
  }

  return Array.from(recipients.values());
}
