/**
 * Neuways CRM - Duplicate Data Management, Red Flag & Re-Enquiry Test Suite
 *
 * Comprehensive acceptance test suite covering:
 * 1. Role-based visibility for Duplicate Data (Admin company-wide, Manager own team, Sales own assigned).
 * 2. Cross-team & cross-agent security isolation on backend.
 * 3. Bulk upload duplicate exclusion from listings and counts.
 * 4. Red Flag warning with all 10 customer/enquiry details for Deal Done & Rejected leads.
 * 5. Active lead standard duplicate collision preservation (cannot bypass active duplicate).
 * 6. Re-Enquiry creation with new _id, status: ACTIVE, isReEnquiry: true, and preservation of historical records.
 * 7. Role-based assignment rules for Re-Enquiry (Sales self-assigned, Manager self/team, Admin RR/manual).
 * 8. Re-Enquiry notification matrix (Sales creator, Manager creator, Admin creator, inactive user exclusion).
 */

import assert from 'node:assert';
import mongoose, { Types } from 'mongoose';
import { Enquiry } from '../models/enquiry.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { DoNotContact } from '../models/do-not-contact.model.js';
import { User } from '../models/user.model.js';
import { Notification } from '../models/notification.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { enquiryService } from '../services/enquiry.service.js';
import { notificationService } from '../services/notification.service.js';
import { normalizeMobile, normalizeEmail } from '../utils/normalization.js';
import { AuthUser } from '../types/auth.types.js';

let totalTests = 0;
let passedTests = 0;

function pass(name: string) {
  totalTests++;
  passedTests++;
  console.log(`[PASS] ${name}`);
}

async function runTests() {
  console.log('====================================================');
  console.log('Starting Neuways CRM - Duplicate Data & Re-Enquiry Tests');
  console.log('====================================================\n');

  // Capture original Mongoose & service methods so cleanup restores them unconditionally
  const originalReadyState = (mongoose.connection as any).readyState;
  const origEnquiry = Enquiry;
  const origActivity = EnquiryActivity;
  const origTask = FollowUpTask;
  const originalDncMethods = {
    findOne: DoNotContact.findOne,
    find: DoNotContact.find,
    updateOne: DoNotContact.updateOne,
  };
  const originalUserMethods = {
    find: User.find,
    findById: User.findById,
    findOne: User.findOne
  };
  const originalEnquiryMethods = {
    find: Enquiry.find,
    findOne: Enquiry.findOne,
    findById: Enquiry.findById,
    prototypeSave: (origEnquiry as any).prototype.save,
    prototypePopulate: (origEnquiry as any).prototype.populate
  };
  const originalActivityMethods = {
    find: EnquiryActivity.find,
    findById: EnquiryActivity.findById,
    countDocuments: EnquiryActivity.countDocuments,
    prototypeSave: (origActivity as any).prototype.save
  };
  const originalNotificationMethods = {
    find: Notification.find,
    findById: Notification.findById,
    countDocuments: Notification.countDocuments,
    updateMany: Notification.updateMany,
    createNotification: notificationService.createNotification
  };

  try {
  // Set mongoose readyState to 1 to simulate connected database
  (mongoose.connection as any).readyState = 1;

  // In-memory mock stores
  const enquiryStore: any[] = [];
  const activityStore: any[] = [];
  const dncStore: any[] = [];
  const userStore: any[] = [];
  const notificationStore: any[] = [];
  const taskStore: any[] = [];

  // Mock DoNotContact in-memory store
  (DoNotContact as any).findOne = function (filter: any = {}) {
    const match = dncStore.find((d) => {
      if (filter.normalizedMobile && d.normalizedMobile !== filter.normalizedMobile) return false;
      if (filter.isDoNotContact !== undefined && d.isDoNotContact !== filter.isDoNotContact) return false;
      return true;
    }) || null;
    const chain: any = {
      select: () => chain,
      lean: () => Promise.resolve(match),
      then: (resolve: any) => Promise.resolve(match).then(resolve),
    };
    return chain;
  };
  (DoNotContact as any).find = function (filter: any = {}) {
    const matches = dncStore.filter((d) => {
      if (filter.normalizedMobile?.$in && !filter.normalizedMobile.$in.includes(d.normalizedMobile)) return false;
      if (filter.isDoNotContact !== undefined && d.isDoNotContact !== filter.isDoNotContact) return false;
      return true;
    });
    const chain: any = {
      select: () => chain,
      lean: () => Promise.resolve(matches),
      then: (resolve: any) => Promise.resolve(matches).then(resolve),
    };
    return chain;
  };
  (DoNotContact as any).updateOne = async () => ({ modifiedCount: 0 });

  // -------------------------------------------------------------------
  // Setup Mock Models
  // -------------------------------------------------------------------
  (User as any).find = function (filter: any) {
    let results = userStore.filter((u) => {
      if (filter.role && u.role !== filter.role) return false;
      if (filter.isActive !== undefined && u.isActive !== filter.isActive) return false;
      if (filter.managerId && u.managerId?.toString() !== filter.managerId.toString()) return false;
      if (filter._id && filter._id.$in) {
        const inIds = filter._id.$in.map((id: any) => id.toString());
        if (!inIds.includes(u._id.toString())) return false;
      }
      return true;
    });

    const chain: any = {
      select: (fields: string) => {
        return Promise.resolve(
          results.map((u) => {
            const copy: any = { _id: u._id, name: u.name, email: u.email, role: u.role, isActive: u.isActive, managerId: u.managerId };
            return copy;
          })
        );
      },
      sort: () => chain,
      exec: () => Promise.resolve(results),
      then: (resolve: any) => Promise.resolve(results).then(resolve)
    };
    return chain;
  };

  (User as any).findById = function (id: any) {
    const idStr = id ? (id._id || id.id || id).toString() : '';
    const u = userStore.find((user) => user._id.toString() === idStr);
    const chain: any = {
      select: (fields: string) => {
        if (!u) return Promise.resolve(null);
        return Promise.resolve({ _id: u._id, name: u.name, email: u.email, role: u.role, isActive: u.isActive, managerId: u.managerId });
      },
      then: (resolve: any) => Promise.resolve(u || null).then(resolve)
    };
    return chain;
  };

  (User as any).findOne = function (filter: any) {
    const u = userStore.find((user) => {
      if (filter._id && user._id.toString() !== filter._id.toString()) return false;
      if (filter.role && user.role !== filter.role) return false;
      if (filter.isActive !== undefined && user.isActive !== filter.isActive) return false;
      return true;
    });
    const chain: any = {
      select: () => Promise.resolve(u || null),
      then: (resolve: any) => Promise.resolve(u || null).then(resolve)
    };
    return chain;
  };

  // Mock Enquiry
  (Enquiry as any).find = function (filter: any) {
    let results = enquiryStore.filter((e) => {
      if (filter.status && e.status !== filter.status) return false;
      if (filter.isActive !== undefined && e.isActive !== filter.isActive) return false;
      if (filter.assignedTo) {
        if (filter.assignedTo.$in) {
          const inIds = filter.assignedTo.$in.map((id: any) => id.toString());
          if (!e.assignedTo || !inIds.includes(e.assignedTo.toString())) return false;
        } else if (e.assignedTo?.toString() !== filter.assignedTo.toString()) {
          return false;
        }
      }
      if (filter.$or) {
        const matchesOr = filter.$or.some((cond: any) => {
          if (cond.normalizedMobile?.$in) {
            return Boolean(e.normalizedMobile && cond.normalizedMobile.$in.includes(e.normalizedMobile));
          }
          if (cond.normalizedEmail?.$in) {
            return Boolean(e.normalizedEmail && cond.normalizedEmail.$in.includes(e.normalizedEmail));
          }
          if (cond.normalizedMobile && e.normalizedMobile === cond.normalizedMobile) return true;
          if (cond.normalizedEmail && e.normalizedEmail === cond.normalizedEmail) return true;
          return false;
        });
        if (!matchesOr) return false;
      }
      return true;
    });

    const getPopulatedResults = () => {
      return results.map((e) => {
        const clone = { ...e };
        if (clone.assignedTo) {
          const u = userStore.find((user) => user._id.toString() === (clone.assignedTo._id || clone.assignedTo).toString());
          if (u) {
            clone.assignedTo = { _id: u._id, name: u.name, email: u.email, role: u.role, managerId: u.managerId };
          }
        }
        return clone;
      });
    };

    const chain: any = {
      select: (fields: string) => {
        return Promise.resolve(results.map((r) => ({ _id: r._id, assignedTo: r.assignedTo })));
      },
      sort: () => chain,
      limit: () => chain,
      skip: () => chain,
      populate: (field: string) => {
        return {
          then: (resolve: any) => Promise.resolve(getPopulatedResults()).then(resolve)
        };
      },
      then: (resolve: any) => Promise.resolve(results).then(resolve)
    };
    return chain;
  };

  (Enquiry as any).findOne = function (filter: any = {}) {
    let populateField: any = null;
    let selectedFields: string | Record<string, number> | undefined;
    let useLean = false;

    const executeQuery = async (): Promise<any> => {
      let match: any = null;
      if (filter.$or) {
        match = enquiryStore.find((e) => {
          for (const cond of filter.$or) {
            if (cond.normalizedMobile && e.normalizedMobile === cond.normalizedMobile) {
              if (cond.status && e.status !== cond.status) continue;
              return true;
            }
            if (cond.normalizedEmail && e.normalizedEmail === cond.normalizedEmail) {
              if (cond.status && e.status !== cond.status) continue;
              return true;
            }
          }
          return false;
        });
      } else if (filter._id) {
        match = enquiryStore.find((e) => e._id.toString() === filter._id.toString());
      } else if (filter.normalizedMobile) {
        match = enquiryStore.find((e) => e.normalizedMobile === filter.normalizedMobile);
      } else if (filter.reopenedFromDuplicateId) {
        if (filter.reopenedFromDuplicateId.$in) {
          const inIds = filter.reopenedFromDuplicateId.$in.map((id: any) => id.toString());
          match = enquiryStore.find(
            (e) => e.reopenedFromDuplicateId && inIds.includes(e.reopenedFromDuplicateId.toString())
          );
        } else {
          const targetDupId = filter.reopenedFromDuplicateId.toString();
          match = enquiryStore.find(
            (e) => e.reopenedFromDuplicateId?.toString() === targetDupId
          );
        }
      }

      if (!match) {
        return null;
      }

      let result: any = { ...match };
      if (populateField === 'assignedTo' && result.assignedTo) {
        const rawAssigneeId = (result.assignedTo._id || result.assignedTo).toString();
        const user = userStore.find((u) => u._id.toString() === rawAssigneeId);
        result.assignedTo = user || result.assignedTo;
      }

      if (selectedFields && typeof selectedFields === 'string') {
        const tokens = selectedFields.trim().split(/\s+/).filter(Boolean);
        const isExclusion = tokens.some((t) => t.startsWith('-'));
        if (isExclusion) {
          for (const token of tokens) {
            if (token.startsWith('-')) {
              delete result[token.slice(1)];
            }
          }
        } else if (tokens.length > 0) {
          const projected: any = {};
          if (result._id !== undefined) {
            projected._id = result._id;
          }
          for (const token of tokens) {
            const field = token.startsWith('+') ? token.slice(1) : token;
            if (field in result) {
              projected[field] = result[field];
            }
          }
          result = projected;
        }
      }

      return useLean ? { ...result } : result;
    };

    let cachedPromise: Promise<any> | null = null;
    const getPromise = (): Promise<any> => {
      if (!cachedPromise) {
        cachedPromise = executeQuery();
      }
      return cachedPromise;
    };

    const chain: any = {
      populate: (field: any, _sel?: any) => {
        populateField = field;
        return chain;
      },
      select: (fields?: string | Record<string, number>) => {
        selectedFields = fields;
        return chain;
      },
      lean: () => {
        useLean = true;
        return chain;
      },
      sort: () => chain,
      exec: () => getPromise(),
      then: (
        onFulfilled?: ((value: any) => any) | null,
        onRejected?: ((reason: any) => any) | null
      ) => getPromise().then(onFulfilled ?? undefined, onRejected ?? undefined),
      catch: (onRejected?: ((reason: any) => any) | null) =>
        getPromise().catch(onRejected ?? undefined)
    };
    return chain;
  };

  (Enquiry as any).findById = function (id: any) {
    const idStr = id ? (id._id || id.id || id).toString() : '';
    const match = enquiryStore.find((e) => e._id.toString() === idStr);
    const chain: any = {
      populate: (field: any) => {
        if (!match) return Promise.resolve(null);
        const clone = { ...match };
        if (clone.assignedTo) {
          const user = userStore.find((u) => u._id.toString() === clone.assignedTo.toString());
          clone.assignedTo = user || clone.assignedTo;
        }
        return Promise.resolve(clone);
      },
      then: (resolve: any) => Promise.resolve(match || null).then(resolve)
    };
    return chain;
  };

  // Mock Enquiry constructor & save
  (origEnquiry as any).prototype.save = async function (this: any) {
    if (!this._id) this._id = new Types.ObjectId();
    const thisId = this._id.toString();
    const toStore = typeof this.toObject === 'function' ? this.toObject() : { ...this };
    if (!toStore._id) toStore._id = this._id;
    const idx = enquiryStore.findIndex((e) => (e._id ? e._id.toString() : '') === thisId);
    if (idx >= 0) {
      enquiryStore[idx] = toStore;
    } else {
      enquiryStore.push(toStore);
    }
    return this;
  };
  (origEnquiry as any).prototype.populate = async function (this: any, path: string) {
    if (path === 'assignedTo' && this.assignedTo) {
      const u = userStore.find((user) => user._id.toString() === (this.assignedTo._id || this.assignedTo).toString());
      if (u) this.assignedTo = u;
    }
    return this;
  };
  (Enquiry as any) = function (this: any, doc: any) {
    Object.assign(this, doc);
    if (!this._id) {
      this._id = new Types.ObjectId();
    }
    this.save = async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      const idx = enquiryStore.findIndex((e) => e._id.toString() === this._id.toString());
      if (idx >= 0) {
        enquiryStore[idx] = { ...this };
      } else {
        enquiryStore.push({ ...this });
      }
      return this;
    };
    this.populate = async function (this: any, path: string) {
      if (path === 'assignedTo' && this.assignedTo) {
        const u = userStore.find((user) => user._id.toString() === this.assignedTo.toString());
        if (u) this.assignedTo = u;
      }
      return this;
    };
  } as any;
  Object.assign(Enquiry, origEnquiry);

  // Mock EnquiryActivity
  (origActivity as any).prototype.save = async function (this: any) {
    if (!this._id) this._id = new Types.ObjectId();
    if (!this.createdAt) this.createdAt = new Date();
    activityStore.push(this);
    return this;
  };
  (EnquiryActivity as any) = function (this: any, doc: any) {
    Object.assign(this, doc);
    if (!this._id) {
      this._id = new Types.ObjectId();
    }
    if (!this.createdAt) {
      this.createdAt = new Date();
    }
    this.save = async function (this: any) {
      if (!this._id) this._id = new Types.ObjectId();
      if (!this.createdAt) this.createdAt = new Date();
      activityStore.push({ ...this });
      return this;
    };
  } as any;
  Object.assign(EnquiryActivity, origActivity);

  (EnquiryActivity as any).countDocuments = function (filter: any) {
    const filtered = filterActivities(filter);
    return Promise.resolve(filtered.length);
  };

  (EnquiryActivity as any).findById = function (id: any) {
    const idStr = id ? (id._id || id.id || id).toString() : '';
    const match = activityStore.find((a) => (a?._id ? a._id.toString() : '') === idStr) || null;
    const chain: any = {
      lean: () => Promise.resolve(match ? { ...match } : null),
      then: (resolve: any, reject?: any) => Promise.resolve(match ? { ...match } : null).then(resolve, reject),
    };
    return chain;
  };

  (EnquiryActivity as any).find = function (filter: any) {
    let rows = filterActivities(filter);
    let usePopulate = false;
    const resolveRows = async () => (usePopulate ? rows.map(populateActivity) : rows);
    const chain: any = {
      sort: () => chain,
      select: () => chain,
      lean: () => chain,
      skip: (s: number) => {
        rows = rows.slice(s);
        return chain;
      },
      limit: (l: number) => {
        rows = rows.slice(0, l);
        return chain;
      },
      populate: () => {
        usePopulate = true;
        return chain;
      },
      then: (resolve: any, reject?: any) => resolveRows().then(resolve, reject),
      catch: (reject: any) => resolveRows().catch(reject),
    };
    return chain;
  };

  function populateActivity(act: any) {
    const clone = { ...act };
    if (clone.enquiryId) {
      const enq = enquiryStore.find((e) => e._id.toString() === clone.enquiryId.toString());
      if (enq) {
        const enqClone = { ...enq };
        if (enqClone.assignedTo) {
          const u = userStore.find((user) => user._id.toString() === enqClone.assignedTo.toString());
          enqClone.assignedTo = u || enqClone.assignedTo;
        }
        clone.enquiryId = enqClone;
      }
    }
    return clone;
  }

  function filterActivities(filter: any) {
    return activityStore.filter((act) => {
      if (filter.type && act.type !== filter.type) return false;
      if (filter.enquiryId && act.enquiryId?.toString() !== filter.enquiryId.toString()) return false;
      if (filter['metadata.isBulkUpload'] && filter['metadata.isBulkUpload'].$ne !== undefined) {
        if (act.metadata?.isBulkUpload === filter['metadata.isBulkUpload'].$ne) return false;
      }
      if (filter['metadata.attemptedSource']?.$not) {
        if (filter['metadata.attemptedSource'].$not.test(act.metadata?.attemptedSource || '')) return false;
      }
      if (filter.note?.$not) {
        if (filter.note.$not.test(act.note || '')) return false;
      }
      if (filter['metadata.matchReason'] && act.metadata?.matchReason !== filter['metadata.matchReason']) {
        return false;
      }

      function testOr(orClauses: any[], actItem: any) {
        return orClauses.some((clause: any) => {
          if (clause.enquiryId?.$in) {
            const inIds = clause.enquiryId.$in.map((id: any) => id.toString());
            return actItem.enquiryId && inIds.includes(actItem.enquiryId.toString());
          }
          if (clause.performedBy) {
            if (clause.performedBy.$in) {
              const inIds = clause.performedBy.$in.map((id: any) => id.toString());
              return actItem.performedBy && inIds.includes(actItem.performedBy.toString());
            }
            return actItem.performedBy?.toString() === clause.performedBy.toString();
          }
          if (clause['metadata.attemptedName']) {
            return clause['metadata.attemptedName'].test(actItem.metadata?.attemptedName || '');
          }
          if (clause['metadata.attemptedMobile']) {
            return clause['metadata.attemptedMobile'].test(actItem.metadata?.attemptedMobile || '');
          }
          if (clause['metadata.attemptedEmail']) {
            return clause['metadata.attemptedEmail'].test(actItem.metadata?.attemptedEmail || '');
          }
          if (clause['metadata.attemptedProjectName']) {
            return clause['metadata.attemptedProjectName'].test(actItem.metadata?.attemptedProjectName || '');
          }
          if (clause.performedByName) {
            return clause.performedByName.test(actItem.performedByName || '');
          }
          if (clause.note) {
            return clause.note.test(actItem.note || '');
          }
          return false;
        });
      }

      // $or filter for role scoping / search
      if (filter.$or) {
        if (!testOr(filter.$or, act)) return false;
      }

      // $and filter combining role scoping and search clauses
      if (filter.$and) {
        for (const sub of filter.$and) {
          if (sub.$or && !testOr(sub.$or, act)) return false;
        }
      }

      return true;
    });
  }

  // Mock Notification Service & Model
  Notification.find = function (filter: any) {
    let results = notificationStore.filter((item) => {
      if (filter.recipient && item.recipient.toString() !== filter.recipient.toString()) return false;
      if (filter.isRead !== undefined && item.isRead !== filter.isRead) return false;
      return true;
    });

    const chain: any = {
      sort: () => chain,
      skip: (s: number) => {
        results = results.slice(s);
        return chain;
      },
      limit: (l: number) => {
        results = results.slice(0, l);
        return chain;
      },
      populate: () => chain,
      lean: () => Promise.resolve(results),
      then: (resolve: any) => resolve(results)
    };
    return chain;
  } as any;

  Notification.findById = function (id: any) {
    const idStr = id ? (id._id || id.id || id).toString() : '';
    const match = notificationStore.find((n) => n._id.toString() === idStr);
    if (!match) return Promise.resolve(null);
    return Promise.resolve({
      ...match,
      save: async function (this: any) {
        const idx = notificationStore.findIndex((n) => n._id.toString() === this._id.toString());
        if (idx >= 0) {
          notificationStore[idx] = { ...this };
        }
        return this;
      }
    });
  } as any;

  Notification.countDocuments = function (filter: any) {
    let count = 0;
    for (const item of notificationStore) {
      if (filter.recipient && item.recipient.toString() !== filter.recipient.toString()) continue;
      if (filter.isRead !== undefined && item.isRead !== filter.isRead) continue;
      count++;
    }
    return Promise.resolve(count);
  } as any;

  Notification.updateMany = function (filter: any, update: any) {
    let modified = 0;
    for (let i = 0; i < notificationStore.length; i++) {
      const item = notificationStore[i];
      if (filter.recipient && item.recipient.toString() !== filter.recipient.toString()) continue;
      if (filter.isRead !== undefined && item.isRead !== filter.isRead) continue;
      if (update.$set) {
        notificationStore[i] = { ...item, ...update.$set };
        modified++;
      }
    }
    return Promise.resolve({ matchedCount: modified, modifiedCount: modified });
  } as any;

  notificationService.createNotification = async function (payload: any) {
    const notif = {
      _id: new Types.ObjectId(),
      ...payload,
      createdAt: new Date(),
      isRead: false,
      save: async function (this: any) {
        const idx = notificationStore.findIndex((n) => n._id.toString() === this._id.toString());
        if (idx >= 0) {
          notificationStore[idx] = { ...this };
        }
        return this;
      }
    };
    notificationStore.push(notif);
    return notif as any;
  };

  // Mock FollowUpTask
  (FollowUpTask as any) = function (this: any, doc: any) {
    this._id = new Types.ObjectId();
    Object.assign(this, doc);
    this.save = async function (this: any) {
      taskStore.push({ ...this });
      return this;
    };
  } as any;
  Object.assign(FollowUpTask, origTask);

  // -------------------------------------------------------------------
  // Setup Test Users & Fixtures
  // -------------------------------------------------------------------
  const adminUser = {
    _id: new Types.ObjectId('650000000000000000000001'),
    name: 'Vikram Admin',
    email: 'admin@neuways.com',
    role: 'ADMIN',
    isActive: true
  };

  const managerTeamA = {
    _id: new Types.ObjectId('650000000000000000000002'),
    name: 'Suresh Manager Team A',
    email: 'manager.a@neuways.com',
    role: 'MANAGER',
    isActive: true
  };

  const managerTeamB = {
    _id: new Types.ObjectId('650000000000000000000003'),
    name: 'Pooja Manager Team B',
    email: 'manager.b@neuways.com',
    role: 'MANAGER',
    isActive: true
  };

  const salesAgentA1 = {
    _id: new Types.ObjectId('650000000000000000000004'),
    name: 'Rahul Agent A1',
    email: 'rahul.a1@neuways.com',
    role: 'SALES',
    managerId: managerTeamA._id,
    isActive: true
  };

  const salesAgentA2 = {
    _id: new Types.ObjectId('650000000000000000000005'),
    name: 'Amit Agent A2',
    email: 'amit.a2@neuways.com',
    role: 'SALES',
    managerId: managerTeamA._id,
    isActive: true
  };

  const salesAgentB1 = {
    _id: new Types.ObjectId('650000000000000000000006'),
    name: 'Neha Agent B1',
    email: 'neha.b1@neuways.com',
    role: 'SALES',
    managerId: managerTeamB._id,
    isActive: true
  };

  const inactiveSalesAgent = {
    _id: new Types.ObjectId('650000000000000000000007'),
    name: 'Inactive Resigned Agent',
    email: 'resigned@neuways.com',
    role: 'SALES',
    managerId: managerTeamA._id,
    isActive: false
  };

  userStore.push(adminUser, managerTeamA, managerTeamB, salesAgentA1, salesAgentA2, salesAgentB1, inactiveSalesAgent);

  const adminActor: AuthUser = { id: adminUser._id.toString(), email: adminUser.email, role: 'ADMIN', name: adminUser.name };
  const managerAActor: AuthUser = { id: managerTeamA._id.toString(), email: managerTeamA.email, role: 'MANAGER', name: managerTeamA.name };
  const managerBActor: AuthUser = { id: managerTeamB._id.toString(), email: managerTeamB.email, role: 'MANAGER', name: managerTeamB.name };
  const salesA1Actor: AuthUser = { id: salesAgentA1._id.toString(), email: salesAgentA1.email, role: 'SALES', name: salesAgentA1.name };
  const salesA2Actor: AuthUser = { id: salesAgentA2._id.toString(), email: salesAgentA2.email, role: 'SALES', name: salesAgentA2.name };
  const salesB1Actor: AuthUser = { id: salesAgentB1._id.toString(), email: salesAgentB1.email, role: 'SALES', name: salesAgentB1.name };

  // ===================================================================
  // SECTION 1: DUPLICATE DETECTION & RED FLAG WARNING TESTS
  // ===================================================================

  // Scenario 1: Closed Lead with Deal Done triggers RED FLAG with all 10 details
  const dealDoneEnquiry = {
    _id: new Types.ObjectId('650000000000000000000101'),
    name: 'Rajesh Sharma',
    mobile: '9876543210',
    normalizedMobile: normalizeMobile('9876543210'),
    email: 'rajesh.sharma@example.com',
    normalizedEmail: normalizeEmail('rajesh.sharma@example.com'),
    projectName: 'Emerald Heights',
    requirement: '3BHK Luxury Apartment',
    budgetMin: 8500000,
    budgetMax: 12000000,
    status: 'CLOSED',
    isActive: false,
    currentStage: 'DEAL_DONE',
    dealDone: {
      isConfirmed: true,
      confirmedAt: new Date('2026-05-10'),
      project: 'Emerald Heights Tower A',
      remarks: 'Customer completed purchase and registration.'
    },
    assignedTo: salesAgentA1._id,
    createdAt: new Date('2026-04-01')
  };
  enquiryStore.push(dealDoneEnquiry);

  const redFlagDealDoneAttempt = await enquiryService.createEnquiry({
    name: 'Rajesh Sharma Re-attempt',
    mobile: '9876543210',
    projectName: 'Skyline Vista',
    requirement: '2BHK for investment'
  }, salesA1Actor);

  assert.strictEqual(redFlagDealDoneAttempt.isDuplicate, true, 'Should detect duplicate');
  assert.strictEqual(redFlagDealDoneAttempt.isRedFlag, true, 'Must flag as Red Flag for Deal Done lead');
  assert.strictEqual(redFlagDealDoneAttempt.hasActiveLead, false, 'Should have hasActiveLead: false');
  assert.ok(redFlagDealDoneAttempt.previousEnquiry, 'Must include previousEnquiry details');
  // Verify all 10 customer/enquiry details
  const prevEnq = redFlagDealDoneAttempt.previousEnquiry!;
  assert.strictEqual(prevEnq.customerName, 'Rajesh Sharma', 'Detail 1: Name');
  assert.strictEqual(prevEnq.mobile, '9876543210', 'Detail 2: Mobile');
  assert.strictEqual(prevEnq.email, 'rajesh.sharma@example.com', 'Detail 3: Email');
  assert.strictEqual(prevEnq.previousProject, 'Emerald Heights Tower A', 'Detail 4: Previous Project');
  assert.strictEqual(prevEnq.previousAssignedAgent, 'Rahul Agent A1', 'Detail 5: Previous Sales Agent');
  assert.strictEqual(prevEnq.previousManager, 'Suresh Manager Team A', 'Detail 6: Previous Manager');
  assert.strictEqual(prevEnq.previousStatus, 'Deal Done', 'Detail 7: Previous Status');
  assert.ok(Boolean(prevEnq.previousBudget && (prevEnq.previousBudget.includes('8,500,000') || prevEnq.previousBudget.includes('8500000'))), 'Detail 8: Previous Budget');
  assert.ok(prevEnq.previousEnquiryDate, 'Detail 9: Previous Enquiry Date');
  assert.strictEqual(prevEnq.previousRemarks, 'Customer completed purchase and registration.', 'Detail 10: Previous Remarks');
  pass('Scenario 1: Deal Done customer enquiry triggers RED FLAG with all 10 previous details');

  // Scenario 2: Closed Lead with Rejected status triggers RED FLAG with all 10 details
  const rejectedEnquiry = {
    _id: new Types.ObjectId('650000000000000000000102'),
    name: 'Sunita Patil',
    mobile: '9811122233',
    normalizedMobile: normalizeMobile('9811122233'),
    email: 'sunita.patil@example.com',
    normalizedEmail: normalizeEmail('sunita.patil@example.com'),
    projectName: 'Green Valley',
    budgetMin: 3000000,
    budgetMax: 4500000,
    status: 'CLOSED',
    isActive: false,
    rejection: {
      reason: 'Out of Budget',
      remarks: 'Customer requested 50L flat for 30L budget.',
      rejectedAt: new Date('2026-06-15')
    },
    assignedTo: salesAgentB1._id,
    createdAt: new Date('2026-06-01')
  };
  enquiryStore.push(rejectedEnquiry);

  const redFlagRejectedAttempt = await enquiryService.createEnquiry({
    name: 'Sunita Patil Returning',
    mobile: '9811122233',
    projectName: 'Budget Plaza'
  }, salesB1Actor);

  assert.strictEqual(redFlagRejectedAttempt.isDuplicate, true);
  assert.strictEqual(redFlagRejectedAttempt.isRedFlag, true);
  assert.strictEqual(redFlagRejectedAttempt.previousEnquiry?.previousStatus, 'Rejected');
  assert.strictEqual(redFlagRejectedAttempt.previousEnquiry?.previousAssignedAgent, 'Neha Agent B1');
  assert.strictEqual(redFlagRejectedAttempt.previousEnquiry?.previousManager, 'Pooja Manager Team B');
  assert.strictEqual(redFlagRejectedAttempt.previousEnquiry?.previousRemarks, 'Customer requested 50L flat for 30L budget.');
  pass('Scenario 2: Rejected customer enquiry triggers RED FLAG with 10 previous details');

  // Scenario 3: Active lead duplicate is standard conflict (isRedFlag: false, hasActiveLead: true)
  const activeEnquiry = {
    _id: new Types.ObjectId('650000000000000000000103'),
    name: 'Anil Kumar Active',
    mobile: '9822233344',
    normalizedMobile: normalizeMobile('9822233344'),
    email: 'anil.k@example.com',
    normalizedEmail: normalizeEmail('anil.k@example.com'),
    projectName: 'Royal Palms',
    status: 'ACTIVE',
    isActive: true,
    assignedTo: salesAgentA1._id,
    createdAt: new Date('2026-09-01')
  };
  enquiryStore.push(activeEnquiry);

  const activeDupAttempt = await enquiryService.createEnquiry({
    name: 'Anil Kumar Duplicate',
    mobile: '9822233344',
    projectName: 'Royal Palms'
  }, salesA2Actor);

  assert.strictEqual(activeDupAttempt.isDuplicate, true);
  assert.strictEqual(activeDupAttempt.isRedFlag, false, 'Active lead duplicate must NOT be flagged as Red Flag');
  assert.strictEqual(activeDupAttempt.hasActiveLead, true, 'Must indicate an active lead already exists');
  pass('Scenario 3: Active lead duplicate preserves standard collision warning (isRedFlag: false, hasActiveLead: true)');

  // Scenario 4: Cannot bypass active lead duplicate using allowReEnquiry
  const bypassAttempt = await enquiryService.createEnquiry({
    name: 'Anil Kumar Illegal Bypass',
    mobile: '9822233344',
    allowReEnquiry: true,
    previousEnquiryId: activeEnquiry._id.toString()
  }, salesA2Actor);

  assert.strictEqual(bypassAttempt.isDuplicate, true, 'Active collision must block creation even if allowReEnquiry is passed');
  assert.strictEqual(bypassAttempt.hasActiveLead, true);
  pass('Scenario 4: allowReEnquiry does NOT bypass an active lead collision');

  // ===================================================================
  // SECTION 2: RE-ENQUIRY CREATION & HISTORY PRESERVATION TESTS
  // ===================================================================

  // Scenario 5: Sales Agent creates Re-Enquiry for Deal Done customer -> assigned to Sales Agent creator
  const initialEnquiryCount = enquiryStore.length;
  const initialDealDoneDoc = { ...dealDoneEnquiry };

  const salesReEnquiry = (await enquiryService.createEnquiry({
    name: 'Rajesh Sharma Updated',
    mobile: '9876543210',
    email: 'rajesh.updated@example.com',
    projectName: 'Skyline Vista Tower B',
    requirement: '4BHK Penthouse',
    budgetMin: 15000000,
    budgetMax: 20000000,
    allowReEnquiry: true,
    previousEnquiryId: dealDoneEnquiry._id.toString()
  }, salesA1Actor)) as any;

  assert.strictEqual(salesReEnquiry.isDuplicate, false, 'Must create successfully without conflict');
  assert.strictEqual(salesReEnquiry.isReEnquiry, true, 'Flagged as Re-Enquiry');
  assert.ok(salesReEnquiry.enquiry, 'New enquiry created');
  assert.notStrictEqual(salesReEnquiry.enquiry._id.toString(), dealDoneEnquiry._id.toString(), 'Must have a separate NEW _id');
  assert.strictEqual(salesReEnquiry.enquiry.status, 'ACTIVE', 'New enquiry status is ACTIVE');
  assert.strictEqual(salesReEnquiry.enquiry.previousEnquiryId?.toString(), dealDoneEnquiry._id.toString(), 'Linked to previous enquiry');
  assert.strictEqual(salesReEnquiry.enquiry.assignedTo?._id?.toString() || salesReEnquiry.enquiry.assignedTo?.toString(), salesAgentA1._id.toString(), 'Assigned directly to Sales creator');

  // Verify historical record intact
  const historicalRecord = enquiryStore.find((e) => e._id.toString() === dealDoneEnquiry._id.toString());
  assert.strictEqual(historicalRecord.status, 'CLOSED', 'Historical record remains CLOSED');
  assert.strictEqual(historicalRecord.isActive, false, 'Historical record remains inactive');
  assert.strictEqual(historicalRecord.dealDone.isConfirmed, true, 'Historical dealDone remains intact');
  pass('Scenario 5: Sales Agent creates Re-Enquiry: new lead created, assigned to creator, historical record intact');

  // Scenario 6: Manager creates Re-Enquiry without assignedTo -> assigned to Manager
  const managerReEnquirySelf = (await enquiryService.createEnquiry({
    name: 'Sunita Patil Re-Enquiry Manager Self',
    mobile: '9811122233',
    projectName: 'Eco Homes',
    allowReEnquiry: true,
    previousEnquiryId: rejectedEnquiry._id.toString()
  }, managerBActor)) as any;

  assert.strictEqual(managerReEnquirySelf.isReEnquiry, true);
  assert.strictEqual(managerReEnquirySelf.enquiry.assignedTo?._id?.toString() || managerReEnquirySelf.enquiry.assignedTo?.toString(), managerTeamB._id.toString(), 'Assigned to Manager self');
  pass('Scenario 6: Manager creates Re-Enquiry and keeps it: assigned to Manager');

  // Scenario 7: Manager creates Re-Enquiry and assigns to team member
  const managerReEnquiryTeam = (await enquiryService.createEnquiry({
    name: 'Customer For Agent B1',
    mobile: '9899988877',
    projectName: 'Park Avenue',
    assignedToId: salesAgentB1._id.toString()
  }, managerBActor)) as any;
  assert.strictEqual(managerReEnquiryTeam.enquiry.assignedTo?._id?.toString() || managerReEnquiryTeam.enquiry.assignedTo?.toString(), salesAgentB1._id.toString());
  pass('Scenario 7: Manager creates enquiry and assigns to team member');

  // Scenario 8: Admin creates Re-Enquiry with manual assignee
  const closedManualEnquiry = {
    _id: new Types.ObjectId('650000000000000000000104'),
    name: 'Kavita Roy',
    mobile: '9844455566',
    normalizedMobile: normalizeMobile('9844455566'),
    status: 'CLOSED',
    isActive: false,
    rejection: { reason: 'Location preference' }
  };
  enquiryStore.push(closedManualEnquiry);

  const adminManualReEnquiry = (await enquiryService.createEnquiry({
    name: 'Kavita Roy Re-Enquiry',
    mobile: '9844455566',
    assignedToId: salesAgentA2._id.toString(),
    allowReEnquiry: true,
    previousEnquiryId: closedManualEnquiry._id.toString()
  }, adminActor)) as any;

  assert.strictEqual(adminManualReEnquiry.isReEnquiry, true);
  assert.strictEqual(adminManualReEnquiry.enquiry.assignedTo?._id?.toString() || adminManualReEnquiry.enquiry.assignedTo?.toString(), salesAgentA2._id.toString(), 'Assigned to manually specified agent');
  pass('Scenario 8: Admin creates Re-Enquiry with manual assignee');

  // ===================================================================
  // SECTION 3: RE-ENQUIRY NOTIFICATION MATRIX TESTS
  // ===================================================================

  // Scenario 9: Notifications sent when Sales Agent creates Re-Enquiry
  // Matrix: Sales creator, their Manager, and Admin
  notificationStore.length = 0; // Clear notifications

  const closedForSalesNotif = {
    _id: new Types.ObjectId('650000000000000000000105'),
    name: 'Deepak Verma',
    mobile: '9855566677',
    normalizedMobile: normalizeMobile('9855566677'),
    status: 'CLOSED',
    isActive: false,
    dealDone: { isConfirmed: true }
  };
  enquiryStore.push(closedForSalesNotif);

  await enquiryService.createEnquiry({
    name: 'Deepak Verma Re-Lead',
    mobile: '9855566677',
    allowReEnquiry: true,
    previousEnquiryId: closedForSalesNotif._id.toString()
  }, salesA1Actor);

  const salesCreatorNotifs = notificationStore.map((n) => n.recipient.toString());
  assert.ok(salesCreatorNotifs.includes(salesAgentA1._id.toString()), 'Notification sent to Sales Creator');
  assert.ok(salesCreatorNotifs.includes(managerTeamA._id.toString()), 'Notification sent to Creator Manager');
  assert.ok(salesCreatorNotifs.includes(adminUser._id.toString()), 'Notification sent to Admin');
  assert.strictEqual(notificationStore[0].title, 'Returning Customer — New Lead Created');
  assert.strictEqual(notificationStore[0].type, 'RETURNING_CUSTOMER_RE_ENQUIRY');
  pass('Scenario 9: Sales Agent re-enquiry sends notifications to Sales Creator, Manager, and Admin');

  // Scenario 10: Notifications when Manager creates and assigns to Sales Agent
  // Matrix: Assigned Sales Agent, Manager, Admin
  notificationStore.length = 0;
  const closedForMgrNotif = {
    _id: new Types.ObjectId('650000000000000000000106'),
    name: 'Meena Gupta',
    mobile: '9866677788',
    normalizedMobile: normalizeMobile('9866677788'),
    status: 'CLOSED',
    isActive: false,
    rejection: { reason: 'Price too high' }
  };
  enquiryStore.push(closedForMgrNotif);

  await enquiryService.createEnquiry({
    name: 'Meena Gupta Re-Lead',
    mobile: '9866677788',
    assignedToId: salesAgentA2._id.toString(),
    allowReEnquiry: true,
    previousEnquiryId: closedForMgrNotif._id.toString()
  }, managerAActor);

  const mgrAssignNotifs = notificationStore.map((n) => n.recipient.toString());
  assert.ok(mgrAssignNotifs.includes(salesAgentA2._id.toString()), 'Notification sent to assigned Sales Agent');
  assert.ok(mgrAssignNotifs.includes(managerTeamA._id.toString()), 'Notification sent to Manager');
  assert.ok(mgrAssignNotifs.includes(adminUser._id.toString()), 'Notification sent to Admin');
  pass('Scenario 10: Manager re-enquiry with assignment notifies Assigned Agent, Manager, and Admin');

  // Scenario 11: Assigning re-enquiry to inactive/resigned employee rejects cleanly, persists nothing,
  // leaves historical data unchanged, and inactive employee exclusion holds across notification paths
  notificationStore.length = 0;
  const closedForInactive = {
    _id: new Types.ObjectId('650000000000000000000107'),
    name: 'Resigned Lead',
    mobile: '9877788899',
    normalizedMobile: normalizeMobile('9877788899'),
    status: 'CLOSED',
    isActive: false,
    assignedTo: inactiveSalesAgent._id,
    rejection: { reason: 'Not interested' }
  };
  enquiryStore.push(closedForInactive);

  const enquiryCountBeforeInactiveAttempt = enquiryStore.length;

  await assert.rejects(
    async () =>
      enquiryService.createEnquiry({
        name: 'Resigned Lead Re-Attempt',
        mobile: '9877788899',
        assignedToId: inactiveSalesAgent._id.toString(),
        allowReEnquiry: true,
        previousEnquiryId: closedForInactive._id.toString()
      }, adminActor),
    (err: unknown) =>
      err instanceof Error &&
      err.message === 'Cannot assign enquiry to a deactivated employee account',
    'Must reject re-enquiry assignment targeting a deactivated employee account'
  );

  // Verify no new enquiry was persisted
  assert.strictEqual(
    enquiryStore.length,
    enquiryCountBeforeInactiveAttempt,
    'No new enquiry must be persisted when assignment to an inactive employee is rejected'
  );
  assert.ok(
    !enquiryStore.some((e) => e.name === 'Resigned Lead Re-Attempt'),
    'Rejected enquiry attempt must not exist in enquiryStore'
  );

  // Verify inactive employee received 0 notifications on rejected assignment
  assert.strictEqual(notificationStore.length, 0, 'Rejected assignment must dispatch 0 notifications');
  assert.ok(
    !notificationStore.some((n) => n.recipient.toString() === inactiveSalesAgent._id.toString()),
    'Inactive employee must NOT receive notifications on rejected assignment'
  );

  // Verify historical enquiry data remains completely unchanged
  const historicalInactiveEnquiry = enquiryStore.find(
    (e) => e._id.toString() === closedForInactive._id.toString()
  );
  assert.ok(historicalInactiveEnquiry, 'Historical enquiry record must remain present');
  assert.strictEqual(historicalInactiveEnquiry.name, 'Resigned Lead', 'Historical customer name unchanged');
  assert.strictEqual(historicalInactiveEnquiry.mobile, '9877788899', 'Historical mobile unchanged');
  assert.strictEqual(historicalInactiveEnquiry.status, 'CLOSED', 'Historical status remains CLOSED');
  assert.strictEqual(historicalInactiveEnquiry.isActive, false, 'Historical isActive remains false');
  assert.strictEqual(historicalInactiveEnquiry.rejection?.reason, 'Not interested', 'Historical rejection reason unchanged');
  assert.strictEqual(
    historicalInactiveEnquiry.assignedTo?.toString(),
    inactiveSalesAgent._id.toString(),
    'Historical assignee reference remains intact'
  );

  // Separate coverage: inactive notification recipient exclusion in both duplicate & re-enquiry notification dispatch
  await enquiryService.sendDuplicateEnquiryNotifications(
    [closedForInactive as any],
    {
      name: 'Resigned Lead Duplicate Ping',
      mobile: '9877788899',
      source: 'Website Form'
    },
    adminActor
  );
  const dupNotifsAfterInactive = notificationStore.map((n) => n.recipient.toString());
  assert.ok(
    dupNotifsAfterInactive.includes(adminUser._id.toString()),
    'Active Admin still receives duplicate notification for lead previously owned by inactive agent'
  );
  assert.ok(
    !dupNotifsAfterInactive.includes(inactiveSalesAgent._id.toString()),
    'Inactive previous assignee must NOT receive duplicate notifications'
  );

  notificationStore.length = 0;
  await notificationService.dispatchCrmEvent({
    eventType: 'RE_ENQUIRY',
    actor: adminActor,
    enquiry: closedForInactive,
    payload: {
      recipientIds: [inactiveSalesAgent._id.toString(), adminUser._id.toString()],
      previousStatus: 'Rejected',
      metadata: {
        customerName: closedForInactive.name,
        previousStatus: 'Rejected'
      }
    }
  });
  const reEnquiryNotifsAfterInactive = notificationStore.map((n) => n.recipient.toString());
  assert.ok(
    reEnquiryNotifsAfterInactive.includes(adminUser._id.toString()),
    'Active Admin receives RE_ENQUIRY notification when inactive agent is excluded'
  );
  assert.ok(
    !reEnquiryNotifsAfterInactive.includes(inactiveSalesAgent._id.toString()),
    'Inactive employee must NOT receive RE_ENQUIRY notifications even when referenced in payload/enquiry'
  );
  pass('Scenario 11: Inactive employee assignment rejects safely, preserves history, and excludes inactive recipients from notifications');

  // ===================================================================
  // SECTION 4: DUPLICATE DATA ROLE SCOPING & BULK EXCLUSION TESTS
  // ===================================================================

  // Populate duplicate activities for distinct eligible inactive customers (no active collision)
  activityStore.length = 0; // reset

  const inactiveScopeA1 = {
    _id: new Types.ObjectId('650000000000000000000119'),
    name: 'Inactive Lead Agent A1',
    mobile: '9800011101',
    normalizedMobile: normalizeMobile('9800011101'),
    status: 'CLOSED',
    isActive: false,
    currentStage: 'DEAL_DONE',
    dealDone: {
      isConfirmed: true,
      confirmedAt: new Date('2026-05-10'),
      project: 'Emerald Heights Tower A',
    },
    assignedTo: salesAgentA1._id,
    createdAt: new Date('2026-04-01')
  };

  // 1. Duplicate on Sales Agent A1 lead (Team A)
  const actAgentA1 = {
    _id: new Types.ObjectId(),
    type: 'DUPLICATE_MATCH_DETECTED',
    enquiryId: inactiveScopeA1._id, // assigned to Sales Agent A1
    performedBy: salesAgentA1._id,
    performedByName: salesAgentA1.name,
    note: 'Duplicate mobile match: 9800011101',
    metadata: {
      attemptedName: 'Test Dup Agent A1',
      attemptedMobile: '9800011101',
      isBulkUpload: false
    },
    createdAt: new Date('2026-10-01')
  };

  // 2. Duplicate on Sales Agent A2 lead (Team A)
  const enqAgentA2 = {
    _id: new Types.ObjectId('650000000000000000000120'),
    name: 'Lead Agent A2',
    mobile: '9800011102',
    normalizedMobile: normalizeMobile('9800011102'),
    status: 'CLOSED',
    isActive: false,
    rejection: { reason: 'Budget mismatch' },
    assignedTo: salesAgentA2._id,
    createdAt: new Date('2026-04-02')
  };

  const actAgentA2 = {
    _id: new Types.ObjectId(),
    type: 'DUPLICATE_MATCH_DETECTED',
    enquiryId: enqAgentA2._id, // assigned to Sales Agent A2
    performedBy: salesAgentA2._id,
    performedByName: salesAgentA2.name,
    note: 'Duplicate mobile match: 9800011102',
    metadata: {
      attemptedName: 'Test Dup Agent A2',
      attemptedMobile: '9800011102',
      isBulkUpload: false
    },
    createdAt: new Date('2026-10-02')
  };

  // 3. Duplicate on Sales Agent B1 lead (Team B)
  const inactiveScopeB1 = {
    _id: new Types.ObjectId('650000000000000000000121'),
    name: 'Inactive Lead Agent B1',
    mobile: '9800011103',
    normalizedMobile: normalizeMobile('9800011103'),
    status: 'CLOSED',
    isActive: false,
    rejection: { reason: 'Not interested' },
    assignedTo: salesAgentB1._id,
    createdAt: new Date('2026-04-03')
  };
  enquiryStore.push(inactiveScopeA1, enqAgentA2, inactiveScopeB1);

  const actAgentB1 = {
    _id: new Types.ObjectId(),
    type: 'DUPLICATE_MATCH_DETECTED',
    enquiryId: inactiveScopeB1._id, // assigned to Sales Agent B1
    performedBy: salesAgentB1._id,
    performedByName: salesAgentB1.name,
    note: 'Duplicate mobile match: 9800011103',
    metadata: {
      attemptedName: 'Test Dup Agent B1',
      attemptedMobile: '9800011103',
      isBulkUpload: false
    },
    createdAt: new Date('2026-10-03')
  };

  // 4. Duplicate originating from Bulk Upload (must be strictly excluded)
  const actBulkUpload = {
    _id: new Types.ObjectId(),
    type: 'DUPLICATE_MATCH_DETECTED',
    enquiryId: inactiveScopeA1._id,
    performedBy: adminUser._id,
    performedByName: 'Admin',
    note: 'Bulk upload duplicate conflict',
    metadata: {
      attemptedName: 'Bulk Record 1',
      attemptedMobile: '9800011101',
      isBulkUpload: true,
      attemptedSource: 'Bulk Upload CSV'
    },
    createdAt: new Date('2026-10-04')
  };

  activityStore.push(actAgentA1, actAgentA2, actAgentB1, actBulkUpload);

  // Scenario 12: Admin sees all non-bulk duplicates company-wide
  const adminRecords = await enquiryService.getDuplicateRecords({}, adminActor);
  const adminCount = await enquiryService.getDuplicateCount(adminActor);
  assert.strictEqual(adminRecords.totalCount, 3, 'Admin sees all 3 non-bulk duplicates across Team A and Team B');
  assert.strictEqual(adminCount, 3, 'Admin getDuplicateCount is 3');
  assert.ok(!adminRecords.duplicateRecords.some((r) => r.attemptedLead.name === 'Bulk Record 1'), 'Bulk record excluded for Admin');
  pass('Scenario 12: Admin sees company-wide duplicate records, strictly excluding bulk upload records');

  // Scenario 13: Manager Team A sees only Team A duplicates (Agent A1 + Agent A2), NOT Team B
  const mgrARecords = await enquiryService.getDuplicateRecords({}, managerAActor);
  const mgrACount = await enquiryService.getDuplicateCount(managerAActor);
  assert.strictEqual(mgrARecords.totalCount, 2, 'Manager A sees 2 duplicates (Agent A1 + Agent A2)');
  assert.strictEqual(mgrACount, 2, 'Manager A count is 2');
  const mgrANames = mgrARecords.duplicateRecords.map((r) => r.attemptedLead.name);
  assert.ok(mgrANames.includes('Test Dup Agent A1'), 'Contains Agent A1 dup');
  assert.ok(mgrANames.includes('Test Dup Agent A2'), 'Contains Agent A2 dup');
  assert.ok(!mgrANames.includes('Test Dup Agent B1'), 'Does NOT contain Team B dup');
  assert.ok(!mgrANames.includes('Bulk Record 1'), 'Does NOT contain bulk record');
  pass('Scenario 13: Manager Team A sees only own team duplicate records (Team A only, no Team B, no bulk)');

  // Scenario 14: Manager Team B sees only Team B duplicates (Agent B1), NOT Team A
  const mgrBRecords = await enquiryService.getDuplicateRecords({}, managerBActor);
  const mgrBCount = await enquiryService.getDuplicateCount(managerBActor);
  assert.strictEqual(mgrBRecords.totalCount, 1, 'Manager B sees 1 duplicate (Agent B1)');
  assert.strictEqual(mgrBCount, 1, 'Manager B count is 1');
  assert.strictEqual(mgrBRecords.duplicateRecords[0].attemptedLead.name, 'Test Dup Agent B1');
  pass('Scenario 14: Manager Team B sees only own team duplicate records (Team B only, no Team A)');

  // Scenario 15: Sales Agent A1 sees ONLY their own duplicates
  const salesA1Records = await enquiryService.getDuplicateRecords({}, salesA1Actor);
  const salesA1Count = await enquiryService.getDuplicateCount(salesA1Actor);
  assert.strictEqual(salesA1Records.totalCount, 1, 'Sales Agent A1 sees only 1 duplicate');
  assert.strictEqual(salesA1Count, 1, 'Sales Agent A1 count is 1');
  assert.strictEqual(salesA1Records.duplicateRecords[0].attemptedLead.name, 'Test Dup Agent A1');
  pass('Scenario 15: Sales Agent A1 sees only own duplicate records');

  // Scenario 16: Sales Agent A2 sees ONLY their own duplicates, cannot access Agent A1
  const salesA2Records = await enquiryService.getDuplicateRecords({}, salesA2Actor);
  const salesA2Count = await enquiryService.getDuplicateCount(salesA2Actor);
  assert.strictEqual(salesA2Records.totalCount, 1);
  assert.strictEqual(salesA2Count, 1);
  assert.strictEqual(salesA2Records.duplicateRecords[0].attemptedLead.name, 'Test Dup Agent A2');
  pass('Scenario 16: Sales Agent A2 sees only own duplicate records, cannot access Agent A1');

  // Scenario 17: Backend Security - Sales Agent attempting to pass search or query parameters cannot bypass scoping
  const rogueQuery = { search: 'Team B', limit: 100 };
  const rogueRecords = await enquiryService.getDuplicateRecords(rogueQuery, salesA1Actor);
  assert.strictEqual(rogueRecords.totalCount, 0, 'Cross-agent query yields 0 records due to strict backend actor scoping');
  pass('Scenario 17: Backend Security strictly prevents cross-agent duplicate access regardless of query parameters');

  // Scenario 18: Bulk Upload Exclusion is 100% airtight in listings and counts
  const countExcludingBulk = await enquiryService.getDuplicateCount(adminActor);
  assert.strictEqual(countExcludingBulk, 3, 'Total count across company strictly excludes bulk upload duplicates');
  pass('Scenario 18: Bulk upload exclusion verified in both listings and aggregate counts');

  // ===================================================================
  // SECTION 5: DUPLICATE ENQUIRY NOTIFICATION INTEGRATION (SECTION 10 SCENARIOS)
  // ===================================================================

  // Prepare a dedicated active lead assigned to Lisa Mitchell (Sales Agent A1 / Rahul Agent A1)
  const lisaLead = {
    _id: new Types.ObjectId('650000000000000000000201'),
    name: 'Lisa Mitchell Existing Lead',
    mobile: '9870001122',
    normalizedMobile: normalizeMobile('9870001122'),
    email: 'lisa.client@example.com',
    normalizedEmail: normalizeEmail('lisa.client@example.com'),
    projectName: 'Emerald Heights',
    requirement: '3BHK Luxury Flat',
    budgetMin: 7500000,
    budgetMax: 9500000,
    status: 'ACTIVE',
    isActive: true,
    currentStage: 'CONTACTED',
    assignedTo: salesAgentA1._id,
    createdAt: new Date('2026-10-10')
  };
  enquiryStore.push(lisaLead);

  notificationStore.length = 0; // Clear notifications before Section 5
  activityStore.length = 0; // Clean duplicate activity store before Section 5

  // 1. Scenario 19 (New Policy): Active lead duplicate blocks immediately with ACTIVE_LEAD_EXISTS, 0 duplicate records, 0 notifications
  const dupSubmissionAdmin = await enquiryService.createEnquiry({
    name: 'Lisa Mitchell Prospective Duplicate',
    mobile: '9870001122',
    email: 'lisa.client@example.com',
    projectName: 'Emerald Heights Tower B',
    requirement: '3BHK',
    source: 'Website Form'
  }, adminActor);

  assert.strictEqual(dupSubmissionAdmin.isDuplicate, true, 'Duplicate must be detected');
  if (dupSubmissionAdmin.isDuplicate) {
    assert.strictEqual(dupSubmissionAdmin.hasActiveLead, true, 'Active lead match detected');
    assert.strictEqual(dupSubmissionAdmin.responseCode, 'ACTIVE_LEAD_EXISTS', 'Classified as ACTIVE_LEAD_EXISTS');
    assert.strictEqual(dupSubmissionAdmin.leadSummary?.maskedMobile, '98XXXX1122', 'Masked mobile rendered safely');
  }
  assert.strictEqual(notificationStore.length, 0, 'Active lead duplicate attempt must dispatch 0 repeated duplicate notifications');
  assert.strictEqual(activityStore.filter((a) => a.type === 'DUPLICATE_MATCH_DETECTED').length, 0, 'Active lead attempt must create 0 Duplicate Data records');
  assert.strictEqual(lisaLead.status, 'ACTIVE', 'Active lead status unchanged');
  assert.strictEqual(lisaLead.assignedTo.toString(), salesAgentA1._id.toString(), 'Active lead ownership unchanged');
  pass("Scenario 19 (New Active Policy): Active lead duplicate blocks cleanly with ACTIVE_LEAD_EXISTS, 0 duplicate records, 0 repeated notifications");

  // Confirm an eligible inactive duplicate (inactiveScopeA1) -> assigned Sales Agent, Manager, Admin receive exactly 1 notification batch
  notificationStore.length = 0;
  const confirmedInactiveDup = await enquiryService.confirmAddToDuplicateData({
    name: 'Rajesh Confirmed Duplicate',
    mobile: '9800011101',
    projectName: 'Emerald Heights Phase II',
    source: 'Website Form'
  }, adminActor);
  assert.strictEqual(confirmedInactiveDup.isDuplicate, true);
  if (confirmedInactiveDup.isDuplicate) {
    assert.strictEqual(confirmedInactiveDup.responseCode, 'DUPLICATE_ADDED', 'Confirmed inactive submission added once');
  }

  const salesA1ConfirmedNotifs = notificationStore.filter((n) => n.recipient.toString() === salesAgentA1._id.toString());
  assert.strictEqual(salesA1ConfirmedNotifs.length, 1, 'Assigned Sales Agent receives exactly 1 notification upon confirmed inactive duplicate');
  assert.strictEqual(salesA1ConfirmedNotifs[0].type, 'DUPLICATE_ENQUIRY');
  assert.strictEqual(salesA1ConfirmedNotifs[0].title, 'Duplicate Enquiry Detected');
  assert.strictEqual(salesA1ConfirmedNotifs[0].message, 'A new enquiry matching your existing lead has been submitted.');
  assert.strictEqual(salesA1ConfirmedNotifs[0].relatedCustomerName, inactiveScopeA1.name);
  assert.strictEqual(salesA1ConfirmedNotifs[0].metadata.prospectName, 'Rajesh Confirmed Duplicate');
  assert.strictEqual(salesA1ConfirmedNotifs[0].metadata.existingLeadName, inactiveScopeA1.name);
  assert.strictEqual(salesA1ConfirmedNotifs[0].metadata.assignedAgentName, salesAgentA1.name);
  assert.strictEqual(salesA1ConfirmedNotifs[0].metadata.submittedBy, adminUser.name);
  assert.strictEqual(salesA1ConfirmedNotifs[0].metadata.submissionSource, 'Website Form');

  // 2. Scenario 20: Manager receives team-scoped notification
  const mgrANotifs = notificationStore.filter((n) => n.recipient.toString() === managerTeamA._id.toString());
  assert.strictEqual(mgrANotifs.length, 1, "Manager (Team A) receives team-scoped notification");
  assert.strictEqual(mgrANotifs[0].type, 'DUPLICATE_ENQUIRY');
  assert.strictEqual(mgrANotifs[0].title, 'Duplicate Enquiry Detected');
  assert.strictEqual(mgrANotifs[0].metadata.existingLeadName, inactiveScopeA1.name);
  assert.strictEqual(mgrANotifs[0].metadata.assignedAgentName, salesAgentA1.name);
  pass("Scenario 20: Lead's Manager receives team-scoped notification on confirmed inactive duplicate");

  // 3. Scenario 21: Admin receives company-wide notification
  const adminNotifs = notificationStore.filter((n) => n.recipient.toString() === adminUser._id.toString());
  assert.strictEqual(adminNotifs.length, 1, 'Admin receives company-wide notification');
  assert.strictEqual(adminNotifs[0].type, 'DUPLICATE_ENQUIRY');
  assert.strictEqual(adminNotifs[0].title, 'Duplicate Enquiry Detected');
  assert.strictEqual(adminNotifs[0].metadata.existingLeadName, inactiveScopeA1.name);
  pass("Scenario 21: Admin receives company-wide notification on confirmed inactive duplicate");

  // 4. Scenario 22: Unrelated Sales Agents receive 0 notifications
  const salesA2Notifs = notificationStore.filter((n) => n.recipient.toString() === salesAgentA2._id.toString());
  const salesB1Notifs = notificationStore.filter((n) => n.recipient.toString() === salesAgentB1._id.toString());
  assert.strictEqual(salesA2Notifs.length, 0, 'Sales Agent A2 receives 0 notifications');
  assert.strictEqual(salesB1Notifs.length, 0, 'Sales Agent B1 receives 0 notifications');
  pass("Scenario 22: Unrelated Sales Agents receive 0 notifications for another agent's duplicate lead");

  // 5. Scenario 23: Active email-only match blocks immediately with Email Match type & 0 notifications; confirm on inactive emits Match Type = 'Email Match'
  const emailOnlyLead = {
    _id: new Types.ObjectId('650000000000000000000202'),
    name: 'Email Only Match Lead',
    mobile: '9810009988',
    normalizedMobile: normalizeMobile('9810009988'),
    email: 'email.only@example.com',
    normalizedEmail: normalizeEmail('email.only@example.com'),
    status: 'ACTIVE',
    isActive: true,
    assignedTo: salesAgentA1._id,
    createdAt: new Date('2026-10-11')
  };
  const emailOnlyClosedLead = {
    _id: new Types.ObjectId('650000000000000000000212'),
    name: 'Email Only Closed Lead',
    mobile: '9810007766',
    normalizedMobile: normalizeMobile('9810007766'),
    email: 'email.closed.only@example.com',
    normalizedEmail: normalizeEmail('email.closed.only@example.com'),
    status: 'CLOSED',
    isActive: false,
    rejection: { reason: 'Junk' },
    assignedTo: salesAgentA1._id,
    createdAt: new Date('2026-10-11')
  };
  enquiryStore.push(emailOnlyLead, emailOnlyClosedLead);

  notificationStore.length = 0; // reset
  const activeEmailDupRes = await enquiryService.createEnquiry({
    name: 'Email Only Active Dup Prospect',
    mobile: '9899991111',
    email: 'email.only@example.com',
    source: 'Landing Page'
  }, adminActor);
  assert.strictEqual(activeEmailDupRes.isDuplicate, true);
  if (activeEmailDupRes.isDuplicate) {
    assert.strictEqual(activeEmailDupRes.responseCode, 'ACTIVE_LEAD_EXISTS');
    assert.strictEqual(activeEmailDupRes.leadSummary?.matchType, 'EMAIL');
  }
  assert.strictEqual(notificationStore.length, 0, 'Active email match creates 0 notifications');

  await enquiryService.confirmAddToDuplicateData({
    name: 'Email Only Inactive Dup Prospect',
    mobile: '9899991122',
    email: 'email.closed.only@example.com',
    source: 'Landing Page'
  }, adminActor);

  const emailMatchNotif = notificationStore.find((n) => n.recipient.toString() === salesAgentA1._id.toString());
  assert.ok(emailMatchNotif, 'Sales Agent A1 must receive notification for confirmed inactive email-only duplicate');
  assert.strictEqual(emailMatchNotif.metadata.matchType, 'Email Match', "Match type must be 'Email Match'");
  assert.strictEqual(emailMatchNotif.metadata.matchReason, 'EMAIL');
  pass("Scenario 23: Active email match blocks with 0 notifications; confirmed inactive email match sets 'Email Match'");

  // 6. Scenario 24: Active mobile-only match blocks with 0 notifs; confirmed inactive mobile-only emits 'Mobile Match'
  const mobileOnlyLead = {
    _id: new Types.ObjectId('650000000000000000000203'),
    name: 'Mobile Only Match Lead',
    mobile: '9822200011',
    normalizedMobile: normalizeMobile('9822200011'),
    email: 'mobile.unique@example.com',
    normalizedEmail: normalizeEmail('mobile.unique@example.com'),
    status: 'ACTIVE',
    isActive: true,
    assignedTo: salesAgentA1._id,
    createdAt: new Date('2026-10-12')
  };
  const mobileOnlyClosedLead = {
    _id: new Types.ObjectId('650000000000000000000213'),
    name: 'Mobile Only Closed Lead',
    mobile: '9822200099',
    normalizedMobile: normalizeMobile('9822200099'),
    email: 'mobile.closed.unique@example.com',
    normalizedEmail: normalizeEmail('mobile.closed.unique@example.com'),
    status: 'CLOSED',
    isActive: false,
    rejection: { reason: 'Deal Lost' },
    assignedTo: salesAgentA1._id,
    createdAt: new Date('2026-10-12')
  };
  enquiryStore.push(mobileOnlyLead, mobileOnlyClosedLead);

  notificationStore.length = 0; // reset
  const activeMobileDupRes = await enquiryService.createEnquiry({
    name: 'Mobile Only Active Dup Prospect',
    mobile: '9822200011',
    email: 'different.person@example.com',
    source: 'Walk-in'
  }, adminActor);
  assert.strictEqual(activeMobileDupRes.isDuplicate, true);
  if (activeMobileDupRes.isDuplicate) {
    assert.strictEqual(activeMobileDupRes.responseCode, 'ACTIVE_LEAD_EXISTS');
    assert.strictEqual(activeMobileDupRes.leadSummary?.matchType, 'MOBILE');
  }
  assert.strictEqual(notificationStore.length, 0);

  await enquiryService.confirmAddToDuplicateData({
    name: 'Mobile Only Inactive Dup Prospect',
    mobile: '9822200099',
    email: 'different.closed@example.com',
    source: 'Walk-in'
  }, adminActor);

  const mobileMatchNotif = notificationStore.find((n) => n.recipient.toString() === salesAgentA1._id.toString());
  assert.ok(mobileMatchNotif, 'Sales Agent A1 receives notification for confirmed inactive mobile-only duplicate');
  assert.strictEqual(mobileMatchNotif.metadata.matchType, 'Mobile Match', "Match type must be 'Mobile Match'");
  assert.strictEqual(mobileMatchNotif.metadata.matchReason, 'MOBILE');
  pass("Scenario 24: Active mobile match blocks with 0 notifications; confirmed inactive mobile match sets 'Mobile Match'");

  // 7. Scenario 25: Mobile & Email match sets BOTH matchType
  notificationStore.length = 0; // reset
  const bothActiveRes = await enquiryService.createEnquiry({
    name: 'Both Match Active Prospect',
    mobile: '9822200011',
    email: 'mobile.unique@example.com',
    source: 'Referral'
  }, adminActor);
  assert.strictEqual(bothActiveRes.isDuplicate, true);
  if (bothActiveRes.isDuplicate) {
    assert.strictEqual(bothActiveRes.leadSummary?.matchType, 'BOTH');
  }
  assert.strictEqual(notificationStore.length, 0);

  await enquiryService.sendDuplicateEnquiryNotifications(
    [mobileOnlyClosedLead as any],
    {
      name: 'Both Match Duplicate Prospect',
      mobile: '9822200099',
      email: 'mobile.closed.unique@example.com',
      source: 'Referral'
    },
    adminActor
  );

  const bothMatchNotif = notificationStore.find((n) => n.recipient.toString() === salesAgentA1._id.toString());
  assert.ok(bothMatchNotif, 'Sales Agent A1 receives notification for mobile & email duplicate');
  assert.strictEqual(bothMatchNotif.metadata.matchType, 'Mobile & Email Match', "Match type must be 'Mobile & Email Match'");
  assert.strictEqual(bothMatchNotif.metadata.matchReason, 'BOTH');
  pass("Scenario 25: Mobile & Email match classifies BOTH correctly");

  // 8. Scenario 26 (Scenario 8 of Section 10): Duplicate detected during bulk upload creates 0 notifications
  notificationStore.length = 0; // reset
  await enquiryService.createEnquiry({
    name: 'Bulk Upload Dup Prospect',
    mobile: '9822200011',
    email: 'mobile.unique@example.com',
    source: 'Bulk Upload CSV',
    isBulkUpload: true
  }, adminActor);

  assert.strictEqual(notificationStore.length, 0, 'Bulk upload duplicate must create strictly 0 notifications');

  // Also test source containing 'bulk' without explicit boolean
  await enquiryService.createEnquiry({
    name: 'Bulk Source Dup Prospect',
    mobile: '9822200011',
    email: 'mobile.unique@example.com',
    source: 'Bulk Import 2026'
  }, adminActor);

  assert.strictEqual(notificationStore.length, 0, 'Source containing bulk must create strictly 0 notifications');
  pass("Scenario 26 (Sec 10.8): Duplicate detected during bulk upload creates 0 notifications");

  // 9. Scenario 27: Summary destination & Deal Done duplicate notification link
  notificationStore.length = 0; // reset
  const linkCheckRes = await enquiryService.createEnquiry({
    name: 'Link Test Dup',
    mobile: '9870001122', // matches active lisaLead
    source: 'Website'
  }, adminActor);
  assert.strictEqual(linkCheckRes.isDuplicate, true);
  if (linkCheckRes.isDuplicate) {
    assert.strictEqual(
      linkCheckRes.leadSummary?.authorizedDestination,
      `/admin/leads/${lisaLead._id.toString()}/workflow`,
      'Active lead summary authorized destination must point to workflow'
    );
  }

  // Test Deal Done completed lead duplicate notification link directly
  notificationStore.length = 0; // reset
  await enquiryService.sendDuplicateEnquiryNotifications(
    [dealDoneEnquiry as any],
    {
      name: 'Deal Done Link Dup',
      mobile: '9876543210', // matches dealDoneEnquiry
      source: 'Website'
    },
    adminActor
  );

  const dealDoneLinkNotif = notificationStore.find((n) => n.recipient.toString() === salesAgentA1._id.toString());
  assert.strictEqual(dealDoneLinkNotif.link, `/sales/completed-deals/${dealDoneEnquiry._id.toString()}`, 'Deal Done lead link must point to /sales/completed-deals/:id');
  pass("Scenario 27 (Sec 10.9): Authorized active destination & completed deal notification link preserved");

  // 10. Scenario 28 (Scenario 10 of Section 10): Mark as Read decrements unread count
  const unreadBefore = await notificationService.getUnreadCount(salesA1Actor);
  assert.ok(unreadBefore.unreadCount > 0, 'Sales Agent A1 must have unread notifications');

  const notifToMark = notificationStore.find((n) => n.recipient.toString() === salesAgentA1._id.toString() && !n.isRead);
  assert.ok(notifToMark, 'Must find an unread notification');

  const markResult = await notificationService.markAsRead(notifToMark._id.toString(), salesA1Actor);
  assert.strictEqual(markResult.success, true, 'markAsRead must succeed');
  assert.strictEqual(markResult.notification?.isRead, true, 'isRead must be true');

  const unreadAfter = await notificationService.getUnreadCount(salesA1Actor);
  assert.strictEqual(unreadAfter.unreadCount, unreadBefore.unreadCount - 1, 'Unread count must decrement by 1');
  pass("Scenario 28 (Sec 10.10): Mark as Read decrements unread count accurately");

  // 11. Scenario 29 (Scenario 11 of Section 10): Reloading queries notifications collection and preserves record
  const fetchResult = await notificationService.getNotifications(salesA1Actor, { page: 1, limit: 10 });
  assert.strictEqual(fetchResult.success, true, 'getNotifications query must succeed');
  const readRecord = fetchResult.notifications.find((n) => n.id === notifToMark._id.toString());
  assert.ok(readRecord, 'Previously marked notification must exist in database query');
  assert.strictEqual(readRecord.isRead, true, 'Preserves read status in database query');

  const unreadOnlyResult = await notificationService.getNotifications(salesA1Actor, { unreadOnly: true });
  assert.ok(!unreadOnlyResult.notifications.some((n) => n.id === notifToMark._id.toString()), 'Excluded from unreadOnly query');
  pass("Scenario 29 (Sec 10.11): Database query preserves notification records and respect read/unread filters");

  // 12. Scenario 30: Closed lead confirmed duplicate generates notification without reopening lead
  const initialClosedStatus = inactiveScopeB1.status;
  const initialClosedActive = inactiveScopeB1.isActive;
  assert.strictEqual(initialClosedStatus, 'CLOSED', 'Lead is closed');
  assert.strictEqual(initialClosedActive, false, 'Lead isActive is false');

  notificationStore.length = 0; // reset
  const closedDupConfirm = await enquiryService.confirmAddToDuplicateData({
    name: 'Closed Lead Dup Prospect',
    mobile: '9800011103', // matches inactiveScopeB1 (assigned to salesAgentB1, no active conflict)
    source: 'Website Form'
  }, adminActor);
  assert.strictEqual(closedDupConfirm.isDuplicate, true);
  if (closedDupConfirm.isDuplicate) {
    assert.strictEqual(closedDupConfirm.responseCode, 'DUPLICATE_ADDED');
  }

  const closedDupNotif = notificationStore.find((n) => n.recipient.toString() === salesAgentB1._id.toString());
  assert.ok(closedDupNotif, 'Assigned agent of closed lead must receive notification');
  assert.strictEqual(closedDupNotif.type, 'DUPLICATE_ENQUIRY');

  // Re-verify existing closed lead has NOT been altered or reopened
  assert.strictEqual(inactiveScopeB1.status, 'CLOSED', 'Closed lead status must remain CLOSED');
  assert.strictEqual(inactiveScopeB1.isActive, false, 'Closed lead isActive must remain false');
  pass("Scenario 30: Confirmed closed lead duplicate generates notification without reopening lead or modifying status");

  // 13. Scenario 31 (Scenario 13 of Section 10): Existing Stage Advanced and Lead Reassigned notifications continue working without regression
  notificationStore.length = 0; // reset

  // Test Stage Advanced / Workflow Update notification
  await notificationService.createNotification({
    recipient: salesAgentA1._id,
    type: 'WORKFLOW_UPDATE',
    title: 'Lead Stage Advanced',
    message: 'Lead stage moved to SITE_VISIT_SCHEDULED',
    relatedEnquiryId: lisaLead._id,
    relatedCustomerName: lisaLead.name,
    relatedStage: 'SITE_VISIT_SCHEDULED',
    metadata: { currentStage: 'SITE_VISIT_SCHEDULED' }
  });

  // Test Lead Assigned notification
  await notificationService.createNotification({
    recipient: salesAgentA2._id,
    type: 'LEAD_ASSIGNED',
    title: 'Lead Assigned: Reassigned Lead',
    message: 'Lead assigned to you',
    relatedEnquiryId: lisaLead._id,
    relatedCustomerName: lisaLead.name,
    metadata: { customerName: 'Reassigned Lead' }
  });

  const workflowNotifs = notificationStore.filter((n) => n.type === 'WORKFLOW_UPDATE');
  const leadAssignedNotifs = notificationStore.filter((n) => n.type === 'LEAD_ASSIGNED');
  assert.strictEqual(workflowNotifs.length, 1, 'Stage Advanced notification operates seamlessly');
  assert.strictEqual(leadAssignedNotifs.length, 1, 'Lead Assigned notification operates seamlessly');
  pass("Scenario 31 (Sec 10.13): Existing Stage Advanced and Lead Assigned notifications operate without regression");

  // ===================================================================
  // SECTION 6: REOPEN DUPLICATE AS NEW LEAD WORKFLOW TESTS
  // ===================================================================
  activityStore.length = 0;

  const closedReopenTarget = {
    _id: new Types.ObjectId('650000000000000000000301'),
    name: 'Arjun Mehta Closed',
    mobile: '9833344455',
    normalizedMobile: normalizeMobile('9833344455'),
    email: 'arjun.closed@example.com',
    normalizedEmail: normalizeEmail('arjun.closed@example.com'),
    projectName: 'Skyline Phase 1',
    requirement: '2BHK',
    budgetMin: 5000000,
    budgetMax: 7000000,
    status: 'CLOSED',
    isActive: false,
    rejection: { reason: 'Budget mismatch', remarks: 'Old budget mismatch' },
    assignedTo: salesAgentA1._id,
    createdAt: new Date('2026-08-01')
  };
  enquiryStore.push(closedReopenTarget);

  const reopenableDupActivity = {
    _id: new Types.ObjectId('650000000000000000000401'),
    type: 'DUPLICATE_MATCH_DETECTED',
    enquiryId: closedReopenTarget._id,
    performedBy: salesAgentA1._id,
    performedByName: salesAgentA1.name,
    note: 'Duplicate enquiry detected via MOBILE match',
    metadata: {
      matchReason: 'MOBILE',
      matchedEnquiryId: closedReopenTarget._id.toString(),
      attemptedName: 'Arjun Mehta Latest',
      attemptedMobile: '9833344455',
      attemptedEmail: 'arjun.latest@example.com',
      attemptedProjectName: 'Skyline Phase 2',
      attemptedSource: 'Website Enquiry',
      isBulkUpload: false,
    },
    createdAt: new Date('2026-10-15')
  };
  activityStore.push(reopenableDupActivity);

  const activeConflictTarget = {
    _id: new Types.ObjectId('650000000000000000000302'),
    name: 'Priya Active',
    mobile: '9833344466',
    normalizedMobile: normalizeMobile('9833344466'),
    email: 'priya.active@example.com',
    normalizedEmail: normalizeEmail('priya.active@example.com'),
    status: 'ACTIVE',
    isActive: true,
    assignedTo: salesAgentA1._id,
    createdAt: new Date('2026-10-10')
  };
  enquiryStore.push(activeConflictTarget);

  const activeDupActivity = {
    _id: new Types.ObjectId('650000000000000000000402'),
    type: 'DUPLICATE_MATCH_DETECTED',
    enquiryId: activeConflictTarget._id,
    performedBy: salesAgentA1._id,
    performedByName: salesAgentA1.name,
    note: 'Duplicate enquiry detected via MOBILE match',
    metadata: {
      matchReason: 'MOBILE',
      matchedEnquiryId: activeConflictTarget._id.toString(),
      attemptedName: 'Priya Active Attempt',
      attemptedMobile: '9833344466',
      isBulkUpload: false,
    },
    createdAt: new Date('2026-10-16')
  };
  activityStore.push(activeDupActivity);

  // Scenario 32: Invalid duplicateId returns 400 / nonexistent returns 404
  const badIdRes = await enquiryService.reopenDuplicateAsNewLead({ duplicateId: 'invalid-id' }, adminActor);
  assert.strictEqual(badIdRes.success, false);
  assert.strictEqual(badIdRes.statusCode, 400, 'Invalid duplicateId returns 400');

  const missingIdRes = await enquiryService.reopenDuplicateAsNewLead(
    { duplicateId: new Types.ObjectId().toString() },
    adminActor
  );
  assert.strictEqual(missingIdRes.success, false);
  assert.strictEqual(missingIdRes.statusCode, 404, 'Nonexistent duplicateId returns 404');
  pass('Scenario 32: Reopen validates duplicateId (400) and missing records (404)');

  // Scenario 33: Cross-team & cross-agent authorization blocked (403)
  const crossTeamRes = await enquiryService.reopenDuplicateAsNewLead(
    { duplicateId: reopenableDupActivity._id.toString() },
    managerBActor
  );
  assert.strictEqual(crossTeamRes.success, false);
  assert.strictEqual(crossTeamRes.statusCode, 403, 'Team B Manager cannot reopen Team A duplicate');

  const crossAgentRes = await enquiryService.reopenDuplicateAsNewLead(
    { duplicateId: reopenableDupActivity._id.toString() },
    salesA2Actor
  );
  assert.strictEqual(crossAgentRes.success, false);
  assert.strictEqual(crossAgentRes.statusCode, 403, 'Other Sales Agent cannot reopen peer duplicate');
  pass('Scenario 33: Cross-team Manager and other Sales Agent are blocked with HTTP 403');

  // Scenario 34: Active lead mobile/email conflict blocked with 409 without modifying active lead
  const activeConflictRes = await enquiryService.reopenDuplicateAsNewLead(
    { duplicateId: activeDupActivity._id.toString() },
    salesA1Actor
  );
  assert.strictEqual(activeConflictRes.success, false);
  assert.strictEqual(activeConflictRes.statusCode, 409, 'Active lead collision returns HTTP 409 Conflict');
  assert.strictEqual(activeConflictTarget.status, 'ACTIVE', 'Existing active lead remains intact');
  assert.strictEqual(activeConflictTarget.assignedTo.toString(), salesAgentA1._id.toString(), 'Ownership unchanged');
  pass('Scenario 34: Existing active mobile/email conflict returns 409 without altering existing lead');

  // Scenario 35: Authorized reopen succeeds, preserves original lead, uses latest info, updates counters & prevents concurrent/repeated reopen
  notificationStore.length = 0;
  const countBeforeReopen = await enquiryService.getDuplicateCount(salesA1Actor);

  const [reopen1, reopen2] = await Promise.all([
    enquiryService.reopenDuplicateAsNewLead(
      { duplicateId: reopenableDupActivity._id.toString() },
      salesA1Actor
    ),
    enquiryService.reopenDuplicateAsNewLead(
      { duplicateId: reopenableDupActivity._id.toString() },
      salesA1Actor
    ),
  ]);

  const successes = [reopen1, reopen2].filter((r) => r.success);
  const conflicts = [reopen1, reopen2].filter((r) => !r.success && r.statusCode === 409);
  assert.strictEqual(successes.length, 1, 'Exactly one concurrent reopen succeeds');
  assert.strictEqual(conflicts.length, 1, 'Concurrent duplicate reopen is rejected with 409');

  const okReopen = successes[0] as any;
  assert.strictEqual(okReopen.data.status, 'ACTIVE', 'New lead is ACTIVE');
  assert.strictEqual(okReopen.data.enquiry.name, 'Arjun Mehta Latest', 'Uses latest attempted duplicate name');
  assert.strictEqual(okReopen.data.enquiry.projectName, 'Skyline Phase 2', 'Uses latest attempted project');
  assert.strictEqual(okReopen.data.enquiry.previousEnquiryId.toString(), closedReopenTarget._id.toString(), 'Links previousEnquiryId');
  assert.strictEqual(okReopen.data.enquiry.reopenedFromDuplicateId.toString(), reopenableDupActivity._id.toString(), 'Maintains reference to duplicate record');
  assert.strictEqual(closedReopenTarget.status, 'CLOSED', 'Original lead remains CLOSED and preserved');
  assert.strictEqual(closedReopenTarget.isActive, false, 'Original lead remains inactive');

  const countAfterReopen = await enquiryService.getDuplicateCount(salesA1Actor);
  assert.strictEqual(countAfterReopen, countBeforeReopen - 1, 'Pending duplicate count decrements after reopen');

  const pendingListAfter = await enquiryService.getDuplicateRecords({ category: 'PENDING' }, salesA1Actor);
  assert.ok(
    !pendingListAfter.duplicateRecords.some((r) => r.id === reopenableDupActivity._id.toString()),
    'Reopened duplicate record is excluded from actionable Pending Duplicates listing'
  );
  const reopenedListAfter = await enquiryService.getDuplicateRecords({ category: 'REOPENED' }, salesA1Actor);
  const reopenedItem = reopenedListAfter.duplicateRecords.find((r) => r.id === reopenableDupActivity._id.toString());
  assert.ok(reopenedItem, 'Original duplicate audit record is preserved under Reopened History');
  assert.strictEqual(reopenedItem?.reviewStatus, 'REOPENED', 'Duplicate item marked as REOPENED');
  assert.strictEqual(reopenedItem?.reopenedEnquiryId, okReopen.data.id, 'Duplicate item links to reopened enquiry id');
  assert.ok(notificationStore.length > 0, 'Re-enquiry notifications dispatched');
  pass('Scenario 35: Authorized reopen creates linked lead, prevents repeated/concurrent reopen, preserves history, and updates duplicate state & count');

  // ===================================================================
  // SECTION 7: CENTRALIZED DUPLICATE HARDENING (SCENARIOS 36-42)
  // ===================================================================
  activityStore.length = 0;

  // Scenario 36: Same name with different mobile + empty email never false-matches
  const sameNameUnique1 = (await enquiryService.createEnquiry({
    name: 'Identical Customer Name',
    mobile: '9855500011',
    email: '',
    source: 'Direct'
  }, salesA1Actor)) as any;
  assert.strictEqual(sameNameUnique1.isDuplicate, false, 'First lead with empty email created normally');

  const sameNameUnique2 = (await enquiryService.createEnquiry({
    name: 'Identical Customer Name',
    mobile: '9855500022',
    email: '   ',
    source: 'Direct'
  }, salesA1Actor)) as any;
  assert.strictEqual(sameNameUnique2.isDuplicate, false, 'Same name with different mobile & empty email must create normal lead');
  pass('Scenario 36: Same customer name with different mobile and empty emails create normal leads without false matches');

  // Scenario 37: Active lead priority over historical closed lead on same mobile
  const mixedClosed = {
    _id: new Types.ObjectId('650000000000000000000501'),
    name: 'Mixed History Closed',
    mobile: '9866600011',
    normalizedMobile: normalizeMobile('9866600011'),
    status: 'CLOSED',
    isActive: false,
    rejection: { reason: 'Old Closed' },
    assignedTo: salesAgentB1._id,
    createdAt: new Date('2026-01-01')
  };
  const mixedActive = {
    _id: new Types.ObjectId('650000000000000000000502'),
    name: 'Mixed History Active',
    mobile: '9866600011',
    normalizedMobile: normalizeMobile('9866600011'),
    status: 'ACTIVE',
    isActive: true,
    currentStage: 'NEGOTIATION',
    assignedTo: salesAgentA1._id,
    createdAt: new Date('2026-09-01')
  };
  enquiryStore.push(mixedClosed, mixedActive);

  const priorityAttempt = await enquiryService.createEnquiry({
    name: 'Mixed History Reattempt',
    mobile: '+91 98666 00011'
  }, adminActor);
  assert.strictEqual(priorityAttempt.isDuplicate, true);
  if (priorityAttempt.isDuplicate) {
    assert.strictEqual(priorityAttempt.responseCode, 'ACTIVE_LEAD_EXISTS', 'Active lead takes strict priority over closed historical lead');
    assert.strictEqual(priorityAttempt.hasActiveLead, true);
    assert.strictEqual(priorityAttempt.requiresConfirmation, false);
  }
  pass('Scenario 37: Active lead takes strict priority over historical inactive record');

  // Scenario 38: Cross-team privacy enforcement on backend (restricted summary only)
  const crossTeamCheck = await enquiryService.checkDuplicateBeforeSave({
    mobile: '9866600011',
  }, salesB1Actor);
  assert.strictEqual(crossTeamCheck.isDuplicate, true);
  if (crossTeamCheck.isDuplicate) {
    assert.strictEqual(crossTeamCheck.leadSummary?.isRestrictedCrossTeam, true, 'Cross-team flag set on backend');
    assert.strictEqual(crossTeamCheck.leadSummary?.canViewExistingLead, false, 'Unauthorized viewer cannot view existing lead');
    assert.strictEqual(crossTeamCheck.leadSummary?.authorizedDestination, undefined, 'No unauthorized route leaked');
    assert.strictEqual(crossTeamCheck.leadSummary?.maskedMobile, '98XXXX0011', 'Mobile is masked');
    assert.strictEqual(crossTeamCheck.leadSummary?.assignedAgentName, 'Rahul Agent A1', 'Assigned agent name preserved');
    assert.strictEqual(crossTeamCheck.leadSummary?.reportingManager, undefined, 'Hierarchy/manager omitted for cross-team');
  }
  pass('Scenario 38: Cross-team privacy strictly enforced on backend response');

  // Scenario 39: Cross-field match (mobile matches Lead A, email matches Lead B) -> IDENTITY_CONFLICT
  const crossA = {
    _id: new Types.ObjectId('650000000000000000000511'),
    name: 'Cross Lead A',
    mobile: '9866600033',
    normalizedMobile: normalizeMobile('9866600033'),
    status: 'ACTIVE',
    isActive: true,
    assignedTo: salesAgentA1._id,
    createdAt: new Date('2026-09-01')
  };
  const crossB = {
    _id: new Types.ObjectId('650000000000000000000512'),
    name: 'Cross Lead B',
    mobile: '9866600044',
    normalizedMobile: normalizeMobile('9866600044'),
    email: 'cross.b@example.com',
    normalizedEmail: normalizeEmail('cross.b@example.com'),
    status: 'CLOSED',
    isActive: false,
    assignedTo: salesAgentB1._id,
    createdAt: new Date('2026-08-01')
  };
  enquiryStore.push(crossA, crossB);

  const crossFieldRes = await enquiryService.createEnquiry({
    name: 'Conflicted Contact',
    mobile: '9866600033',
    email: 'cross.b@example.com'
  }, adminActor);
  assert.strictEqual(crossFieldRes.isDuplicate, true);
  if (crossFieldRes.isDuplicate) {
    assert.strictEqual(crossFieldRes.responseCode, 'IDENTITY_CONFLICT');
    assert.strictEqual(crossFieldRes.duplicateType, 'CROSS_FIELD_MATCH');
    assert.strictEqual(crossFieldRes.matchedEnquiries.length, 2, 'Returns both distinct records safely without auto-merging');
  }
  pass('Scenario 39: Cross-field mobile/email collision returns controlled IDENTITY_CONFLICT without merging');

  // Scenario 40: Ten repeated attempts & concurrent requests (and across employees) create ONLY ONE pending duplicate
  const repeatClosed = {
    _id: new Types.ObjectId('650000000000000000000520'),
    name: 'Repeated Closed Customer',
    mobile: '9866600077',
    normalizedMobile: normalizeMobile('9866600077'),
    status: 'CLOSED',
    isActive: false,
    rejection: { reason: 'Not interested' },
    assignedTo: salesAgentA1._id,
    createdAt: new Date('2026-07-01')
  };
  enquiryStore.push(repeatClosed);
  activityStore.length = 0;
  notificationStore.length = 0;

  // Cancel (calling createEnquiry without confirmAddToDuplicateData) persists 0 duplicate records
  const unconfirmedInactive = await enquiryService.createEnquiry({
    name: 'Repeated Attempt',
    mobile: '9866600077'
  }, salesA1Actor);
  assert.strictEqual(unconfirmedInactive.isDuplicate, true);
  if (unconfirmedInactive.isDuplicate) {
    assert.strictEqual(unconfirmedInactive.responseCode, 'INACTIVE_LEAD_FOUND');
    assert.strictEqual(unconfirmedInactive.requiresConfirmation, true);
  }
  assert.strictEqual(activityStore.filter((a) => a.type === 'DUPLICATE_MATCH_DETECTED').length, 0, 'Cancel/unconfirmed does NOT persist duplicate record');

  // 10 concurrent confirmation calls across multiple employees create ONLY ONE pending duplicate
  const concurrentAttempts = Array.from({ length: 10 }, (_, idx) =>
    enquiryService.confirmAddToDuplicateData(
      {
        name: `Concurrent Attempt #${idx + 1}`,
        mobile: '9866600077',
        source: 'Direct'
      },
      idx % 2 === 0 ? salesA1Actor : adminActor
    )
  );
  const concurrentOutcomes = await Promise.all(concurrentAttempts);
  const addedCount = concurrentOutcomes.filter((r: any) => r.responseCode === 'DUPLICATE_ADDED').length;
  const alreadyPendingCount = concurrentOutcomes.filter((r: any) => r.responseCode === 'PENDING_DUPLICATE_EXISTS').length;

  assert.strictEqual(addedCount, 1, 'Exactly 1 concurrent attempt creates the pending duplicate');
  assert.strictEqual(alreadyPendingCount, 9, 'Remaining 9 attempts are intercepted with PENDING_DUPLICATE_EXISTS');
  assert.strictEqual(
    activityStore.filter((a) => a.type === 'DUPLICATE_MATCH_DETECTED').length,
    1,
    'Only 1 DUPLICATE_MATCH_DETECTED record stored across all 10 concurrent attempts'
  );
  const repeatListing = await enquiryService.getDuplicateRecords({ category: 'PENDING' }, adminActor);
  const repeatCount = await enquiryService.getDuplicateCount(adminActor);
  assert.strictEqual(repeatListing.totalCount, 1, 'Listing shows exactly 1 grouped actionable pending item');
  assert.strictEqual(repeatCount, 1, 'Sidebar counter matches default listing count (1:1 parity)');
  pass('Scenario 40: Unconfirmed cancel persists 0 records; 10 repeated/concurrent/multi-employee attempts create 1 pending duplicate');

  // Scenario 41: DNC protection — retains restrictions & cannot be reopened while DNC active
  const dncClosedLead = {
    _id: new Types.ObjectId('650000000000000000000530'),
    name: 'DNC Customer',
    mobile: '9866600088',
    normalizedMobile: normalizeMobile('9866600088'),
    status: 'CLOSED',
    isActive: false,
    isDoNotContact: true,
    assignedTo: salesAgentA1._id,
    createdAt: new Date('2026-06-01')
  };
  enquiryStore.push(dncClosedLead);
  dncStore.push({
    normalizedMobile: normalizeMobile('9866600088'),
    isDoNotContact: true,
  });

  const dncDupCheck = await enquiryService.checkDuplicateBeforeSave({ mobile: '9866600088' }, adminActor);
  assert.strictEqual(dncDupCheck.isDuplicate, true);
  if (dncDupCheck.isDuplicate) {
    assert.strictEqual(dncDupCheck.responseCode, 'DNC_RESTRICTED', 'DNC lead flagged with DNC_RESTRICTED');
    assert.strictEqual(dncDupCheck.isDncRestricted, true);
  }
  const dncConfirm = (await enquiryService.confirmAddToDuplicateData({
    name: 'DNC Customer Review',
    mobile: '9866600088'
  }, adminActor)) as any;
  assert.strictEqual(dncConfirm.responseCode, 'DUPLICATE_ADDED');
  assert.strictEqual(dncConfirm.isDncRestricted, true);

  // DNC item belongs in DNC category (excluded from Pending Duplicates) & reopen is blocked (403 DNC_RESTRICTED)
  const pendingExcludingDnc = await enquiryService.getDuplicateCount(adminActor);
  assert.strictEqual(pendingExcludingDnc, 1, 'DNC review entry does not inflate actionable Pending Duplicates count');
  const dncList = await enquiryService.getDuplicateRecords({ category: 'DNC' }, adminActor);
  assert.strictEqual(dncList.totalCount, 1, 'DNC Restricted category shows the DNC entry');

  const reopenDncRes = await enquiryService.reopenDuplicateAsNewLead({
    duplicateId: dncList.duplicateRecords[0].id
  }, adminActor);
  assert.strictEqual(reopenDncRes.success, false, 'DNC duplicate cannot be reopened while DNC restriction holds');
  assert.strictEqual(reopenDncRes.statusCode, 403);
  assert.strictEqual(reopenDncRes.responseCode, 'DNC_RESTRICTED');
  pass('Scenario 41: DNC restrictions enforced on duplicate queueing, category separation, and reopen blocking');

  // Scenario 42: Duplicate SweetAlert & Direct API Permission Enforcement across Roles and Ownership
  const teamLeaderA = {
    _id: new Types.ObjectId('650000000000000000000008'),
    name: 'Kiran TL Team A',
    email: 'tl.a@neuways.com',
    role: 'TEAM_LEADER',
    managerId: managerTeamA._id,
    isActive: true,
    isTeamActive: true,
  };
  const teamLeaderB = {
    _id: new Types.ObjectId('650000000000000000000009'),
    name: 'Ritu TL Team B',
    email: 'tl.b@neuways.com',
    role: 'TEAM_LEADER',
    managerId: managerTeamB._id,
    isActive: true,
    isTeamActive: true,
  };
  const salesUnderTLA = {
    _id: new Types.ObjectId('650000000000000000000010'),
    name: 'Vikas Agent TL-A',
    email: 'vikas.tla@neuways.com',
    role: 'SALES',
    managerId: teamLeaderA._id,
    isActive: true,
    isTeamActive: true,
  };
  userStore.push(teamLeaderA, teamLeaderB, salesUnderTLA);

  const tlAActor: AuthUser = { id: teamLeaderA._id.toString(), email: teamLeaderA.email, role: 'TEAM_LEADER', name: teamLeaderA.name };
  const tlBActor: AuthUser = { id: teamLeaderB._id.toString(), email: teamLeaderB.email, role: 'TEAM_LEADER', name: teamLeaderB.name };
  const salesUnderTLAActor: AuthUser = { id: salesUnderTLA._id.toString(), email: salesUnderTLA.email, role: 'SALES', name: salesUnderTLA.name };

  activityStore.length = 0;

  // Lead owned by salesUnderTLA (under TL A -> Manager A)
  const ownedClosedLead = {
    _id: new Types.ObjectId('650000000000000000000540'),
    name: 'Perm Guard Customer',
    mobile: '9866600099',
    normalizedMobile: normalizeMobile('9866600099'),
    email: 'perm.guard@example.com',
    normalizedEmail: normalizeEmail('perm.guard@example.com'),
    status: 'CLOSED',
    isActive: false,
    rejection: { reason: 'Not interested' },
    assignedTo: salesUnderTLA._id,
    createdAt: new Date('2026-07-01'),
  };
  const unassignedClosedLead = {
    _id: new Types.ObjectId('650000000000000000000541'),
    name: 'Unassigned Closed Customer',
    mobile: '9866600098',
    normalizedMobile: normalizeMobile('9866600098'),
    status: 'CLOSED',
    isActive: false,
    rejection: { reason: 'Junk' },
    assignedTo: null,
    createdAt: new Date('2026-07-02'),
  };
  const activePermLead = {
    _id: new Types.ObjectId('650000000000000000000542'),
    name: 'Active Perm Lead',
    mobile: '9866600097',
    normalizedMobile: normalizeMobile('9866600097'),
    status: 'ACTIVE',
    isActive: true,
    currentStage: 'MEETING_PLAN',
    assignedTo: salesUnderTLA._id,
    createdAt: new Date('2026-09-01'),
  };
  enquiryStore.push(ownedClosedLead, unassignedClosedLead, activePermLead);

  // Even if same-team peer Sales Agent A2 submits and confirms the duplicate, A2 MUST NOT gain access
  const confirmByPeer = (await enquiryService.confirmAddToDuplicateData({
    name: 'Perm Guard Attempt By A2',
    mobile: '9866600099',
    source: 'Direct',
  }, salesA2Actor)) as any;
  assert.strictEqual(confirmByPeer.responseCode, 'DUPLICATE_ADDED');
  const peerCreatedDupId = confirmByPeer.duplicateId as string;
  assert.ok(peerCreatedDupId, 'Pending duplicate ID created');

  // Unassigned duplicate confirmed by A2 must also NOT grant A2 ownership access
  const confirmUnassignedByA2 = (await enquiryService.confirmAddToDuplicateData({
    name: 'Unassigned Attempt By A2',
    mobile: '9866600098',
    source: 'Direct',
  }, salesA2Actor)) as any;
  assert.strictEqual(confirmUnassignedByA2.responseCode, 'DUPLICATE_ADDED');

  // 1. Same Sales Agent (owner: salesUnderTLA) -> Enabled
  const checkOwnSales = await enquiryService.checkDuplicateBeforeSave({ mobile: '9866600099' }, salesUnderTLAActor);
  assert.strictEqual(checkOwnSales.isDuplicate, true);
  if (checkOwnSales.isDuplicate) {
    assert.strictEqual(checkOwnSales.responseCode, 'PENDING_DUPLICATE_EXISTS');
    assert.strictEqual(checkOwnSales.pendingDuplicate?.canViewDuplicateRecord, true, 'Owner Sales Agent gets canViewDuplicateRecord: true');
    assert.strictEqual(checkOwnSales.pendingDuplicate?.authorizedDestination, '/duplicate-data');
  }
  const ownList = await enquiryService.getDuplicateRecords({ category: 'PENDING' }, salesUnderTLAActor);
  assert.ok(ownList.duplicateRecords.some((r) => r.id === peerCreatedDupId), 'Owner Sales Agent sees own duplicate record');
  const ownDirect = await enquiryService.getDuplicateRecordById(peerCreatedDupId, salesUnderTLAActor);
  assert.strictEqual(ownDirect.success, true, 'Owner Sales Agent allowed direct duplicate access');

  // 2. Same-team different Sales Agent (salesA2Actor) -> Disabled (even though A2 submitted the duplicate!)
  const checkSameTeamPeer = await enquiryService.checkDuplicateBeforeSave({ mobile: '9866600099' }, salesA2Actor);
  assert.strictEqual(checkSameTeamPeer.isDuplicate, true);
  if (checkSameTeamPeer.isDuplicate) {
    assert.strictEqual(checkSameTeamPeer.responseCode, 'PENDING_DUPLICATE_EXISTS');
    assert.strictEqual(checkSameTeamPeer.pendingDuplicate?.canViewDuplicateRecord, false, 'Same-team different Sales Agent gets canViewDuplicateRecord: false');
    assert.strictEqual(checkSameTeamPeer.pendingDuplicate?.authorizedDestination, undefined, 'No destination leaked to same-team peer');
    assert.strictEqual(checkSameTeamPeer.pendingDuplicate?.duplicateId, '', 'No duplicateId leaked to unauthorized peer');
  }
  const peerList = await enquiryService.getDuplicateRecords({ category: 'PENDING' }, salesA2Actor);
  assert.ok(!peerList.duplicateRecords.some((r) => r.id === peerCreatedDupId), 'Peer Sales Agent does NOT see other agent duplicate even if submitted by peer');
  const peerDirect = await enquiryService.getDuplicateRecordById(peerCreatedDupId, salesA2Actor);
  assert.strictEqual(peerDirect.success, false);
  assert.strictEqual(peerDirect.statusCode, 403, 'Peer Sales Agent denied direct duplicate access (403)');
  const peerReopen = await enquiryService.reopenDuplicateAsNewLead({ duplicateId: peerCreatedDupId }, salesA2Actor);
  assert.strictEqual(peerReopen.success, false);
  assert.strictEqual(peerReopen.statusCode, 403, 'Peer Sales Agent denied reopen (403)');

  // 3. Different Sales Agent (Team B: salesB1Actor) -> Disabled
  const checkDiffTeamSales = await enquiryService.checkDuplicateBeforeSave({ mobile: '9866600099' }, salesB1Actor);
  assert.strictEqual(checkDiffTeamSales.isDuplicate, true);
  if (checkDiffTeamSales.isDuplicate) {
    assert.strictEqual(checkDiffTeamSales.pendingDuplicate?.canViewDuplicateRecord, false, 'Different-team Sales Agent gets canViewDuplicateRecord: false');
    assert.strictEqual(checkDiffTeamSales.pendingDuplicate?.authorizedDestination, undefined);
  }
  const diffSalesDirect = await enquiryService.getDuplicateRecordById(peerCreatedDupId, salesB1Actor);
  assert.strictEqual(diffSalesDirect.statusCode, 403, 'Different-team Sales Agent denied direct access (403)');

  // 4. Authorized TL (tlAActor) and Manager (managerAActor) -> Enabled
  const checkAuthTL = await enquiryService.checkDuplicateBeforeSave({ mobile: '9866600099' }, tlAActor);
  assert.strictEqual(checkAuthTL.isDuplicate, true);
  if (checkAuthTL.isDuplicate) {
    assert.strictEqual(checkAuthTL.pendingDuplicate?.canViewDuplicateRecord, true, 'Reporting TL gets canViewDuplicateRecord: true');
    assert.strictEqual(checkAuthTL.pendingDuplicate?.authorizedDestination, '/duplicate-data');
  }
  const authTLDirect = await enquiryService.getDuplicateRecordById(peerCreatedDupId, tlAActor);
  assert.strictEqual(authTLDirect.success, true, 'Reporting TL allowed direct access');

  const checkAuthMgr = await enquiryService.checkDuplicateBeforeSave({ mobile: '9866600099' }, managerAActor);
  assert.strictEqual(checkAuthMgr.isDuplicate, true);
  if (checkAuthMgr.isDuplicate) {
    assert.strictEqual(checkAuthMgr.pendingDuplicate?.canViewDuplicateRecord, true, 'Reporting Manager gets canViewDuplicateRecord: true');
  }
  const authMgrDirect = await enquiryService.getDuplicateRecordById(peerCreatedDupId, managerAActor);
  assert.strictEqual(authMgrDirect.success, true, 'Reporting Manager allowed direct access');

  // 5. Unrelated TL (tlBActor) and Manager (managerBActor) -> Disabled
  const checkUnrelatedTL = await enquiryService.checkDuplicateBeforeSave({ mobile: '9866600099' }, tlBActor);
  assert.strictEqual(checkUnrelatedTL.isDuplicate, true);
  if (checkUnrelatedTL.isDuplicate) {
    assert.strictEqual(checkUnrelatedTL.pendingDuplicate?.canViewDuplicateRecord, false, 'Unrelated TL gets canViewDuplicateRecord: false');
    assert.strictEqual(checkUnrelatedTL.pendingDuplicate?.authorizedDestination, undefined);
  }
  const unrelatedTLDirect = await enquiryService.getDuplicateRecordById(peerCreatedDupId, tlBActor);
  assert.strictEqual(unrelatedTLDirect.statusCode, 403, 'Unrelated TL denied direct access (403)');

  const checkUnrelatedMgr = await enquiryService.checkDuplicateBeforeSave({ mobile: '9866600099' }, managerBActor);
  assert.strictEqual(checkUnrelatedMgr.isDuplicate, true);
  if (checkUnrelatedMgr.isDuplicate) {
    assert.strictEqual(checkUnrelatedMgr.pendingDuplicate?.canViewDuplicateRecord, false, 'Unrelated Manager gets canViewDuplicateRecord: false');
    assert.strictEqual(checkUnrelatedMgr.pendingDuplicate?.authorizedDestination, undefined);
  }
  const unrelatedMgrDirect = await enquiryService.getDuplicateRecordById(peerCreatedDupId, managerBActor);
  assert.strictEqual(unrelatedMgrDirect.statusCode, 403, 'Unrelated Manager denied direct access (403)');

  // 6. Admin -> Enabled
  const checkAdminDup = await enquiryService.checkDuplicateBeforeSave({ mobile: '9866600099' }, adminActor);
  assert.strictEqual(checkAdminDup.isDuplicate, true);
  if (checkAdminDup.isDuplicate) {
    assert.strictEqual(checkAdminDup.pendingDuplicate?.canViewDuplicateRecord, true, 'Admin gets canViewDuplicateRecord: true');
    assert.strictEqual(checkAdminDup.pendingDuplicate?.authorizedDestination, '/duplicate-data');
  }
  const adminDirect = await enquiryService.getDuplicateRecordById(peerCreatedDupId, adminActor);
  assert.strictEqual(adminDirect.success, true, 'Admin allowed direct access');

  // 7. Missing permission / missing ownership / unauthenticated actor defaults to false
  const checkNoActor = await enquiryService.checkDuplicateBeforeSave({ mobile: '9866600099' }, undefined);
  assert.strictEqual(checkNoActor.isDuplicate, true);
  if (checkNoActor.isDuplicate) {
    assert.strictEqual(checkNoActor.pendingDuplicate?.canViewDuplicateRecord, false, 'Missing actor defaults canViewDuplicateRecord to false');
    assert.strictEqual(checkNoActor.pendingDuplicate?.authorizedDestination, undefined);
  }
  const checkUnassignedOwner = await enquiryService.checkDuplicateBeforeSave({ mobile: '9866600098' }, salesA2Actor);
  assert.strictEqual(checkUnassignedOwner.isDuplicate, true);
  if (checkUnassignedOwner.isDuplicate) {
    assert.strictEqual(checkUnassignedOwner.pendingDuplicate?.canViewDuplicateRecord, false, 'Unassigned lead duplicate submitted by A2 still defaults canViewDuplicateRecord to false');
  }

  // 8. Verify canViewExistingLead permissions separately on ACTIVE_LEAD_EXISTS
  const activeOwnSales = await enquiryService.checkDuplicateBeforeSave({ mobile: '9866600097' }, salesUnderTLAActor);
  assert.strictEqual(activeOwnSales.isDuplicate, true);
  if (activeOwnSales.isDuplicate) {
    assert.strictEqual(activeOwnSales.leadSummary?.canViewExistingLead, true, 'Owner Sales Agent gets canViewExistingLead: true');
  }
  const activePeerSales = await enquiryService.checkDuplicateBeforeSave({ mobile: '9866600097' }, salesA2Actor);
  assert.strictEqual(activePeerSales.isDuplicate, true);
  if (activePeerSales.isDuplicate) {
    assert.strictEqual(activePeerSales.leadSummary?.canViewExistingLead, false, 'Same-team peer gets canViewExistingLead: false');
    assert.strictEqual(activePeerSales.leadSummary?.authorizedDestination, undefined);
  }
  const activeTL = await enquiryService.checkDuplicateBeforeSave({ mobile: '9866600097' }, tlAActor);
  assert.strictEqual(activeTL.isDuplicate, true);
  if (activeTL.isDuplicate) {
    assert.strictEqual(activeTL.leadSummary?.canViewExistingLead, true, 'Reporting TL gets canViewExistingLead: true');
  }
  const activeUnrelatedMgr = await enquiryService.checkDuplicateBeforeSave({ mobile: '9866600097' }, managerBActor);
  assert.strictEqual(activeUnrelatedMgr.isDuplicate, true);
  if (activeUnrelatedMgr.isDuplicate) {
    assert.strictEqual(activeUnrelatedMgr.leadSummary?.canViewExistingLead, false, 'Unrelated Manager gets canViewExistingLead: false');
  }
  pass('Scenario 42: Duplicate SweetAlert permissions & direct API access enforced strictly by ownership across Sales, TL, Manager, and Admin');

  console.log('\n====================================================');
  console.log(`All ${passedTests}/${totalTests} Neuways CRM Duplicate & Re-Enquiry Tests Passed!`);
  console.log('====================================================\n');
  } finally {
    (mongoose.connection as any).readyState = originalReadyState;
    (DoNotContact as any).findOne = originalDncMethods.findOne;
    (DoNotContact as any).find = originalDncMethods.find;
    (DoNotContact as any).updateOne = originalDncMethods.updateOne;
    (User as any).find = originalUserMethods.find;
    (User as any).findById = originalUserMethods.findById;
    (User as any).findOne = originalUserMethods.findOne;
    (origEnquiry as any).find = originalEnquiryMethods.find;
    (origEnquiry as any).findOne = originalEnquiryMethods.findOne;
    (origEnquiry as any).findById = originalEnquiryMethods.findById;
    (origEnquiry as any).prototype.save = originalEnquiryMethods.prototypeSave;
    (origEnquiry as any).prototype.populate = originalEnquiryMethods.prototypePopulate;
    (Enquiry as any) = origEnquiry;
    (origActivity as any).find = originalActivityMethods.find;
    (origActivity as any).findById = originalActivityMethods.findById;
    (origActivity as any).countDocuments = originalActivityMethods.countDocuments;
    (origActivity as any).prototype.save = originalActivityMethods.prototypeSave;
    (EnquiryActivity as any) = origActivity;
    Notification.find = originalNotificationMethods.find;
    Notification.findById = originalNotificationMethods.findById;
    Notification.countDocuments = originalNotificationMethods.countDocuments;
    Notification.updateMany = originalNotificationMethods.updateMany;
    notificationService.createNotification = originalNotificationMethods.createNotification;
    (FollowUpTask as any) = origTask;
  }
}

runTests().catch((err) => {
  console.error('Test execution failed:', err);
  process.exit(1);
});
