import crypto from "node:crypto";
import { env } from "../../../config/env.js";
import {
  DEFAULT_AUTOMATION_CONFIG_KEY,
  DEFAULT_INTERVAL_HOURS,
  DEFAULT_SCHEDULE_SLOTS,
  DEFAULT_TIMEZONE,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_STALE_THRESHOLD_MS,
  getIstBuckets,
} from "../config/lead-automation.defaults.js";
import { AutomationConfig } from "../models/automation-config.model.js";
import {
  computeNextScheduledRun,
  leadAutomationService,
} from "../services/lead-automation.service.js";
import { LeadAutomationSearchEngineKey } from "../types/lead-automation.types.js";

export const SCHEDULER_POLL_MS = 60_000;
export { HEARTBEAT_INTERVAL_MS, HEARTBEAT_STALE_THRESHOLD_MS };
const MAX_BACKOFF_MS = 5 * 60_000;

/**
 * Independent 24/7 background scheduler for Lead Automation.
 *
 * Key reliability guarantees:
 * - Heartbeat runs on an INDEPENDENT 30-second interval, completely decoupled from
 *   the 4-hour SerpApi search interval so idle waiting never looks "offline".
 * - Heartbeat & health checks consume ZERO SerpApi search credits.
 * - Restores persisted Admin `schedulerEnabled: true && !isPaused` state on backend
 *   restart even when env flags are false (never overrides an intentional Admin pause!).
 * - Bounded exponential backoff with jitter on transient DB errors.
 * - Prevents duplicate execution across multiple instances via atomic `lastSlotKey` claim.
 */
export class LeadAutomationScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private isTickRunning = false;
  private isFetchingRun = false;
  private isHeartbeatRunning = false;
  private heartbeatFailures = 0;
  private lastRecoveryAt: Date | null = null;
  readonly workerOwner = `worker_${process.pid}_${crypto.randomBytes(3).toString("hex")}`;

  isActive(): boolean {
    return Boolean(this.heartbeatTimer);
  }

  isSchedulerTimerActive(): boolean {
    return Boolean(this.timer);
  }

  getLastRecoveryAt(): Date | null {
    return this.lastRecoveryAt;
  }

  private computeBackoffMs(attempt: number): number {
    const base = Math.min(MAX_BACKOFF_MS, 2_000 * Math.pow(2, Math.min(attempt, 7)));
    const jitter = Math.floor(Math.random() * 1_000);
    return base + jitter;
  }

  async writeHeartbeat(now: Date = new Date()): Promise<boolean> {
    if (this.isHeartbeatRunning) return false;
    this.isHeartbeatRunning = true;
    try {
      const updateSet: Record<string, unknown> = {
        workerOwner: this.workerOwner,
        workerStatus: this.isFetchingRun ? "FETCHING" : "ONLINE",
        workerHeartbeatAt: now,
      };
      if (this.lastRecoveryAt) {
        updateSet.lastRecoveryAt = this.lastRecoveryAt;
      }
      await AutomationConfig.updateOne(
        {
          configKey: DEFAULT_AUTOMATION_CONFIG_KEY,
          $or: [
            { workerHeartbeatAt: null },
            { workerHeartbeatAt: { $exists: false } },
            { workerHeartbeatAt: { $lte: now } },
          ],
        },
        { $set: updateSet },
      );
      this.heartbeatFailures = 0;
      return true;
    } catch (err) {
      this.heartbeatFailures++;
      console.warn(
        `[LeadAutomationScheduler] Heartbeat write failed (attempt ${this.heartbeatFailures}):`,
        err instanceof Error ? err.message : err,
      );
      return false;
    } finally {
      this.isHeartbeatRunning = false;
    }
  }

  /**
   * Called on backend boot. Always checks MongoDB persisted Admin state so
   * previously running automation recovers automatically after restart, while
   * intentionally paused automation stays strictly paused.
   */
  start(): void {
    if (env.NODE_ENV === "test") return;
    void this.restoreFromPersistedState();
  }

  async restoreFromPersistedState(attempt = 0): Promise<boolean> {
    if (env.NODE_ENV === "test") return false;
    try {
      const config = await leadAutomationService.getOrCreateConfig();
      const shouldRun =
        (Boolean(config.schedulerEnabled) && !config.isPaused && !config.creditsExhausted) ||
        Boolean(env.LEAD_AUTOMATION_SCHEDULER_ENABLED);

      if (shouldRun) {
        await leadAutomationService.recoverInterruptedRuns().catch((recErr) => {
          console.warn("[LeadAutomationScheduler] Interrupted run recovery warning:", recErr);
        });
        this.lastRecoveryAt = new Date();
        await this.ensureRunning();
        console.log(
          `[LeadAutomationScheduler] Restored active worker ${this.workerOwner} from persisted state (no extra credit consumed).`,
        );
        return true;
      }

      // Keep worker paused when Admin intentionally paused or never started it
      await AutomationConfig.updateOne(
        { configKey: DEFAULT_AUTOMATION_CONFIG_KEY },
        {
          $set: {
            workerStatus: "STOPPED",
          },
        },
      );
      return false;
    } catch (err) {
      const maxAttempts = 5;
      if (attempt < maxAttempts) {
        const delayMs = this.computeBackoffMs(attempt);
        console.warn(
          `[LeadAutomationScheduler] Restore failed (attempt ${attempt + 1}/${maxAttempts}), retrying in ${delayMs}ms:`,
          err instanceof Error ? err.message : err,
        );
        this.retryTimer = setTimeout(() => {
          void this.restoreFromPersistedState(attempt + 1);
        }, delayMs);
        if (typeof this.retryTimer.unref === "function") {
          this.retryTimer.unref();
        }
      } else {
        console.error("[LeadAutomationScheduler] Exhausted startup recovery retries.");
      }
      return false;
    }
  }

  /**
   * Ensures the independent 30s heartbeat and 60s slot poll timers are active.
   * Idempotent: repeated Start clicks never create duplicate timers or workers.
   */
  async ensureRunning(): Promise<boolean> {
    if (env.NODE_ENV === "test") {
      return false;
    }
    if (!this.timer) {
      this.timer = setInterval(() => {
        void this.tick();
      }, SCHEDULER_POLL_MS);
      if (typeof this.timer.unref === "function") {
        this.timer.unref();
      }
      console.log(
        `[LeadAutomationScheduler] Worker ${this.workerOwner} started (60s slot poll, 30s independent heartbeat).`,
      );
    }

    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        void this.writeHeartbeat();
      }, HEARTBEAT_INTERVAL_MS);
      if (typeof this.heartbeatTimer.unref === "function") {
        this.heartbeatTimer.unref();
      }
    }

    await this.writeHeartbeat();
    return true;
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  async tick(now: Date = new Date()): Promise<{ triggered: boolean; reason?: string }> {
    if (this.isTickRunning) {
      return { triggered: false, reason: "Local tick already running." };
    }
    this.isTickRunning = true;

    try {
      const config = await leadAutomationService.getOrCreateConfig();
      if (!config.schedulerEnabled || config.isPaused) {
        return { triggered: false, reason: "Scheduler disabled or paused by Admin." };
      }

      if (config.creditsExhausted) {
        return { triggered: false, reason: "SerpApi credits exhausted." };
      }

      // Independent heartbeat refresh (zero SerpApi credit cost)
      await this.writeHeartbeat(now);

      const timeZone = config.timezone || DEFAULT_TIMEZONE;
      const { dayKey, hourIst } = getIstBuckets(now, timeZone);
      const intervalHours = Math.max(1, config.intervalHours || DEFAULT_INTERVAL_HOURS);
      const isDueHour = hourIst % intervalHours === 0;
      const isOverdueNextRun = Boolean(
        config.nextScheduledRunAt && now.getTime() >= new Date(config.nextScheduledRunAt).getTime(),
      );
      if (!isDueHour && !isOverdueNextRun) {
        return {
          triggered: false,
          reason: `Waiting for next scheduled slot (current IST hour: ${hourIst}).`,
        };
      }

      const slotKey = `${dayKey}T${String(hourIst).padStart(2, "0")}`;
      if (config.lastSlotKey === slotKey) {
        return { triggered: false, reason: `Slot ${slotKey} already executed.` };
      }

      // Atomic slot claim prevents multi-instance duplicate execution
      const claimed = await AutomationConfig.findOneAndUpdate(
        {
          configKey: DEFAULT_AUTOMATION_CONFIG_KEY,
          lastSlotKey: { $ne: slotKey },
        },
        {
          $set: {
            lastSlotKey: slotKey,
            lastAttemptedRunAt: now,
            nextScheduledRunAt: computeNextScheduledRun(intervalHours, now),
          },
        },
        { new: true },
      );

      if (!claimed) {
        return { triggered: false, reason: `Slot ${slotKey} claimed by another instance.` };
      }

      const slotDef = DEFAULT_SCHEDULE_SLOTS.find((s) => s.hourIst === hourIst);
      const searchEngine: LeadAutomationSearchEngineKey | undefined =
        claimed.activeSearchEngine === "AUTO_ROTATE"
          ? slotDef?.searchEngine || "google_maps"
          : claimed.activeSearchEngine;

      // Fetching & AutomationProspect persistence are strictly independent of Auto-Import.
      // Passing dryRun: false ensures scheduled collection mode is distinct from MANUAL_PREVIEW,
      // while autoImport respects the Admin toggle and env flag (default false = Manual Review Mode).
      const shouldAutoImport = Boolean(claimed.autoImportEnabled);
      this.isFetchingRun = true;
      const result = await leadAutomationService.executeRun({
        trigger: "SCHEDULER",
        searchEngine,
        dryRun: false,
        autoImport: shouldAutoImport,
        triggeredByName: "System Scheduler (24/7)",
      });

      return {
        triggered: result.executed,
        reason: "reason" in result ? result.reason : result.status,
      };
    } catch (err) {
      console.error(
        "[LeadAutomationScheduler] Tick error:",
        err instanceof Error ? err.message : err,
      );
      return { triggered: false, reason: "Scheduler tick encountered an error." };
    } finally {
      this.isFetchingRun = false;
      this.isTickRunning = false;
    }
  }
}

export const leadAutomationScheduler = new LeadAutomationScheduler();
