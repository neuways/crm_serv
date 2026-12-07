import assert from 'assert';
import mongoose, { Types } from 'mongoose';
import {
  enquiryService,
  resolveLeadReportingHierarchy,
  enrichPlainEnquiryHierarchy
} from '../services/enquiry.service.js';
import { Enquiry } from '../models/enquiry.model.js';
import { FollowUpTask } from '../models/follow-up-task.model.js';
import { EnquiryActivity } from '../models/enquiry-activity.model.js';
import { User } from '../models/user.model.js';

function test(name: string, fn: () => Promise<void> | void) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      console.log(`PASS: ${name}`);
    })
    .catch((err) => {
      console.error(`FAIL: ${name}`);
      console.error(err);
      process.exitCode = 1;
    });
}

async function runTests() {
  const managerId = new Types.ObjectId().toString();
  const tlId = new Types.ObjectId().toString();
  const salesId = new Types.ObjectId().toString();
  const orphanSalesId = new Types.ObjectId().toString();
  const tlNoMgrId = new Types.ObjectId().toString();
  const salesUnderOrphanTlId = new Types.ObjectId().toString();
  const adminId = new Types.ObjectId().toString();

  const userLookup = new Map<string, any>([
    [managerId, { _id: managerId, name: 'Muskan Verma', role: 'MANAGER', managerId: null }],
    [tlId, { _id: tlId, name: 'Santosh Kumar', role: 'TEAM_LEADER', managerId }],
    [salesId, { _id: salesId, name: 'Vijay', role: 'SALES', managerId: tlId }],
    [orphanSalesId, { _id: orphanSalesId, name: 'Ajay', role: 'SALES', managerId: null }],
    [tlNoMgrId, { _id: tlNoMgrId, name: 'Ramesh TL', role: 'TEAM_LEADER', managerId: null }],
    [salesUnderOrphanTlId, { _id: salesUnderOrphanTlId, name: 'Suresh', role: 'SALES', managerId: tlNoMgrId }],
    [adminId, { _id: adminId, name: 'Admin User', role: 'ADMIN', managerId: null }]
  ]);

  await test('Case 1: Lead assigned to Sales Agent under Team Leader & Manager resolves full 3-level hierarchy without mislabeling TL as Manager', () => {
    const lead = {
      _id: new Types.ObjectId().toString(),
      name: 'Mohan Das',
      managerId: tlId, // Stale/legacy 1-hop managerId pointing to TL must NOT override role-verified Manager
      assignedTo: {
        _id: salesId,
        name: 'Vijay',
        role: 'SALES',
        managerId: {
          _id: tlId,
          name: 'Santosh Kumar',
          role: 'TEAM_LEADER',
          managerId: {
            _id: managerId,
            name: 'Muskan Verma',
            role: 'MANAGER',
            managerId: null
          }
        }
      }
    };

    const enriched = enrichPlainEnquiryHierarchy(lead, userLookup);
    assert.strictEqual(enriched.reportingHierarchy?.salesAgent?.name, 'Vijay');
    assert.strictEqual(enriched.reportingHierarchy?.teamLeader?.name, 'Santosh Kumar');
    assert.strictEqual(enriched.reportingHierarchy?.manager?.name, 'Muskan Verma');

    assert.strictEqual(enriched.assignedTo.teamLeaderName, 'Santosh Kumar');
    assert.strictEqual(enriched.assignedTo.reportingManagerName, 'Muskan Verma');
    assert.strictEqual(enriched.assignedTo.managerName, 'Muskan Verma');
    assert.strictEqual(enriched.assignedTo.managerRole, 'MANAGER');
  });

  await test('Case 1b: 1-hop populated assignee resolves 2nd-hop Manager through User lookup map', () => {
    const shallowPopulatedLead = {
      _id: new Types.ObjectId().toString(),
      name: 'Mohan Das Shallow',
      assignedTo: {
        _id: salesId,
        name: 'Vijay',
        role: 'SALES',
        managerId: {
          _id: tlId,
          name: 'Santosh Kumar',
          role: 'TEAM_LEADER'
          // 2nd hop omitted by 1-hop populate
        }
      }
    };

    const resolved = resolveLeadReportingHierarchy(shallowPopulatedLead.assignedTo, userLookup);
    assert.strictEqual(resolved.hierarchy.salesAgent?.name, 'Vijay');
    assert.strictEqual(resolved.hierarchy.teamLeader?.name, 'Santosh Kumar');
    assert.strictEqual(resolved.hierarchy.manager?.name, 'Muskan Verma');
  });

  await test('Case 2: Lead assigned directly to Team Leader resolves TL + Manager and does not invent a Sales Agent', () => {
    const lead = {
      _id: new Types.ObjectId().toString(),
      name: 'Munna Sharma',
      assignedTo: {
        _id: tlId,
        name: 'Santosh Kumar',
        role: 'TEAM_LEADER',
        managerId
      }
    };

    const enriched = enrichPlainEnquiryHierarchy(lead, userLookup);
    assert.strictEqual(enriched.reportingHierarchy?.assignedUserRole, 'TEAM_LEADER');
    assert.strictEqual(enriched.reportingHierarchy?.salesAgent, null);
    assert.strictEqual(enriched.reportingHierarchy?.teamLeader?.name, 'Santosh Kumar');
    assert.strictEqual(enriched.reportingHierarchy?.manager?.name, 'Muskan Verma');
    assert.strictEqual(enriched.assignedTo.managerName, 'Muskan Verma');
    assert.strictEqual(enriched.assignedTo.managerRole, 'MANAGER');
  });

  await test('Case 3: Lead assigned directly to Manager resolves Manager only with null Sales Agent and null Team Leader', () => {
    const lead = {
      _id: new Types.ObjectId().toString(),
      name: 'Direct Manager Lead',
      assignedTo: {
        _id: managerId,
        name: 'Muskan Verma',
        role: 'MANAGER',
        managerId: null
      }
    };

    const enriched = enrichPlainEnquiryHierarchy(lead, userLookup);
    assert.strictEqual(enriched.reportingHierarchy?.assignedUserRole, 'MANAGER');
    assert.strictEqual(enriched.reportingHierarchy?.salesAgent, null);
    assert.strictEqual(enriched.reportingHierarchy?.teamLeader, null);
    assert.strictEqual(enriched.reportingHierarchy?.manager?.name, 'Muskan Verma');
    assert.strictEqual(enriched.assignedTo.teamLeaderName, null);
    assert.strictEqual(enriched.assignedTo.reportingManagerName, 'Muskan Verma');
  });

  await test('Case 4: Lead with missing TL or Manager relationships degrades safely without mislabeling TL as Manager', () => {
    // 4a: Sales Agent under TL who has no parent Manager
    const underOrphanTl = enrichPlainEnquiryHierarchy(
      { _id: new Types.ObjectId().toString(), assignedTo: salesUnderOrphanTlId },
      userLookup
    );
    assert.strictEqual(underOrphanTl.reportingHierarchy?.salesAgent?.name, 'Suresh');
    assert.strictEqual(underOrphanTl.reportingHierarchy?.teamLeader?.name, 'Ramesh TL');
    assert.strictEqual(underOrphanTl.reportingHierarchy?.manager, null);
    assert.strictEqual(underOrphanTl.assignedTo.managerName, null);
    assert.strictEqual(underOrphanTl.assignedTo.managerRole, null);

    // 4b: Orphan Sales Agent with no TL and no Manager
    const fullyOrphan = enrichPlainEnquiryHierarchy(
      { _id: new Types.ObjectId().toString(), assignedTo: orphanSalesId },
      userLookup
    );
    assert.strictEqual(fullyOrphan.reportingHierarchy?.salesAgent?.name, 'Ajay');
    assert.strictEqual(fullyOrphan.reportingHierarchy?.teamLeader, null);
    assert.strictEqual(fullyOrphan.reportingHierarchy?.manager, null);

    // 4c: Unassigned lead
    const unassigned = enrichPlainEnquiryHierarchy(
      { _id: new Types.ObjectId().toString(), assignedTo: null },
      userLookup
    );
    assert.strictEqual(unassigned.reportingHierarchy?.salesAgent, null);
    assert.strictEqual(unassigned.reportingHierarchy?.teamLeader, null);
    assert.strictEqual(unassigned.reportingHierarchy?.manager, null);
  });

  await test('Service Integration: listEnquiries & getEnquiryById populate 2-hop hierarchy via User lookup', async () => {
    const origEnqFind = Enquiry.find;
    const origEnqCount = Enquiry.countDocuments;
    const origEnqFindById = Enquiry.findById;
    const origTaskFind = FollowUpTask.find;
    const origTaskFindOne = FollowUpTask.findOne;
    const origActFind = EnquiryActivity.find;
    const origUserFind = User.find;

    try {
      const sampleLeadId = new Types.ObjectId();
      const shallowLeadDoc = {
        _id: sampleLeadId,
        name: 'Mohan Das',
        mobile: '9876543210',
        status: 'ACTIVE',
        isActive: true,
        currentStage: 'FOLLOW_UP',
        assignedTo: {
          _id: new Types.ObjectId(salesId),
          name: 'Vijay',
          email: 'vijay@example.com',
          role: 'SALES',
          managerId: new Types.ObjectId(tlId)
        },
        managerId: new Types.ObjectId(tlId),
        createdAt: new Date()
      };

      const makeChain = (val: any) => ({
        populate: function () { return this; },
        sort: function () { return this; },
        skip: function () { return this; },
        limit: function () { return this; },
        select: function () { return this; },
        lean: function () { return this; },
        then: (resolve: any, reject: any) => Promise.resolve(val).then(resolve, reject)
      });

      (Enquiry as any).find = () => makeChain([shallowLeadDoc]);
      (Enquiry as any).countDocuments = async () => 1;
      (Enquiry as any).findById = () => makeChain(shallowLeadDoc);
      (FollowUpTask as any).find = () => makeChain([]);
      (FollowUpTask as any).findOne = () => makeChain(null);
      (EnquiryActivity as any).find = () => makeChain([]);
      (User as any).find = (filter: any) => {
        const ids: string[] = (filter?._id?.$in || []).map((x: any) => x.toString());
        const matched = ids
          .map((id) => userLookup.get(id))
          .filter(Boolean);
        return makeChain(matched);
      };

      const adminActor = { id: adminId, name: 'Admin', email: 'admin@example.com', role: 'ADMIN' as const };
      const listRes = await enquiryService.listEnquiries({ page: 1, limit: 10 }, adminActor);
      assert.strictEqual(listRes.success, true);
      assert.strictEqual(listRes.enquiries.length, 1);
      const listed: any = listRes.enquiries[0];
      assert.strictEqual(listed.assignedTo.name, 'Vijay');
      assert.strictEqual(listed.assignedTo.teamLeaderName, 'Santosh Kumar');
      assert.strictEqual(listed.assignedTo.reportingManagerName, 'Muskan Verma');
      assert.strictEqual(listed.assignedTo.managerName, 'Muskan Verma');
      assert.strictEqual(listed.assignedTo.managerRole, 'MANAGER');
      assert.strictEqual(listed.reportingHierarchy.teamLeader?.name, 'Santosh Kumar');
      assert.strictEqual(listed.reportingHierarchy.manager?.name, 'Muskan Verma');

      const detailRes = await enquiryService.getEnquiryById(sampleLeadId.toString(), adminActor);
      assert.strictEqual(detailRes.success, true);
      const detail: any = detailRes.enquiry;
      assert.strictEqual(detail.reportingHierarchy.salesAgent?.name, 'Vijay');
      assert.strictEqual(detail.reportingHierarchy.teamLeader?.name, 'Santosh Kumar');
      assert.strictEqual(detail.reportingHierarchy.manager?.name, 'Muskan Verma');
      assert.strictEqual(detail.assignedTo.managerName, 'Muskan Verma');
    } finally {
      (Enquiry as any).find = origEnqFind;
      (Enquiry as any).countDocuments = origEnqCount;
      (Enquiry as any).findById = origEnqFindById;
      (FollowUpTask as any).find = origTaskFind;
      (FollowUpTask as any).findOne = origTaskFindOne;
      (EnquiryActivity as any).find = origActFind;
      (User as any).find = origUserFind;
      if (mongoose.connection.readyState === 1) {
        await mongoose.disconnect();
      }
    }
  });
}

runTests();
