import { Request, Response } from "express";
import { z } from "zod";
import { env } from "../../../config/env.js";
import { redactSecret } from "../providers/serpapi.provider.js";
import { leadAutomationService } from "../services/lead-automation.service.js";
import { leadAutomationScheduler } from "../jobs/lead-automation.scheduler.js";
import { leadImportService } from "../services/lead-import.service.js";

const locationSchema = z.object({
  id: z.string().trim().optional(),
  city: z.string().trim().min(1).max(80),
  locality: z.string().trim().max(80).optional(),
  state: z.string().trim().max(80).optional(),
  marketRegion: z.enum(["Delhi", "Noida", "Other NCR"]).optional(),
  country: z.string().trim().min(1).max(60).default("India"),
  enabled: z.boolean().default(true),
});

const categorySchema = z.object({
  id: z.string().trim().optional(),
  name: z.string().trim().min(1).max(80),
  keyword: z.string().trim().min(1).max(120),
  group: z.string().trim().max(80).optional(),
  enabled: z.boolean().default(false),
});

const updateConfigSchema = z.object({
  provider: z.enum(["serpapi"]).optional(),
  activeSearchEngine: z.enum(["AUTO_ROTATE", "google_maps", "google"]).optional(),
  searchMode: z
    .enum(["ALL", "BUYER_REQUIREMENT", "EXPANSION_PROSPECT", "RAW_BUSINESS_CONTACT"])
    .optional(),
  propertyFilters: z
    .array(
      z.enum([
        "COMMERCIAL",
        "RESIDENTIAL",
        "PLOT",
        "STUDIO",
        "OFFICE",
        "SHOP",
        "SHOWROOM",
        "FOOD_COURT",
        "OTHER",
        "UNKNOWN",
      ]),
    )
    .optional(),
  buyerRequirementKeywords: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
  expansionKeywords: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
  rawBusinessKeywords: z.array(z.string().trim().min(1).max(200)).max(100).optional(),
  autoImportByCategory: z
    .object({
      BUYER_REQUIREMENT: z.boolean().optional(),
      EXPANSION_PROSPECT: z.boolean().optional(),
      RAW_BUSINESS_CONTACT: z.boolean().optional(),
    })
    .optional(),
  locations: z.array(locationSchema).max(100).optional(),
  categories: z.array(categorySchema).max(100).optional(),
  customKeywords: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  maxSearchesPerRun: z.number().int().min(1).max(5).optional(),
  multiSearchApproved: z.boolean().optional(),
  processBacklogPoolOnRun: z.boolean().optional(),
  intervalHours: z.number().int().min(1).max(24).optional(),
  autoImportEnabled: z.boolean().optional(),
  dryRunMode: z.boolean().optional(),
  schedulerEnabled: z.boolean().optional(),
  isPaused: z.boolean().optional(),
  displaySettings: z
    .object({
      defaultSortMode: z.enum(["MIXED", "LATEST", "OLDEST", "CATEGORY", "LOCATION"]).optional(),
      preferredPerCategory: z.number().int().min(1).max(10).optional(),
      maxPerCategory: z.number().int().min(1).max(15).optional(),
    })
    .optional(),
});

const triggerRunSchema = z.object({
  searchEngine: z.enum(["google_maps", "google"]).optional(),
  discoveryCategory: z
    .enum(["BUYER_REQUIREMENT", "EXPANSION_PROSPECT", "RAW_BUSINESS_CONTACT"])
    .optional(),
  keyword: z.string().trim().min(1).max(160).optional(),
  location: z.string().trim().min(1).max(120).optional(),
  dryRun: z.boolean().optional(),
  autoImport: z.boolean().optional(),
});

const fetchMultiSchema = z.object({
  locations: z.array(z.string().trim().min(1).max(120)).min(1).max(14),
  discoveryCategory: z
    .enum(["BUYER_REQUIREMENT", "EXPANSION_PROSPECT", "RAW_BUSINESS_CONTACT"])
    .optional(),
  searchEngine: z.enum(["google_maps", "google"]).optional(),
  keyword: z.string().trim().min(1).max(160).optional(),
  confirmed: z.literal(true),
  dryRun: z.boolean().default(true),
});

const toggleAutoImportSchema = z.object({
  enabled: z.boolean(),
});

const verifyProspectSchema = z.object({
  verificationStatus: z.enum([
    "UNVERIFIED",
    "REVIEW_REQUIRED",
    "ADMIN_VERIFIED",
    "REJECTED",
    "EXPIRED",
  ]),
  reason: z.string().trim().max(500).optional(),
});

const importSelectedSchema = z.object({
  prospectIds: z.array(z.string().trim().min(1)).min(1).max(50),
});

const poolExportFiltersSchema = z.object({
  search: z.string().trim().max(200).optional(),
  category: z.string().trim().max(120).optional(),
  location: z.string().trim().max(120).optional(),
  provider: z.string().trim().max(60).optional(),
  searchEngine: z.string().trim().max(60).optional(),
  verificationStatus: z.string().trim().max(40).optional(),
  dateFrom: z.string().trim().max(40).optional(),
  dateTo: z.string().trim().max(40).optional(),
  poolDateFrom: z.string().trim().max(40).optional(),
  poolDateTo: z.string().trim().max(40).optional(),
});

const poolExportSchema = z.object({
  scope: z.enum(["all", "filtered", "selected"]).default("all"),
  selectedIds: z.array(z.string().trim().min(1)).max(2000).optional(),
  filters: poolExportFiltersSchema.optional(),
});

const poolPrintSchema = z.object({
  scope: z.enum(["filtered", "selected"]).default("filtered"),
  selectedIds: z.array(z.string().trim().min(1)).max(2000).optional(),
  filters: poolExportFiltersSchema.optional(),
});

function safeError(err: unknown): string {
  return redactSecret(
    err instanceof Error ? err.message : "An unexpected automation error occurred.",
    env.SERPAPI_API_KEY,
  );
}

export class LeadAutomationController {
  async getTransparency(_req: Request, res: Response) {
    try {
      const data = await leadAutomationService.getTransparencyData();
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  async fetchMultiLocations(req: Request, res: Response) {
    try {
      const parsed = fetchMultiSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          message: "Explicit confirmation and 1-14 locations are required.",
          errors: parsed.error.flatten(),
        });
      }
      const uniqueLocs = Array.from(new Set(parsed.data.locations));
      const runResults = [];
      for (const loc of uniqueLocs) {
        const result = await leadAutomationService.executeRun({
          trigger: "MANUAL_FETCH",
          location: loc,
          discoveryCategory: parsed.data.discoveryCategory,
          searchEngine: parsed.data.searchEngine,
          keyword: parsed.data.keyword,
          dryRun: parsed.data.dryRun,
          autoImport: false,
          triggeredById: req.user?.id || null,
          triggeredByName: req.user?.name || "Admin",
        });
        runResults.push({ location: loc, status: result.status, executed: result.executed });
        if (result.status === "SKIPPED_QUOTA" || result.status === "FAILED") {
          break;
        }
      }
      return res.status(200).json({
        success: true,
        message: `Completed ${runResults.length} location search(es).`,
        data: { results: runResults },
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  async getSummary(_req: Request, res: Response) {
    try {
      const summary = await leadAutomationService.getSummaryMetrics();
      return res.status(200).json({ success: true, data: summary });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  async getProviderStatus(req: Request, res: Response) {
    try {
      const refresh = String(req.query.refresh || "").toLowerCase() === "true";
      const status = await leadAutomationService.getProviderStatus(refresh);
      return res.status(200).json({ success: true, data: status });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  async testConnection(_req: Request, res: Response) {
    try {
      const status = await leadAutomationService.getProviderStatus(true);
      return res.status(200).json({
        success: status.connectionStatus === "CONNECTED",
        data: status,
        message:
          status.message ||
          (status.connectionStatus === "CONNECTED"
            ? "Connection successful."
            : "Connection check failed."),
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  async getConfig(_req: Request, res: Response) {
    try {
      const config = await leadAutomationService.getOrCreateConfig();
      return res.status(200).json({
        success: true,
        data: leadAutomationService.serializeConfig(config),
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  async updateConfig(req: Request, res: Response) {
    try {
      const parsed = updateConfigSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          message: "Invalid automation configuration payload.",
          errors: parsed.error.flatten(),
        });
      }
      const updated = await leadAutomationService.updateConfig(parsed.data, req.user);
      return res.status(200).json({
        success: true,
        message: "Lead automation configuration saved.",
        data: leadAutomationService.serializeConfig(updated),
      });
    } catch (err) {
      return res.status(400).json({ success: false, message: safeError(err) });
    }
  }

  async previewLeads(req: Request, res: Response) {
    try {
      const parsed = triggerRunSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          message: "Invalid preview request parameters.",
          errors: parsed.error.flatten(),
        });
      }
      const result = await leadAutomationService.executeRun({
        trigger: "MANUAL_PREVIEW",
        searchEngine: parsed.data.searchEngine,
        discoveryCategory: parsed.data.discoveryCategory,
        keyword: parsed.data.keyword,
        location: parsed.data.location,
        dryRun: true,
        autoImport: false,
        triggeredById: req.user?.id || null,
        triggeredByName: req.user?.name || "Admin",
      });
      return res.status(result.status === "SKIPPED_LOCKED" ? 409 : 200).json({
        success: result.executed && result.status !== "FAILED",
        data: result,
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  async fetchNow(req: Request, res: Response) {
    try {
      const parsed = triggerRunSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          message: "Invalid fetch request parameters.",
          errors: parsed.error.flatten(),
        });
      }
      const result = await leadAutomationService.executeRun({
        trigger: "MANUAL_FETCH",
        searchEngine: parsed.data.searchEngine,
        discoveryCategory: parsed.data.discoveryCategory,
        keyword: parsed.data.keyword,
        location: parsed.data.location,
        dryRun: parsed.data.dryRun,
        autoImport: parsed.data.autoImport,
        triggeredById: req.user?.id || null,
        triggeredByName: req.user?.name || "Admin",
      });
      return res.status(result.status === "SKIPPED_LOCKED" ? 409 : 200).json({
        success: result.executed && result.status !== "FAILED",
        data: result,
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  async importSelected(req: Request, res: Response) {
    try {
      const parsed = importSelectedSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          message: "Please provide between 1 and 50 valid prospectIds.",
          errors: parsed.error.flatten(),
        });
      }
      const result = await leadImportService.importSelectedProspects(parsed.data.prospectIds);
      return res.status(200).json({
        success: true,
        message: `Added ${result.imported} of ${result.attempted} eligible contact(s) to the Automation Leads pool. Zero CRM enquiries created.`,
        data: result,
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  /**
   * Lightweight live status polling endpoint (consumes ZERO SerpApi credits).
   */
  async getLiveStatus(_req: Request, res: Response) {
    try {
      const liveStatus = await leadAutomationService.getLiveStatus({
        workerActiveInProcess: leadAutomationScheduler.isActive(),
      });
      return res.status(200).json({ success: true, data: liveStatus });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  async startAutomation(req: Request, res: Response) {
    try {
      const result = await leadAutomationService.startOrResumeVerified("START", req.user);
      if (result.ok) {
        await leadAutomationScheduler.ensureRunning();
        // Trigger exactly one immediate search when transitioning from stopped/idle into running.
        // Scheduled fetching & prospect persistence are independent of Auto-Import:
        // dryRun: false keeps scheduled collection distinct from preview, autoImport: false preserves Manual Review Mode.
        if (result.shouldTriggerInitialRun) {
          void leadAutomationService
            .executeRun({
              trigger: "SCHEDULER",
              dryRun: false,
              autoImport: Boolean(result.config.autoImportEnabled),
              triggeredById: req.user?.id || null,
              triggeredByName: req.user?.name || "Admin (Start Automation)",
            })
            .catch((err) => {
              console.warn(
                "[LeadAutomationController] Initial start search warning:",
                safeError(err),
              );
            });
        }
      }
      return res.status(result.ok ? 200 : 400).json({
        success: result.ok,
        message: result.message,
        data: { config: result.config, liveStatus: result.liveStatus },
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  async pauseAutomation(req: Request, res: Response) {
    try {
      const result = await leadAutomationService.pauseAutomation(req.user);
      return res.status(200).json({
        success: true,
        message: "Lead automation paused.",
        data: result,
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  async resumeAutomation(req: Request, res: Response) {
    try {
      const result = await leadAutomationService.startOrResumeVerified("RESUME", req.user);
      if (result.ok) {
        await leadAutomationScheduler.ensureRunning();
        if (result.config.autoImportEnabled) {
          void leadAutomationService
            .triggerEligibleBacklogImportIfNeeded(req.user)
            .catch(() => {});
        }
      }
      return res.status(result.ok ? 200 : 400).json({
        success: result.ok,
        message: result.message,
        data: { config: result.config, liveStatus: result.liveStatus },
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  async getProspectById(req: Request, res: Response) {
    try {
      const doc = await leadAutomationService.getProspectById(req.params.id);
      if (!doc) {
        return res.status(404).json({ success: false, message: "Prospect not found." });
      }
      return res.status(200).json({ success: true, data: doc });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  async verifyProspect(req: Request, res: Response) {
    try {
      const parsed = verifyProspectSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          message: "Invalid verification payload.",
          errors: parsed.error.flatten(),
        });
      }
      const updated = await leadAutomationService.verifyProspect(
        req.params.id,
        parsed.data.verificationStatus,
        parsed.data.reason,
        req.user,
      );
      if (!updated) {
        return res.status(404).json({ success: false, message: "Prospect not found." });
      }
      return res.status(200).json({
        success: true,
        message: `Prospect verification updated to ${parsed.data.verificationStatus}.`,
        data: updated,
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  async listProspects(req: Request, res: Response) {
    try {
      const rawSort =
        typeof req.query.sortMode === "string"
          ? req.query.sortMode.trim().toUpperCase()
          : undefined;
      const sortMode =
        rawSort && ["MIXED", "LATEST", "OLDEST", "CATEGORY", "LOCATION"].includes(rawSort)
          ? (rawSort as "MIXED" | "LATEST" | "OLDEST" | "CATEGORY" | "LOCATION")
          : undefined;

      const result = await leadAutomationService.listProspects({
        search: typeof req.query.search === "string" ? req.query.search : undefined,
        status: typeof req.query.status === "string" ? req.query.status : undefined,
        leadType: typeof req.query.leadType === "string" ? req.query.leadType : undefined,
        verificationStatus:
          typeof req.query.verificationStatus === "string"
            ? req.query.verificationStatus
            : undefined,
        propertyType:
          typeof req.query.propertyType === "string" ? req.query.propertyType : undefined,
        requirementType:
          typeof req.query.requirementType === "string"
            ? req.query.requirementType
            : undefined,
        hasWebsite: req.query.hasWebsite === "true",
        hasExpansionEvidence: req.query.hasExpansionEvidence === "true",
        location: typeof req.query.location === "string" ? req.query.location : undefined,
        category: typeof req.query.category === "string" ? req.query.category : undefined,
        provider: typeof req.query.provider === "string" ? req.query.provider : undefined,
        searchEngine:
          typeof req.query.searchEngine === "string" ? req.query.searchEngine : undefined,
        dateFrom: typeof req.query.dateFrom === "string" ? req.query.dateFrom : undefined,
        dateTo: typeof req.query.dateTo === "string" ? req.query.dateTo : undefined,
        sortMode,
        mixSeed: typeof req.query.mixSeed === "string" ? req.query.mixSeed : undefined,
        snapshotAt: typeof req.query.snapshotAt === "string" ? req.query.snapshotAt : undefined,
        preferredPerCategory: req.query.preferredPerCategory
          ? Number(req.query.preferredPerCategory)
          : undefined,
        maxPerCategory: req.query.maxPerCategory
          ? Number(req.query.maxPerCategory)
          : undefined,
        page: req.query.page ? Number(req.query.page) : 1,
        limit: req.query.limit ? Number(req.query.limit) : 20,
      });
      return res.status(200).json({ success: true, data: result });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  async listRuns(req: Request, res: Response) {
    try {
      const result = await leadAutomationService.listRuns({
        status: typeof req.query.status === "string" ? req.query.status : undefined,
        page: req.query.page ? Number(req.query.page) : 1,
        limit: req.query.limit ? Number(req.query.limit) : 15,
      });
      return res.status(200).json({ success: true, data: result });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  async toggleAutoImport(req: Request, res: Response) {
    try {
      const parsed = toggleAutoImportSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          message: "Invalid Auto Import toggle payload.",
          errors: parsed.error.flatten(),
        });
      }
      const result = await leadAutomationService.toggleAutoImport(
        parsed.data.enabled,
        req.user,
      );
      return res.status(200).json({
        success: true,
        message: result.message,
        data: result,
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  async getAutoImportStatus(_req: Request, res: Response) {
    try {
      const [backlogImport, summary, config] = await Promise.all([
        Promise.resolve(leadAutomationService.getBacklogAutoImportProgress()),
        leadAutomationService.getSummaryMetrics(),
        leadAutomationService.getOrCreateConfig(),
      ]);
      return res.status(200).json({
        success: true,
        data: {
          autoImportEnabled: Boolean(config.autoImportEnabled),
          backlogImport,
          summary,
        },
      });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  /**
   * Lists eligible automation contacts from the separate AutomationProspect calling pool.
   * Admin-only (enforced by router middleware). NEVER queries CRM Enquiry documents.
   */
  async listCallingPool(req: Request, res: Response) {
    try {
      const rawSort =
        typeof req.query.sortMode === "string"
          ? req.query.sortMode.trim().toUpperCase()
          : undefined;
      const sortMode =
        rawSort && ["MIXED", "LATEST", "OLDEST", "CATEGORY", "LOCATION"].includes(rawSort)
          ? (rawSort as "MIXED" | "LATEST" | "OLDEST" | "CATEGORY" | "LOCATION")
          : undefined;

      const result = await leadAutomationService.listCallingPool({
        search: typeof req.query.search === "string" ? req.query.search : undefined,
        category: typeof req.query.category === "string" ? req.query.category : undefined,
        location: typeof req.query.location === "string" ? req.query.location : undefined,
        provider: typeof req.query.provider === "string" ? req.query.provider : undefined,
        searchEngine:
          typeof req.query.searchEngine === "string" ? req.query.searchEngine : undefined,
        verificationStatus:
          typeof req.query.verificationStatus === "string"
            ? req.query.verificationStatus
            : undefined,
        conversionStatus:
          typeof req.query.conversionStatus === "string"
            ? req.query.conversionStatus
            : undefined,
        dateFrom: typeof req.query.dateFrom === "string" ? req.query.dateFrom : undefined,
        dateTo: typeof req.query.dateTo === "string" ? req.query.dateTo : undefined,
        poolDateFrom:
          typeof req.query.poolDateFrom === "string" ? req.query.poolDateFrom : undefined,
        poolDateTo:
          typeof req.query.poolDateTo === "string" ? req.query.poolDateTo : undefined,
        sortMode,
        mixSeed: typeof req.query.mixSeed === "string" ? req.query.mixSeed : undefined,
        page: req.query.page ? Number(req.query.page) : 1,
        limit: req.query.limit ? Number(req.query.limit) : 20,
      });
      return res.status(200).json({ success: true, data: result });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  /**
   * Returns independent calling-pool counts (unconverted, converted, total).
   * Admin-only. Never mixed into CRM Unassigned Leads counts.
   */
  async getCallingPoolCount(_req: Request, res: Response) {
    try {
      const counts = await leadAutomationService.getCallingPoolCount();
      return res.status(200).json({ success: true, data: counts });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  /**
   * Admin-only Excel (.xlsx) export of eligible automation contacts for offline calling.
   * Never creates CRM enquiries, never assigns leads, never consumes SerpApi credits.
   */
  async exportCallingPoolExcel(req: Request, res: Response) {
    try {
      const rawPayload =
        req.method === "GET"
          ? {
              scope:
                typeof req.query.scope === "string" ? req.query.scope : "filtered",
              filters: {
                search: typeof req.query.search === "string" ? req.query.search : undefined,
                category:
                  typeof req.query.category === "string" ? req.query.category : undefined,
                location:
                  typeof req.query.location === "string" ? req.query.location : undefined,
                provider:
                  typeof req.query.provider === "string" ? req.query.provider : undefined,
                searchEngine:
                  typeof req.query.searchEngine === "string"
                    ? req.query.searchEngine
                    : undefined,
                verificationStatus:
                  typeof req.query.verificationStatus === "string"
                    ? req.query.verificationStatus
                    : undefined,
                dateFrom:
                  typeof req.query.dateFrom === "string" ? req.query.dateFrom : undefined,
                dateTo: typeof req.query.dateTo === "string" ? req.query.dateTo : undefined,
                poolDateFrom:
                  typeof req.query.poolDateFrom === "string"
                    ? req.query.poolDateFrom
                    : undefined,
                poolDateTo:
                  typeof req.query.poolDateTo === "string"
                    ? req.query.poolDateTo
                    : undefined,
              },
            }
          : req.body || {};

      const parsed = poolExportSchema.safeParse(rawPayload);
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          message: "Invalid calling pool export request.",
          errors: parsed.error.flatten(),
        });
      }

      const { buffer, exportedCount, filename } =
        await leadAutomationService.exportCallingPoolExcel(parsed.data);

      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.setHeader("X-Export-Count", String(exportedCount));
      res.setHeader("X-Export-Filename", filename);
      res.setHeader(
        "Access-Control-Expose-Headers",
        "Content-Disposition, X-Export-Count, X-Export-Filename",
      );
      return res.status(200).send(buffer);
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }

  /**
   * Admin-only sanitized printable calling sheet payload (A4 print view).
   * Excludes DNC, converted, rejected, and invalid phone contacts.
   */
  async getCallingPoolPrintData(req: Request, res: Response) {
    try {
      const parsed = poolPrintSchema.safeParse(req.body || {});
      if (!parsed.success) {
        return res.status(400).json({
          success: false,
          message: "Invalid print request payload.",
          errors: parsed.error.flatten(),
        });
      }
      const data = await leadAutomationService.getCallingPoolPrintData(parsed.data);
      return res.status(200).json({ success: true, data });
    } catch (err) {
      return res.status(500).json({ success: false, message: safeError(err) });
    }
  }
}

export const leadAutomationController = new LeadAutomationController();
