import { Request, Response } from 'express';
import {
  marketingManagerService,
  MarketingManagerHttpError,
  sanitizeBulkImportPayload,
  MmLeadPool,
} from '../services/marketing-manager.service.js';
import { bulkImportService } from '../services/bulk-import.service.js';
import { BulkImport } from '../models/bulk-import.model.js';
import { sanitizeErrorMessage } from '../config/db.js';

function handleError(res: Response, err: unknown, fallbackMessage: string): Response {
  if (err instanceof MarketingManagerHttpError) {
    return res.status(err.statusCode).json({
      success: false,
      error:
        err.statusCode === 403
          ? 'Forbidden'
          : err.statusCode === 404
            ? 'NotFound'
            : err.statusCode === 409
              ? 'Conflict'
              : err.statusCode === 503
                ? 'ServiceUnavailable'
                : 'BadRequest',
      message: err.message,
    });
  }
  const msg = err instanceof Error ? err.message : fallbackMessage;
  const statusCode =
    msg.includes('Access denied')
      ? 403
      : msg.includes('not found')
        ? 404
        : msg.includes('active import job')
          ? 409
          : 500;
  return res.status(statusCode).json({
    success: false,
    error: statusCode === 403 ? 'Forbidden' : statusCode === 404 ? 'NotFound' : statusCode === 409 ? 'Conflict' : 'InternalServerError',
    message: statusCode === 500 ? sanitizeErrorMessage(err) : msg,
  });
}

export class MarketingManagerController {
  getDashboardOverview = async (req: Request, res: Response): Promise<Response> => {
    try {
      const data = await marketingManagerService.getDashboardOverviewMatrix(req.user!, {
        period: req.query.period as string | undefined,
        dateFrom: req.query.dateFrom as string | undefined,
        dateTo: req.query.dateTo as string | undefined,
        startDate: req.query.startDate as string | undefined,
        endDate: req.query.endDate as string | undefined,
        managerId: req.query.managerId as string | undefined,
        teamLeaderId: req.query.teamLeaderId as string | undefined,
        assignedTo: req.query.assignedTo as string | undefined,
        salesAgentId: req.query.salesAgentId as string | undefined,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleError(res, err, 'Failed to load dashboard overview matrix.');
    }
  };

  getDashboardSections = async (req: Request, res: Response): Promise<Response> => {
    try {
      const data = await marketingManagerService.getDashboardSections(req.user!, {
        period: req.query.period as string | undefined,
        dateFrom: req.query.dateFrom as string | undefined,
        dateTo: req.query.dateTo as string | undefined,
        startDate: req.query.startDate as string | undefined,
        endDate: req.query.endDate as string | undefined,
        managerId: req.query.managerId as string | undefined,
        teamLeaderId: req.query.teamLeaderId as string | undefined,
        assignedTo: req.query.assignedTo as string | undefined,
        salesAgentId: req.query.salesAgentId as string | undefined,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleError(res, err, 'Failed to load dashboard sections.');
    }
  };

  getDashboardWorkloadSummary = async (req: Request, res: Response): Promise<Response> => {
    try {
      const data = await marketingManagerService.getDashboardWorkloadSummary(req.user!, {
        period: req.query.period as string | undefined,
        dateFrom: req.query.dateFrom as string | undefined,
        dateTo: req.query.dateTo as string | undefined,
        startDate: req.query.startDate as string | undefined,
        endDate: req.query.endDate as string | undefined,
        managerId: req.query.managerId as string | undefined,
        teamLeaderId: req.query.teamLeaderId as string | undefined,
        assignedTo: req.query.assignedTo as string | undefined,
        salesAgentId: req.query.salesAgentId as string | undefined,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleError(res, err, 'Failed to load combined workload summary.');
    }
  };

  getDashboardWorkloadDetails = async (req: Request, res: Response): Promise<Response> => {
    try {
      const data = await marketingManagerService.getDashboardWorkloadDetails(req.user!, {
        employeeId: req.query.employeeId as string | undefined,
        type: req.query.type as string | undefined,
        stage: req.query.stage as string | undefined,
        search: req.query.search as string | undefined,
        period: req.query.period as string | undefined,
        dateFrom: req.query.dateFrom as string | undefined,
        dateTo: req.query.dateTo as string | undefined,
        startDate: req.query.startDate as string | undefined,
        endDate: req.query.endDate as string | undefined,
        managerId: req.query.managerId as string | undefined,
        teamLeaderId: req.query.teamLeaderId as string | undefined,
        assignedTo: req.query.assignedTo as string | undefined,
        salesAgentId: req.query.salesAgentId as string | undefined,
        page: req.query.page ? Number(req.query.page) : 1,
        limit: req.query.limit ? Number(req.query.limit) : 10,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleError(res, err, 'Failed to load workload details.');
    }
  };

  getDashboardTodaysFollowUpsSummary = async (req: Request, res: Response): Promise<Response> => {
    try {
      const data = await marketingManagerService.getDashboardTodaysFollowUpsSummary(req.user!, {
        managerId: req.query.managerId as string | undefined,
        teamLeaderId: req.query.teamLeaderId as string | undefined,
        assignedTo: req.query.assignedTo as string | undefined,
        salesAgentId: req.query.salesAgentId as string | undefined,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleError(res, err, "Failed to load today's follow-ups summary.");
    }
  };

  getDashboardTodaysFollowUps = async (req: Request, res: Response): Promise<Response> => {
    try {
      const data = await marketingManagerService.getDashboardTodaysFollowUpsTable(req.user!, {
        managerId: req.query.managerId as string | undefined,
        teamLeaderId: req.query.teamLeaderId as string | undefined,
        assignedTo: req.query.assignedTo as string | undefined,
        salesAgentId: req.query.salesAgentId as string | undefined,
        employeeId: req.query.employeeId as string | undefined,
        stage: req.query.stage as string | undefined,
        search: req.query.search as string | undefined,
        page: req.query.page ? Number(req.query.page) : 1,
        limit: req.query.limit ? Number(req.query.limit) : 10,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleError(res, err, "Failed to load today's follow-ups.");
    }
  };

  getDashboardNewLeadsSummary = async (req: Request, res: Response): Promise<Response> => {
    try {
      const data = await marketingManagerService.getDashboardNewLeadsSummary(req.user!, {
        period: req.query.period as string | undefined,
        dateFrom: req.query.dateFrom as string | undefined,
        dateTo: req.query.dateTo as string | undefined,
        startDate: req.query.startDate as string | undefined,
        endDate: req.query.endDate as string | undefined,
        managerId: req.query.managerId as string | undefined,
        teamLeaderId: req.query.teamLeaderId as string | undefined,
        assignedTo: req.query.assignedTo as string | undefined,
        salesAgentId: req.query.salesAgentId as string | undefined,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleError(res, err, 'Failed to load new leads summary.');
    }
  };

  getDashboardNewLeads = async (req: Request, res: Response): Promise<Response> => {
    try {
      const data = await marketingManagerService.getDashboardNewLeadsTable(req.user!, {
        period: req.query.period as string | undefined,
        dateFrom: req.query.dateFrom as string | undefined,
        dateTo: req.query.dateTo as string | undefined,
        startDate: req.query.startDate as string | undefined,
        endDate: req.query.endDate as string | undefined,
        managerId: req.query.managerId as string | undefined,
        teamLeaderId: req.query.teamLeaderId as string | undefined,
        assignedTo: req.query.assignedTo as string | undefined,
        salesAgentId: req.query.salesAgentId as string | undefined,
        employeeId: req.query.employeeId as string | undefined,
        search: req.query.search as string | undefined,
        source: req.query.source as string | undefined,
        outcome: req.query.outcome as string | undefined,
        status: req.query.status as string | undefined,
        page: req.query.page ? Number(req.query.page) : 1,
        limit: req.query.limit ? Number(req.query.limit) : 10,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleError(res, err, 'Failed to load new leads.');
    }
  };

  getDashboardBreakdown = async (req: Request, res: Response): Promise<Response> => {
    try {
      const data = await marketingManagerService.getDashboardEmployeeBreakdown(req.user!, {
        metric: req.query.metric as string | undefined,
        outcome: req.query.outcome as string | undefined,
        qualCategory: req.query.qualCategory as string | undefined,
        qualPct: req.query.qualPct as string | undefined,
        period: req.query.period as string | undefined,
        dateFrom: req.query.dateFrom as string | undefined,
        dateTo: req.query.dateTo as string | undefined,
        startDate: req.query.startDate as string | undefined,
        endDate: req.query.endDate as string | undefined,
        managerId: req.query.managerId as string | undefined,
        teamLeaderId: req.query.teamLeaderId as string | undefined,
        assignedTo: req.query.assignedTo as string | undefined,
        salesAgentId: req.query.salesAgentId as string | undefined,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleError(res, err, 'Failed to load employee breakdown.');
    }
  };

  getDashboardLeads = async (req: Request, res: Response): Promise<Response> => {
    try {
      const data = await marketingManagerService.getDashboardDrilldownLeads(req.user!, {
        metric: req.query.metric as string | undefined,
        outcome: req.query.outcome as string | undefined,
        qualCategory: req.query.qualCategory as string | undefined,
        qualPct: req.query.qualPct as string | undefined,
        employeeId: req.query.employeeId as string | undefined,
        period: req.query.period as string | undefined,
        dateFrom: req.query.dateFrom as string | undefined,
        dateTo: req.query.dateTo as string | undefined,
        startDate: req.query.startDate as string | undefined,
        endDate: req.query.endDate as string | undefined,
        managerId: req.query.managerId as string | undefined,
        teamLeaderId: req.query.teamLeaderId as string | undefined,
        assignedTo: req.query.assignedTo as string | undefined,
        salesAgentId: req.query.salesAgentId as string | undefined,
        page: req.query.page ? Number(req.query.page) : 1,
        limit: req.query.limit ? Number(req.query.limit) : 10,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleError(res, err, 'Failed to load filtered dashboard leads.');
    }
  };

  getPropertyOptions = async (req: Request, res: Response): Promise<Response> => {
    try {
      const data = await marketingManagerService.getPropertyOptions(req.user!);
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleError(res, err, 'Failed to load property options.');
    }
  };

  getDashboard = async (req: Request, res: Response): Promise<Response> => {
    try {
      const data = await marketingManagerService.getDashboardSummary(req.user!, {
        period: req.query.period as string | undefined,
        startDate: req.query.startDate as string | undefined,
        endDate: req.query.endDate as string | undefined,
        managerId: req.query.managerId as string | undefined,
        teamLeaderId: req.query.teamLeaderId as string | undefined,
        salesAgentId: req.query.salesAgentId as string | undefined,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleError(res, err, 'Failed to load dashboard summary.');
    }
  };

  getHierarchyOptions = async (req: Request, res: Response): Promise<Response> => {
    try {
      const data = await marketingManagerService.getHierarchyOptions(req.user!);
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleError(res, err, 'Failed to load hierarchy options.');
    }
  };

  getTeamPerformance = async (req: Request, res: Response): Promise<Response> => {
    try {
      const data = await marketingManagerService.getTeamPerformanceMatrix(req.user!, {
        period: req.query.period as string | undefined,
        startDate: req.query.startDate as string | undefined,
        endDate: req.query.endDate as string | undefined,
        managerId: req.query.managerId as string | undefined,
        teamLeaderId: req.query.teamLeaderId as string | undefined,
        salesAgentId: req.query.salesAgentId as string | undefined,
        search: req.query.search as string | undefined,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleError(res, err, 'Failed to load team performance matrix.');
    }
  };

  getStageDetails = async (req: Request, res: Response): Promise<Response> => {
    try {
      const data = await marketingManagerService.getStageDrilldown(req.user!, {
        employeeId: req.query.employeeId as string | undefined,
        metric: req.query.metric as string | undefined,
        period: req.query.period as string | undefined,
        startDate: req.query.startDate as string | undefined,
        endDate: req.query.endDate as string | undefined,
        managerId: req.query.managerId as string | undefined,
        teamLeaderId: req.query.teamLeaderId as string | undefined,
        salesAgentId: req.query.salesAgentId as string | undefined,
        search: req.query.search as string | undefined,
        page: req.query.page ? Number(req.query.page) : 1,
        limit: req.query.limit ? Number(req.query.limit) : 10,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleError(res, err, 'Failed to load stage details.');
    }
  };

  exportTeamPerformance = async (req: Request, res: Response): Promise<Response> => {
    try {
      const { buffer, filename, rowCount } = await marketingManagerService.exportTeamPerformanceExcel(
        req.user!,
        {
          period: req.query.period as string | undefined,
          startDate: req.query.startDate as string | undefined,
          endDate: req.query.endDate as string | undefined,
          managerId: req.query.managerId as string | undefined,
          teamLeaderId: req.query.teamLeaderId as string | undefined,
          salesAgentId: req.query.salesAgentId as string | undefined,
          search: req.query.search as string | undefined,
        }
      );
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('X-Export-Count', String(rowCount));
      res.setHeader('X-Export-Filename', filename);
      res.setHeader(
        'Access-Control-Expose-Headers',
        'Content-Disposition, X-Export-Count, X-Export-Filename'
      );
      return res.status(200).send(buffer);
    } catch (err) {
      return handleError(res, err, 'Failed to export team performance summary.');
    }
  };

  createLead = async (req: Request, res: Response): Promise<Response> => {
    try {
      const result = await marketingManagerService.createManualLead(req.user!, req.body || {});
      if (result.duplicate) {
        return res.status(409).json({
          success: false,
          error: 'DuplicateLead',
          duplicate: true,
          message: result.message,
        });
      }
      return res.status(201).json({
        success: true,
        message: result.message,
        data: result.lead,
      });
    } catch (err) {
      return handleError(res, err, 'Failed to create lead.');
    }
  };

  listUnassignedLeads = async (req: Request, res: Response): Promise<Response> => {
    try {
      const data = await marketingManagerService.listUnassignedLeads(req.user!, {
        pool: req.query.pool as string | undefined,
        customerName: req.query.customerName as string | undefined,
        leadId: req.query.leadId as string | undefined,
        leadSource: req.query.leadSource as string | undefined,
        startDate: req.query.startDate as string | undefined,
        endDate: req.query.endDate as string | undefined,
        page: req.query.page ? Number(req.query.page) : 1,
        limit: req.query.limit ? Number(req.query.limit) : 10,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleError(res, err, 'Failed to list unassigned leads.');
    }
  };

  assignSingle = async (req: Request, res: Response): Promise<Response> => {
    try {
      const { leadId, recipientId, idempotencyKey } = req.body || {};
      const headerKey = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined;
      const data = await marketingManagerService.assignSingleLead(req.user!, {
        leadId,
        recipientId,
        idempotencyKey: idempotencyKey || headerKey,
      });
      return res.status(200).json({ success: true, message: data.message, data });
    } catch (err) {
      return handleError(res, err, 'Failed to assign lead.');
    }
  };

  assignSelected = async (req: Request, res: Response): Promise<Response> => {
    try {
      const { leadIds, recipientId, pool, idempotencyKey } = req.body || {};
      const headerKey = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined;
      const data = await marketingManagerService.assignSelectedLeads(req.user!, {
        leadIds,
        recipientId,
        pool: pool as MmLeadPool | undefined,
        idempotencyKey: idempotencyKey || headerKey,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleError(res, err, 'Failed to assign selected leads.');
    }
  };

  assignByQuantity = async (req: Request, res: Response): Promise<Response> => {
    try {
      const { pool, allocations, idempotencyKey } = req.body || {};
      const headerKey = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : undefined;
      const data = await marketingManagerService.assignByQuantity(req.user!, {
        pool: pool as MmLeadPool,
        allocations,
        idempotencyKey: idempotencyKey || headerKey,
      });
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return handleError(res, err, 'Failed to distribute leads by quantity.');
    }
  };

  // --- Bulk Import Wrappers (own-file preview allowed ONLY while PENDING_CONFIRMATION; history/status/CRM strictly masked, NO CSV download) ---

  uploadBulkFile = async (req: Request, res: Response): Promise<Response> => {
    try {
      const file = req.file;
      if (!file) {
        return res.status(400).json({
          success: false,
          error: 'BadRequest',
          message: 'No file uploaded. Please upload a valid .xlsx or .csv file.',
        });
      }
      const result = await bulkImportService.parseAndStageFile(
        file.buffer,
        file.originalname,
        file.size,
        req.user!
      );
      return res.status(200).json({
        success: true,
        message: 'File parsed and staged successfully.',
        data: sanitizeBulkImportPayload(result, { allowUploaderOwnPreImportPreview: true }),
      });
    } catch (err) {
      return handleError(res, err, 'Failed to parse upload file.');
    }
  };

  previewBulkImport = async (req: Request, res: Response): Promise<Response> => {
    try {
      const { importId, columnMapping } = req.body || {};
      if (!importId || !columnMapping || typeof columnMapping !== 'object') {
        return res.status(400).json({
          success: false,
          error: 'BadRequest',
          message: 'importId and columnMapping are required.',
        });
      }
      const existingDoc = await BulkImport.findOne({ importId });
      if (!existingDoc) {
        return res.status(404).json({
          success: false,
          error: 'NotFound',
          message: `Import session "${importId}" not found.`,
        });
      }
      const uploaderIdStr = (existingDoc.uploadedBy?._id || existingDoc.uploadedBy)?.toString();
      if (!uploaderIdStr || uploaderIdStr !== req.user!.id) {
        return res.status(403).json({
          success: false,
          error: 'Forbidden',
          message: 'Access denied: You cannot preview an import initiated by another user.',
        });
      }
      if (existingDoc.status !== 'PENDING_CONFIRMATION') {
        return res.status(409).json({
          success: false,
          error: 'Conflict',
          message: 'This import session is no longer active for pre-import preview.',
        });
      }
      const preview = await bulkImportService.previewStagedImport(
        importId,
        columnMapping,
        'MANUAL',
        undefined,
        req.user!
      );
      return res.status(200).json({
        success: true,
        data: sanitizeBulkImportPayload(preview, { allowUploaderOwnPreImportPreview: true }),
      });
    } catch (err) {
      return handleError(res, err, 'Preview generation failed.');
    }
  };

  confirmBulkImport = async (req: Request, res: Response): Promise<Response> => {
    try {
      const { importId, columnMapping } = req.body || {};
      if (!importId || !columnMapping || typeof columnMapping !== 'object') {
        return res.status(400).json({
          success: false,
          error: 'BadRequest',
          message: 'importId and columnMapping are required.',
        });
      }
      const job = await bulkImportService.confirmAndStartImport(
        importId,
        columnMapping,
        { method: 'MANUAL', assignedToId: null },
        req.user!
      );
      return res.status(202).json({
        success: true,
        message: 'Import confirmed and queued into the Bulk Uploaded unassigned pool.',
        data: sanitizeBulkImportPayload(job),
      });
    } catch (err) {
      return handleError(res, err, 'Import confirmation failed.');
    }
  };

  getBulkImportStatus = async (req: Request, res: Response): Promise<Response> => {
    try {
      const job = await bulkImportService.getImportStatus(req.params.importId, req.user!);
      return res.status(200).json({
        success: true,
        data: sanitizeBulkImportPayload(job),
      });
    } catch (err) {
      return handleError(res, err, 'Failed to retrieve import status.');
    }
  };

  cancelBulkImport = async (req: Request, res: Response): Promise<Response> => {
    try {
      const job = await bulkImportService.cancelImport(req.params.importId, req.user!);
      return res.status(200).json({
        success: true,
        message: 'Import cancellation requested.',
        data: { importId: job.importId, status: job.status },
      });
    } catch (err) {
      return handleError(res, err, 'Failed to cancel import.');
    }
  };

  listBulkImportHistory = async (req: Request, res: Response): Promise<Response> => {
    try {
      const list = await bulkImportService.listImports(req.user!);
      return res.status(200).json({
        success: true,
        data: list.map((item) => sanitizeBulkImportPayload(item)),
      });
    } catch (err) {
      return handleError(res, err, 'Failed to load import history.');
    }
  };
}

export const marketingManagerController = new MarketingManagerController();
