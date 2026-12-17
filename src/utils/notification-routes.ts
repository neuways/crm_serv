import { Types } from 'mongoose';
import { UserRole } from '../models/user.model.js';

export type NotificationRouteKind =
  | 'LEAD_DETAIL'
  | 'COMPLETED_DEAL'
  | 'REJECTED_LEADS'
  | 'LEADS_LIST'
  | 'ACTIVITIES'
  | 'DAILY_WORK_REPORT';

export interface BuildNotificationRouteOptions {
  role?: string | null;
  kind: NotificationRouteKind;
  leadId?: unknown;
  query?: Record<string, string | number | null | undefined>;
}

const VALID_ROLES: ReadonlySet<string> = new Set<UserRole>([
  'ADMIN',
  'MANAGER',
  'TEAM_LEADER',
  'SALES'
]);

/**
 * Normalizes a CRM user role string to a known UserRole or null.
 */
export function normalizeNotificationRole(role?: string | null): UserRole | null {
  if (!role || typeof role !== 'string') return null;
  const upper = role.trim().toUpperCase();
  return VALID_ROLES.has(upper) ? (upper as UserRole) : null;
}

/**
 * Safely extracts and validates a route identifier (Mongo ObjectId string or clean ID slug)
 * without permitting path traversal or query injection characters.
 */
export function sanitizeRouteEntityId(rawId: unknown): string | null {
  if (rawId === null || rawId === undefined) return null;

  let candidate = '';
  if (typeof rawId === 'string') {
    candidate = rawId.trim();
  } else if (rawId instanceof Types.ObjectId) {
    candidate = rawId.toHexString();
  } else if (rawId instanceof Uint8Array || Buffer.isBuffer(rawId)) {
    candidate = rawId.length === 12 ? Buffer.from(rawId).toString('hex') : '';
  } else if (typeof rawId === 'object') {
    const obj = rawId as {
      _id?: unknown;
      id?: unknown;
      toHexString?: () => string;
      toString?: () => string;
    };
    if (typeof obj.toHexString === 'function') {
      candidate = obj.toHexString();
    } else if (obj._id !== undefined && obj._id !== rawId) {
      return sanitizeRouteEntityId(obj._id);
    } else if (typeof obj.id === 'string' || obj.id instanceof Types.ObjectId) {
      return sanitizeRouteEntityId(obj.id);
    } else if (typeof obj.toString === 'function') {
      const str = obj.toString().trim();
      if (str && str !== '[object Object]') {
        candidate = str;
      }
    }
  } else {
    candidate = String(rawId).trim();
  }

  if (!candidate) return null;
  // Reject unsafe path, whitespace, or URL control characters
  if (/[/?#\\\s]/.test(candidate) || candidate.includes('..')) {
    return null;
  }
  return candidate;
}

function getRoleRoutePrefix(role: UserRole | null): string | null {
  switch (role) {
    case 'ADMIN':
      return '/admin';
    case 'MANAGER':
      return '/manager';
    case 'TEAM_LEADER':
      return '/team-leader';
    case 'SALES':
      return '/sales';
    default:
      return null;
  }
}

function appendQueryParams(
  basePath: string,
  query?: Record<string, string | number | null | undefined>
): string {
  if (!query) return basePath;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    const trimmed = String(value).trim();
    if (!trimmed) continue;
    params.set(key, trimmed);
  }
  const serialized = params.toString();
  return serialized ? `${basePath}?${serialized}` : basePath;
}

/**
 * Builds the authorized Lead Detail destination verified against client/src/routes/AppRoutes.tsx:
 * - ADMIN       -> /admin/leads/:leadId/workflow
 * - MANAGER     -> /manager/leads/:leadId/workflow
 * - TEAM_LEADER -> /team-leader/leads/:leadId/workflow
 * - SALES       -> /sales/leads/:leadId/workflow
 * - Fallback    -> /leads/:leadId/workflow (shared authenticated route)
 */
export function buildLeadDetailRoute(role: string | null | undefined, leadId?: unknown): string {
  const normalizedRole = normalizeNotificationRole(role);
  const cleanId = sanitizeRouteEntityId(leadId);
  const prefix = getRoleRoutePrefix(normalizedRole);

  if (!cleanId) {
    return buildLeadsListRoute(normalizedRole);
  }

  return prefix ? `${prefix}/leads/${cleanId}/workflow` : `/leads/${cleanId}/workflow`;
}

/**
 * Builds the authorized Completed Deal detail destination verified against AppRoutes.tsx:
 * - ADMIN       -> /admin/completed-deals/:dealId
 * - MANAGER     -> /manager/completed-deals/:dealId
 * - TEAM_LEADER -> /team-leader/completed-deals/:dealId
 * - SALES       -> /sales/completed-deals/:dealId
 * - Fallback    -> /completed-deals/:dealId
 */
export function buildCompletedDealRoute(role: string | null | undefined, dealId?: unknown): string {
  const normalizedRole = normalizeNotificationRole(role);
  const cleanId = sanitizeRouteEntityId(dealId);
  const prefix = getRoleRoutePrefix(normalizedRole);

  if (!cleanId) {
    return prefix ? `${prefix}/completed-deals` : '/completed-deals';
  }

  return prefix ? `${prefix}/completed-deals/${cleanId}` : `/completed-deals/${cleanId}`;
}

/**
 * Builds the authorized Leads pipeline list route verified against AppRoutes.tsx:
 * - ADMIN       -> /admin/leads
 * - MANAGER     -> /manager/leads
 * - TEAM_LEADER -> /team-leader/leads
 * - SALES       -> /sales/leads
 * - Fallback    -> /leads
 */
export function buildLeadsListRoute(role?: string | null): string {
  const normalizedRole = normalizeNotificationRole(role);
  const prefix = getRoleRoutePrefix(normalizedRole);
  return prefix ? `${prefix}/leads` : '/leads';
}

/**
 * Builds the authorized Rejected/Lost leads route verified against AppRoutes.tsx.
 * Note: Only MANAGER (/manager/rejected-deals) and TEAM_LEADER (/team-leader/rejected-deals)
 * have dedicated rejected-deals list routes; ADMIN and SALES fall back to their leads list routes.
 */
export function buildRejectedLeadsRoute(role?: string | null): string {
  const normalizedRole = normalizeNotificationRole(role);
  if (normalizedRole === 'MANAGER') return '/manager/rejected-deals';
  if (normalizedRole === 'TEAM_LEADER') return '/team-leader/rejected-deals';
  if (normalizedRole === 'ADMIN') return '/admin/leads';
  if (normalizedRole === 'SALES') return '/sales/leads';
  return '/leads';
}

/**
 * Builds the authorized Activities timeline route verified against AppRoutes.tsx.
 * Note: ADMIN (/admin/activities), MANAGER (/manager/activities), and TEAM_LEADER (/team-leader/activities)
 * have role-prefixed activity routes; SALES falls back to the shared /activities route because no /sales/activities route exists.
 */
export function buildActivitiesRoute(
  role?: string | null,
  query?: Record<string, string | number | null | undefined>
): string {
  const normalizedRole = normalizeNotificationRole(role);
  let basePath = '/activities';

  if (normalizedRole === 'ADMIN') basePath = '/admin/activities';
  else if (normalizedRole === 'MANAGER') basePath = '/manager/activities';
  else if (normalizedRole === 'TEAM_LEADER') basePath = '/team-leader/activities';

  return appendQueryParams(basePath, query);
}

/**
 * Builds the authorized Daily Work Report route verified against AppRoutes.tsx:
 * - ADMIN       -> /admin/daily-work-report
 * - MANAGER     -> /manager/daily-work-report
 * - TEAM_LEADER -> /team-leader/daily-work-report
 * - SALES       -> /sales/daily-work-report
 * - Fallback    -> /daily-work-report
 */
export function buildDailyWorkReportRoute(
  role?: string | null,
  query?: Record<string, string | number | null | undefined>
): string {
  const normalizedRole = normalizeNotificationRole(role);
  const prefix = getRoleRoutePrefix(normalizedRole);
  const basePath = prefix ? `${prefix}/daily-work-report` : '/daily-work-report';
  return appendQueryParams(basePath, query);
}

/**
 * Centralized role-aware notification route builder entry point.
 */
export function buildNotificationRoute(options: BuildNotificationRouteOptions): string {
  const { role, kind, leadId, query } = options;

  let path: string;
  switch (kind) {
    case 'COMPLETED_DEAL':
      path = buildCompletedDealRoute(role, leadId);
      break;
    case 'REJECTED_LEADS':
      path = buildRejectedLeadsRoute(role);
      break;
    case 'LEADS_LIST':
      path = buildLeadsListRoute(role);
      break;
    case 'ACTIVITIES':
      return buildActivitiesRoute(role, query);
    case 'DAILY_WORK_REPORT':
      return buildDailyWorkReportRoute(role, query);
    case 'LEAD_DETAIL':
    default:
      path = buildLeadDetailRoute(role, leadId);
      break;
  }

  return appendQueryParams(path, query);
}
