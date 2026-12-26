import mongoose, { Types } from 'mongoose';
import { User, UserRole } from '../models/user.model.js';
import {
  LeadAssignmentHistory,
  AssignmentActorRole,
  AssignmentEventType,
  AssignmentMethodType,
  AssignmentSourceType,
} from '../models/lead-assignment-history.model.js';
import { AuthUser } from '../types/auth.types.js';
import { sanitizeErrorMessage } from '../config/db.js';
import { getCachedUserDirectory } from '../utils/user-directory-cache.js';

export interface DirectoryUserNode {
  id: string;
  _id: Types.ObjectId;
  name: string;
  email: string;
  phone?: string | null;
  role: UserRole;
  isActive: boolean;
  isTeamActive: boolean;
  managerId: string | null;
  createdAt?: Date;
}

export interface HierarchyScopeResolution {
  callerId: string;
  callerRole: UserRole;
  visibleEmployeeIds: string[];
  subordinateIds: string[];
  directSalesIds: string[];
  teamLeaderIds: string[];
  nestedSalesIds: string[];
  visibleLeadOwnerIds: string[];
  byId: Map<string, DirectoryUserNode>;
}

export interface ResolvedAssignmentAttribution {
  assignedBy: Types.ObjectId | null;
  assignedByName: string;
  assignedByRole: AssignmentActorRole;
  assignmentSource: AssignmentSourceType;
  assignmentType: AssignmentEventType;
  assignmentMethod: AssignmentMethodType;
  teamLeaderId: Types.ObjectId | null;
  managerId: Types.ObjectId | null;
  isSystem: boolean;
}

const toIdString = (raw: unknown): string | null => {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const t = raw.trim();
    return t || null;
  }
  if (raw instanceof Types.ObjectId) return raw.toString();
  const obj = raw as { _id?: unknown; id?: unknown; toString?: () => string };
  if (obj._id) return toIdString(obj._id);
  if (obj.id) return toIdString(obj.id);
  if (typeof obj.toString === 'function') {
    const str = obj.toString();
    return str && str !== '[object Object]' ? str : null;
  }
  return null;
};

/**
 * Loads an authoritative snapshot of CRM employees from MongoDB (never trusting client claims).
 */
export async function loadEmployeeDirectoryMap(): Promise<Map<string, DirectoryUserNode>> {
  const map = new Map<string, DirectoryUserNode>();

  const hasNativeDb =
    mongoose.connection.readyState === 1 &&
    Boolean((mongoose.connection as any).db) &&
    !(mongoose.connection as any).db?.mock;

  let docs: any[] | null = null;
  if (hasNativeDb) {
    const cached = await getCachedUserDirectory();
    if (cached && cached.users.length > 0) {
      docs = cached.users;
    }
  }

  if (!docs) {
    let q: any = User.find({});
    if (typeof q?.select === 'function') {
      q = q.select('_id name email phone role managerId isActive isTeamActive createdAt');
    }
    if (typeof q?.lean === 'function') {
      q = q.lean();
    }
    docs = (await q) || [];
  }

  for (const doc of docs || []) {
    const id = toIdString(doc?._id ?? doc?.id);
    if (!id || !Types.ObjectId.isValid(id)) continue;
    const role = (doc.role || 'SALES') as UserRole;
    map.set(id, {
      id,
      _id: new Types.ObjectId(id),
      name: typeof doc.name === 'string' && doc.name.trim() ? doc.name.trim() : 'Employee',
      email: typeof doc.email === 'string' ? doc.email : '',
      phone: doc.phone || null,
      role,
      isActive: doc.isActive !== false,
      isTeamActive: doc.isTeamActive !== false,
      managerId: toIdString(doc.managerId),
      createdAt: doc.createdAt ? new Date(doc.createdAt) : undefined,
    });
  }

  return map;
}

/**
 * Resolves the reporting chain for any employee: immediate Team Leader and top Manager.
 */
export function resolveSupervisorChainForUser(
  userId: string | null | undefined,
  byId: Map<string, DirectoryUserNode>
): {
  user: DirectoryUserNode | null;
  teamLeader: DirectoryUserNode | null;
  manager: DirectoryUserNode | null;
} {
  if (!userId) return { user: null, teamLeader: null, manager: null };
  const user = byId.get(userId) || null;
  if (!user) return { user: null, teamLeader: null, manager: null };

  let teamLeader: DirectoryUserNode | null = null;
  let manager: DirectoryUserNode | null = null;

  if (user.role === 'TEAM_LEADER') {
    teamLeader = user;
  } else if (user.role === 'MANAGER') {
    manager = user;
  }

  const visited = new Set<string>([user.id]);
  let cursorId = user.managerId;
  let depth = 0;

  while (cursorId && depth < 5 && !visited.has(cursorId)) {
    visited.add(cursorId);
    const parent = byId.get(cursorId) || null;
    if (!parent) break;
    if (parent.role === 'TEAM_LEADER' && !teamLeader) {
      teamLeader = parent;
    } else if (parent.role === 'MANAGER' && !manager) {
      manager = parent;
    }
    cursorId = parent.managerId;
    depth += 1;
  }

  return { user, teamLeader, manager };
}

/**
 * Computes deduplicated reachable subordinate IDs under a MANAGER or TEAM_LEADER.
 * Guarantees cycle safety and zero cross-hierarchy leakage.
 */
export function resolveSubordinateTree(
  supervisorId: string,
  supervisorRole: UserRole,
  byId: Map<string, DirectoryUserNode>,
  options?: { includeInactive?: boolean }
): {
  directSalesIds: string[];
  teamLeaderIds: string[];
  nestedSalesIds: string[];
  allSubordinateIds: string[];
} {
  const includeInactive = Boolean(options?.includeInactive);
  const directSalesSet = new Set<string>();
  const teamLeaderSet = new Set<string>();
  const nestedSalesSet = new Set<string>();
  const allSet = new Set<string>();

  const isMemberEligible = (u: DirectoryUserNode): boolean =>
    includeInactive ? true : u.isActive && u.isTeamActive !== false;

  if (supervisorRole === 'TEAM_LEADER') {
    for (const u of byId.values()) {
      if (u.id === supervisorId) continue;
      if (u.role === 'SALES' && u.managerId === supervisorId && isMemberEligible(u)) {
        directSalesSet.add(u.id);
        allSet.add(u.id);
      }
    }
  } else if (supervisorRole === 'MANAGER') {
    for (const u of byId.values()) {
      if (u.id === supervisorId) continue;
      if (u.managerId === supervisorId && isMemberEligible(u)) {
        if (u.role === 'TEAM_LEADER') {
          teamLeaderSet.add(u.id);
          allSet.add(u.id);
        } else if (u.role === 'SALES') {
          directSalesSet.add(u.id);
          allSet.add(u.id);
        }
      }
    }

    if (teamLeaderSet.size > 0) {
      for (const u of byId.values()) {
        if (u.id === supervisorId) continue;
        if (
          u.role === 'SALES' &&
          u.managerId &&
          teamLeaderSet.has(u.managerId) &&
          isMemberEligible(u) &&
          !allSet.has(u.id)
        ) {
          nestedSalesSet.add(u.id);
          allSet.add(u.id);
        }
      }
    }
  } else if (supervisorRole === 'ADMIN') {
    for (const u of byId.values()) {
      if (u.id === supervisorId) continue;
      if (!['MANAGER', 'TEAM_LEADER', 'SALES'].includes(u.role)) continue;
      if (!isMemberEligible(u)) continue;
      allSet.add(u.id);
      if (u.role === 'TEAM_LEADER') teamLeaderSet.add(u.id);
      else if (u.role === 'SALES' && u.managerId) nestedSalesSet.add(u.id);
      else if (u.role === 'SALES') directSalesSet.add(u.id);
    }
  }

  return {
    directSalesIds: Array.from(directSalesSet),
    teamLeaderIds: Array.from(teamLeaderSet),
    nestedSalesIds: Array.from(nestedSalesSet),
    allSubordinateIds: Array.from(allSet),
  };
}

/**
 * Resolves the caller's complete authorized hierarchy view strictly from MongoDB directory data.
 */
export async function resolveCallerHierarchyScope(
  caller: AuthUser,
  options?: { includeInactiveForAdmin?: boolean }
): Promise<HierarchyScopeResolution> {
  const byId = await loadEmployeeDirectoryMap();
  const callerId = toIdString(caller.id || (caller as any)._id) || '';
  const callerRole = caller.role;

  if (callerRole === 'ADMIN') {
    const includeInactive = options?.includeInactiveForAdmin ?? true;
    const allManaged = Array.from(byId.values())
      .filter((u) => ['MANAGER', 'TEAM_LEADER', 'SALES'].includes(u.role))
      .filter((u) => (includeInactive ? true : u.isActive))
      .map((u) => u.id);
    const tree = resolveSubordinateTree(callerId, 'ADMIN', byId, { includeInactive });
    const leadOwnerIds = Array.from(
      new Set<string>([
        ...Array.from(byId.keys()),
        ...(callerId && Types.ObjectId.isValid(callerId) ? [callerId] : []),
      ])
    );

    return {
      callerId,
      callerRole,
      visibleEmployeeIds: allManaged,
      subordinateIds: allManaged,
      directSalesIds: tree.directSalesIds,
      teamLeaderIds: tree.teamLeaderIds,
      nestedSalesIds: tree.nestedSalesIds,
      visibleLeadOwnerIds: leadOwnerIds,
      byId,
    };
  }

  if (callerRole === 'MANAGER' || callerRole === 'TEAM_LEADER') {
    const tree = resolveSubordinateTree(callerId, callerRole, byId, { includeInactive: false });
    const visibleOwners = Array.from(
      new Set<string>([...(callerId ? [callerId] : []), ...tree.allSubordinateIds])
    );
    return {
      callerId,
      callerRole,
      visibleEmployeeIds: tree.allSubordinateIds,
      subordinateIds: tree.allSubordinateIds,
      directSalesIds: tree.directSalesIds,
      teamLeaderIds: tree.teamLeaderIds,
      nestedSalesIds: tree.nestedSalesIds,
      visibleLeadOwnerIds: visibleOwners,
      byId,
    };
  }

  if (callerRole === 'MARKETING_MANAGER') {
    // Independent of the Sales hierarchy: deny-by-default on existing hierarchy-scoped endpoints.
    // Dedicated read-only marketing-manager endpoints load sales org rows explicitly.
    return {
      callerId,
      callerRole: 'MARKETING_MANAGER',
      visibleEmployeeIds: [],
      subordinateIds: [],
      directSalesIds: [],
      teamLeaderIds: [],
      nestedSalesIds: [],
      visibleLeadOwnerIds: [],
      byId,
    };
  }

  // SALES: strictly own ID only
  return {
    callerId,
    callerRole: 'SALES',
    visibleEmployeeIds: callerId ? [callerId] : [],
    subordinateIds: [],
    directSalesIds: [],
    teamLeaderIds: [],
    nestedSalesIds: [],
    visibleLeadOwnerIds: callerId ? [callerId] : [],
    byId,
  };
}

export interface TargetEmployeeAccessResult {
  allowed: boolean;
  statusCode: 200 | 400 | 403 | 404;
  message?: string;
  targetUser?: DirectoryUserNode;
  scope?: HierarchyScopeResolution;
}

/**
 * Enforces strict server-side authorization whenever a caller requests a target employee's
 * details, assignment breakdown, drilldown, or history.
 */
export async function authorizeTargetEmployeeAccess(
  caller: AuthUser,
  targetEmployeeId: string
): Promise<TargetEmployeeAccessResult> {
  if (!targetEmployeeId || !Types.ObjectId.isValid(targetEmployeeId)) {
    return {
      allowed: false,
      statusCode: 400,
      message: 'Invalid employee ID format.',
    };
  }

  const scope = await resolveCallerHierarchyScope(caller, { includeInactiveForAdmin: true });
  let targetUser = scope.byId.get(targetEmployeeId);

  if (!targetUser) {
    let q: any = User.findById(targetEmployeeId);
    if (typeof q?.select === 'function') {
      q = q.select('_id name email phone role managerId isActive isTeamActive createdAt');
    }
    if (typeof q?.lean === 'function') {
      q = q.lean();
    }
    const rawDoc = await q;
    if (!rawDoc) {
      return {
        allowed: false,
        statusCode: 404,
        message: 'Employee not found.',
      };
    }
    targetUser = {
      id: toIdString(rawDoc._id ?? rawDoc.id) || targetEmployeeId,
      _id: new Types.ObjectId(targetEmployeeId),
      name: rawDoc.name || 'Employee',
      email: rawDoc.email || '',
      phone: rawDoc.phone || null,
      role: rawDoc.role as UserRole,
      isActive: rawDoc.isActive !== false,
      isTeamActive: rawDoc.isTeamActive !== false,
      managerId: toIdString(rawDoc.managerId),
      createdAt: rawDoc.createdAt ? new Date(rawDoc.createdAt) : undefined,
    };
    scope.byId.set(targetUser.id, targetUser);
  }

  if (caller.role === 'ADMIN') {
    return { allowed: true, statusCode: 200, targetUser, scope };
  }

  if (caller.role === 'SALES') {
    if (targetEmployeeId !== scope.callerId) {
      return {
        allowed: false,
        statusCode: 403,
        message: 'Access denied: Sales Agents can view only their own performance.',
      };
    }
    return { allowed: true, statusCode: 200, targetUser, scope };
  }

  // MANAGER or TEAM_LEADER: allow self or members inside authorized subordinate tree
  const isSelf = targetEmployeeId === scope.callerId;
  const isAuthorizedSubordinate = scope.visibleEmployeeIds.includes(targetEmployeeId);
  if (!isSelf && !isAuthorizedSubordinate) {
    return {
      allowed: false,
      statusCode: 403,
      message: 'Access denied: Employee is outside your authorized reporting hierarchy.',
    };
  }

  return { allowed: true, statusCode: 200, targetUser, scope };
}

/**
 * Checks whether caller may currently access full lead details/workflow/PII for a lead.
 * Returns false if the lead moved to an owner outside caller's current reporting hierarchy.
 */
export function canCallerAccessLeadDetails(
  scope: HierarchyScopeResolution,
  leadDoc: { assignedTo?: unknown; managerId?: unknown; createdById?: unknown }
): boolean {
  if (scope.callerRole === 'ADMIN') return true;
  const assignedToId = toIdString(leadDoc.assignedTo);
  if (assignedToId) {
    return scope.visibleLeadOwnerIds.includes(assignedToId);
  }
  // Unassigned leads: Sales cannot view arbitrary unassigned pool; Managers/TLs only inside scope
  if (scope.callerRole === 'SALES') return false;
  const leadManagerId = toIdString(leadDoc.managerId);
  const createdById = toIdString(leadDoc.createdById);
  if (leadManagerId && scope.visibleLeadOwnerIds.includes(leadManagerId)) return true;
  if (createdById && scope.visibleLeadOwnerIds.includes(createdById)) return true;
  return false;
}

/**
 * Canonical classification of who performed an assignment and why, preserving
 * separation between lead creator (`createdById`) and assigner (`assignedBy`).
 */
export function resolveAssignmentAttribution(params: {
  actor?: Pick<AuthUser, 'id' | 'name' | 'role'> | null;
  assigneeId?: string | null;
  assigneeManagerId?: string | null;
  previousAssignedTo?: string | null;
  method?: AssignmentMethodType;
  trigger?: 'CREATE' | 'ASSIGN' | 'BULK_ASSIGN' | 'BULK_UPLOAD' | 'REASSIGN' | 'TEAM_REMOVAL' | 'USER_STATUS_TRANSFER' | 'SYSTEM';
  byId?: Map<string, DirectoryUserNode>;
}): ResolvedAssignmentAttribution {
  const { actor, assigneeId, assigneeManagerId, previousAssignedTo, method, trigger, byId } = params;
  const isUnassign = !assigneeId;
  const resolvedMethod: AssignmentMethodType = method || 'MANUAL';
  const isAutomatic =
    resolvedMethod === 'ROUND_ROBIN' ||
    resolvedMethod === 'AUTO' ||
    resolvedMethod === 'SYSTEM' ||
    trigger === 'SYSTEM';

  const actorIdStr = toIdString(actor?.id);
  const actorObjId = actorIdStr && Types.ObjectId.isValid(actorIdStr) ? new Types.ObjectId(actorIdStr) : null;

  let assignedByRole: AssignmentActorRole = 'UNKNOWN';
  let assignedByName = 'System';
  let assignmentSource: AssignmentSourceType = 'UNKNOWN_LEGACY';
  let isSystem = false;

  if (isAutomatic) {
    assignedByRole = 'SYSTEM';
    assignedByName = 'System';
    assignmentSource = 'AUTOMATIC';
    isSystem = true;
  } else if (actorObjId && actor?.role) {
    assignedByRole = actor.role;
    assignedByName = (actor.name || actor.role).trim();
    if (assigneeId && actorIdStr === assigneeId) {
      assignmentSource = 'SELF';
    } else if (actor.role === 'ADMIN') {
      assignmentSource = 'ADMIN';
    } else if (actor.role === 'MANAGER') {
      assignmentSource = 'MANAGER';
    } else if (actor.role === 'TEAM_LEADER') {
      assignmentSource = 'TEAM_LEADER';
    } else {
      assignmentSource = 'OTHER_USER';
    }
  } else if (isUnassign) {
    assignedByRole = actor?.role || 'SYSTEM';
    assignedByName = actor?.name || 'System';
    assignmentSource = 'AUTOMATIC';
    isSystem = !actorObjId;
  }

  let assignmentType: AssignmentEventType = 'MANUAL_ASSIGNMENT';
  if (isUnassign) {
    assignmentType = 'UNASSIGNMENT';
  } else if (previousAssignedTo && previousAssignedTo !== assigneeId) {
    assignmentType =
      trigger === 'TEAM_REMOVAL' || trigger === 'USER_STATUS_TRANSFER' || resolvedMethod === 'TRANSFER'
        ? 'TRANSFER'
        : 'REASSIGNMENT';
  } else if (resolvedMethod === 'ROUND_ROBIN') {
    assignmentType = 'ROUND_ROBIN';
  } else if (resolvedMethod === 'AUTO' || trigger === 'SYSTEM') {
    assignmentType = 'AUTO_ASSIGNMENT';
  } else if (trigger === 'BULK_ASSIGN' || resolvedMethod === 'BULK_ASSIGN') {
    assignmentType = 'BULK_ASSIGNMENT';
  } else if (assignmentSource === 'SELF') {
    assignmentType = 'SELF_ASSIGNMENT';
  } else if (trigger === 'CREATE' || trigger === 'BULK_UPLOAD') {
    assignmentType = 'INITIAL_ASSIGNMENT';
  }

  let teamLeaderObjId: Types.ObjectId | null = null;
  let managerObjId: Types.ObjectId | null =
    assigneeManagerId && Types.ObjectId.isValid(assigneeManagerId)
      ? new Types.ObjectId(assigneeManagerId)
      : null;

  if (assigneeId && byId && byId.has(assigneeId)) {
    const chain = resolveSupervisorChainForUser(assigneeId, byId);
    teamLeaderObjId = chain.teamLeader ? chain.teamLeader._id : null;
    managerObjId = chain.manager ? chain.manager._id : managerObjId;
  }

  return {
    assignedBy: isAutomatic ? null : actorObjId,
    assignedByName,
    assignedByRole,
    assignmentSource,
    assignmentType,
    assignmentMethod: resolvedMethod,
    teamLeaderId: teamLeaderObjId,
    managerId: managerObjId,
    isSystem,
  };
}

/**
 * Persists a LeadAssignmentHistory document idempotently and safely across
 * real MongoDB (transactions / standalone) and unit-test mocks.
 */
export async function recordAssignmentHistoryIdempotent(params: {
  enquiryId: Types.ObjectId | string;
  previousAssignedTo?: Types.ObjectId | string | null;
  previousAssignedToName?: string | null;
  assignedTo?: Types.ObjectId | string | null;
  assignedToName?: string | null;
  assignedToRole?: UserRole | null;
  attribution: ResolvedAssignmentAttribution;
  reason?: string | null;
  assignedAt?: Date;
  idempotencyKey?: string;
  session?: mongoose.ClientSession | null;
}): Promise<void> {
  const {
    enquiryId,
    previousAssignedTo,
    previousAssignedToName,
    assignedTo,
    assignedToName,
    assignedToRole,
    attribution,
    reason,
    assignedAt,
    idempotencyKey,
    session,
  } = params;

  const hasNativeHistoryDb =
    mongoose.connection.readyState === 1 &&
    Boolean((mongoose.connection as any).db) &&
    !(mongoose.connection as any).db?.mock;
  const isMockedModel = Boolean((LeadAssignmentHistory as any)._isMocked);
  if (!hasNativeHistoryDb && !isMockedModel) {
    return;
  }

  const enquiryObjId =
    enquiryId instanceof Types.ObjectId
      ? enquiryId
      : Types.ObjectId.isValid(String(enquiryId))
      ? new Types.ObjectId(String(enquiryId))
      : null;
  if (!enquiryObjId) return;

  const prevIdStr = toIdString(previousAssignedTo);
  const nextIdStr = toIdString(assignedTo);

  try {
    const doc = new LeadAssignmentHistory({
      enquiryId: enquiryObjId,
      previousAssignedTo:
        prevIdStr && Types.ObjectId.isValid(prevIdStr) ? new Types.ObjectId(prevIdStr) : null,
      previousAssignedToName: previousAssignedToName || null,
      assignedTo:
        nextIdStr && Types.ObjectId.isValid(nextIdStr) ? new Types.ObjectId(nextIdStr) : null,
      assignedToName: assignedToName || null,
      assignedToRole: assignedToRole || null,
      assignedBy: attribution.assignedBy,
      assignedByName: attribution.assignedByName,
      assignedByRole: attribution.assignedByRole,
      assignmentSource: attribution.assignmentSource,
      assignmentType: attribution.assignmentType,
      assignmentMethod: attribution.assignmentMethod,
      assignmentReason: reason ? reason.trim().slice(0, 500) : null,
      teamLeaderId: attribution.teamLeaderId,
      managerId: attribution.managerId,
      isSystem: attribution.isSystem,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      assignedAt: assignedAt || new Date(),
    });

    await doc.save(session ? { session } : undefined);
  } catch (err: any) {
    if (err?.code === 11000) {
      // Idempotent duplicate protection: concurrent retry safely suppressed
      return;
    }
    console.warn(
      '[HierarchyAuthService] LeadAssignmentHistory write warning:',
      sanitizeErrorMessage(err)
    );
  }
}
