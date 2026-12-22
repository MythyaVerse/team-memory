import { accessSync, constants, statSync } from "node:fs";
import { type AppConfig } from "./config";
import { parseConsolidationRequest } from "./consolidation";
import { runDistill } from "./distill";
import { createDistillModel, type DistillModel } from "./distill-model";
import { snapshotMemoryHealth } from "./memory-health";
import { qualityRetentionDays, trimQualityRows, trimUnauthenticatedEvents } from "./quality-retention";
import { recallEvalOptionsFromEnv, runRecallEval, storeRecallEvalRun } from "./recall-eval";
import { detectMisfiled, misfileOptionsFromEnv } from "./memory-misfiled";
import type { MemoryRepository } from "./repository";

function casesFileProblem(path: string): "missing" | "unreadable" | undefined {
  try {
    if (!statSync(path).isFile()) return "unreadable";
    accessSync(path, constants.R_OK);
    return undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
  }
}

const DEDUPE_TASK = "dedupe";
const EXPIRY_BACKFILL_TASK = "expiry-backfill";
const ARCHIVE_TASK = "archive";
const RULE_EXPIRY_TASK = "rule-expiry";
const RULE_EXPIRY_INTERVAL_MS = 86_400_000;
const HEALTH_SNAPSHOT_TASK = "health-snapshot";
const HEALTH_SNAPSHOT_INTERVAL_MS = 86_400_000;
const MISFILE_TASK = "misfile-detect";
const MISFILE_INTERVAL_MS = 86_400_000;
const QUALITY_RETENTION_TASK = "quality_retention";
const QUALITY_RETENTION_INTERVAL_MS = 86_400_000;
const RECALL_EVAL_TASK = "recall_eval";
const RECALL_EVAL_INTERVAL_MS = 86_400_000;
const ANCHOR_BACKFILL_BATCH = 500;
const EMBEDDING_BACKFILL_BATCH = 1920;

export class ConsolidationWorker {
  private timer: NodeJS.Timeout | undefined;
  private embedTimer: NodeJS.Timeout | undefined;
  private embedInFlight: Promise<void> = Promise.resolve();
  private stopped = false;
  private inFlight: Promise<void> = Promise.resolve();
  private lastPurgeAt = 0;
  private lastDistillAt: number | undefined;
  private readonly distillModel: DistillModel | undefined;
  private readonly warnedCasesFiles = new Set<string>();
  private readonly now: () => Date;

  constructor(
    private readonly repo: MemoryRepository,
    private readonly config: AppConfig,
    options: { now?: () => Date } = {}
  ) {
    this.now = options.now ?? (() => new Date());
    this.distillModel = createDistillModel(config.distill);
  }

  start(): void {
    if (!this.config.consolidation.enabled) {
      console.log("[consolidation] worker disabled (MEMORY_CONSOLIDATION_ENABLED=false)");
      if (this.config.embedding) this.scheduleEmbeddings(0);
      return;
    }
    console.log(`[consolidation] worker started (interval ${this.config.consolidation.intervalMs}ms)`);
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.embedTimer) clearTimeout(this.embedTimer);
    await Promise.all([this.inFlight, this.embedInFlight]);
  }

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.inFlight = this.runOnce().finally(() => this.schedule(this.config.consolidation.intervalMs));
    }, delayMs);
  }

  async runOnce(): Promise<void> {
    try {
      if (this.config.consolidation.expirySweep) {
        const swept = await this.repo.expireDueMemories({});
        if (swept.expired > 0) console.log(`[consolidation] expiry sweep marked ${swept.expired} memories expired`);
      }

      await this.purgeDeletedIfDue();
      await this.scheduleCleanupIfDue();
      await this.backfillAnchors();
      await this.backfillEmbeddings();

      for (let processed = 0; processed < this.config.consolidation.batch; processed++) {
        const job = await this.repo.claimNextConsolidationJob();
        if (!job) break;
        await this.processJob(job);
      }

      await this.distillIfDue();
      await this.measureRecallIfDue();
    } catch (error) {
      console.error("[consolidation] tick failed", error);
    }
  }

  private async distillIfDue(): Promise<void> {
    const settings = this.config.distill;
    if (!this.distillModel) return;
    const now = Date.now();
    if (this.lastDistillAt !== undefined && now - this.lastDistillAt < settings.intervalMs) return;
    this.lastDistillAt = now;
    try {
      const tally = await runDistill(this.repo.pool, this.repo, this.distillModel, settings, new Date(now));
      const taken = Object.values(tally).reduce((sum, count) => sum + count, 0);
      if (taken > 0) console.log("[distill] sessions taken", tally);
    } catch (error) {
      console.error("[distill] run failed", error);
    }
  }

  private async purgeDeletedIfDue(): Promise<void> {
    const hours = this.config.consolidation.purgeDeletedAfterHours;
    if (hours <= 0) return;
    const now = Date.now();
    if (now - this.lastPurgeAt < this.config.consolidation.purgeIntervalMs) return;
    this.lastPurgeAt = now;
    try {
      const purged = await this.repo.purgeDeleted(hours);
      if (purged > 0) {
        console.log(`[consolidation] purged ${purged} soft-deleted memories older than ${hours}h`);
      }
    } catch (error) {
      console.error("[consolidation] purge failed", error);
    }
  }

  private async scheduleCleanupIfDue(): Promise<void> {
    const { dedupeIntervalMs, expiryBackfillIntervalMs, archiveIntervalMs } = this.config.consolidation;
    let tenants: string[];
    try {
      tenants = await this.repo.listActiveTenants();
    } catch (error) {
      console.error("[consolidation] scheduled cleanup failed", error);
      return;
    }
    await this.expireByRule(tenants);
    await this.detectMisfiled(tenants);
    await this.snapshotHealth(tenants);
    await this.trimQualityLogs(tenants);
    try {
      if (dedupeIntervalMs > 0) await this.queueDedupe(await this.dueTenants(tenants, DEDUPE_TASK, dedupeIntervalMs));
      if (expiryBackfillIntervalMs > 0) {
        await this.backfillExpiry(await this.dueTenants(tenants, EXPIRY_BACKFILL_TASK, expiryBackfillIntervalMs));
      }
      if (archiveIntervalMs > 0) await this.archiveUnread(await this.dueTenants(tenants, ARCHIVE_TASK, archiveIntervalMs));
    } catch (error) {
      console.error("[consolidation] scheduled cleanup failed", error);
    }
  }

  private scheduleEmbeddings(delayMs: number): void {
    if (this.stopped) return;
    this.embedTimer = setTimeout(() => {
      this.embedInFlight = this.backfillEmbeddings().finally(() => this.scheduleEmbeddings(this.config.consolidation.intervalMs || 60_000));
    }, delayMs);
    this.embedTimer.unref?.();
  }

  private async backfillEmbeddings(): Promise<void> {
    if (!this.config.embedding) return;
    try {
      const filled = await this.repo.backfillEmbeddings(EMBEDDING_BACKFILL_BATCH);
      if (filled > 0) console.log(`[consolidation] embeddings given to ${filled} rows`);
    } catch (error) {
      console.error("[consolidation] embedding backfill failed", error instanceof Error ? error.message : "unknown error");
    }
  }

  private async backfillAnchors(): Promise<void> {
    try {
      const filled = await this.repo.backfillAnchors(ANCHOR_BACKFILL_BATCH);
      if (filled > 0) console.log(`[consolidation] anchors given to ${filled} memories`);
    } catch (error) {
      console.error("[consolidation] anchors backfill failed", error);
    }
  }

  private async dueTenants(tenants: string[], task: string, intervalMs: number): Promise<string[]> {
    if (!tenants.length) return [];
    const lastRuns = await this.repo.getLastRuns(tenants, task);
    const now = Date.now();
    return tenants.filter((tenantId) => {
      const last = lastRuns.get(tenantId);
      return last === undefined || now - last >= intervalMs;
    });
  }

  private async queueDedupe(due: string[]): Promise<void> {
    if (!due.length) return;
    const open = await this.repo.tenantsWithOpenDedupeJob(due);
    for (const tenantId of due) {
      if (open.has(tenantId)) continue;
      const job = await this.repo.enqueueConsolidationJob({
        tenantId,
        source: "scheduled",
        request: { type: "dedupe", tenantId }
      });
      await this.repo.recordLastRun(tenantId, DEDUPE_TASK, new Date());
      console.log(`[consolidation] queued dedupe job ${job.id} for tenant ${tenantId}`);
    }
  }

  private async backfillExpiry(due: string[]): Promise<void> {
    for (const tenantId of due) {
      const result = await this.repo.backfillExpiry({ tenantId, apply: true });
      await this.repo.recordLastRun(tenantId, EXPIRY_BACKFILL_TASK, new Date());
      console.log(`[consolidation] expiry backfill for tenant ${tenantId} gave ${result.updated} memories an expiry`);
    }
  }

  private async expireByRule(tenants: string[]): Promise<void> {
    try {
      for (const tenantId of await this.dueTenants(tenants, RULE_EXPIRY_TASK, RULE_EXPIRY_INTERVAL_MS)) {
        const expired = await this.repo.expireByRule({ tenantId });
        if (expired === 0) continue;
        await this.repo.recordLastRun(tenantId, RULE_EXPIRY_TASK, new Date());
        console.log(`[consolidation] gave ${expired} old handoffs and checkpoints an expiry for tenant ${tenantId}`);
      }
    } catch (error) {
      console.error("[consolidation] rule expiry failed", error);
    }
  }

  private async detectMisfiled(tenants: string[]): Promise<void> {
    let due: string[];
    try {
      due = await this.dueTenants(tenants, MISFILE_TASK, MISFILE_INTERVAL_MS);
    } catch (error) {
      console.error("[consolidation] misfile detection failed", error);
      return;
    }
    const options = misfileOptionsFromEnv();
    for (const tenantId of due) {
      try {
        const result = await detectMisfiled(this.repo.pool, tenantId, options);
        if (result.scanned === 0) continue;
        await this.repo.recordLastRun(tenantId, MISFILE_TASK, new Date());
        if (result.flagged || result.moved) {
          console.log(`[consolidation] flagged ${result.flagged} and moved ${result.moved} misfiled memories of tenant ${tenantId}`);
        }
      } catch (error) {
        console.error(`[consolidation] misfile detection failed for tenant ${tenantId}`, error);
      }
    }
  }

  private async snapshotHealth(tenants: string[]): Promise<void> {
    try {
      for (const tenantId of await this.dueTenants(tenants, HEALTH_SNAPSHOT_TASK, HEALTH_SNAPSHOT_INTERVAL_MS)) {
        const projects = await snapshotMemoryHealth(this.repo.pool, tenantId);
        if (projects === 0) continue;
        await this.repo.recordLastRun(tenantId, HEALTH_SNAPSHOT_TASK, new Date());
        console.log(`[consolidation] stored memory health for ${projects} projects of tenant ${tenantId}`);
      }
    } catch (error) {
      console.error("[consolidation] memory health snapshot failed", error);
    }
  }

  private async trimQualityLogs(tenants: string[]): Promise<void> {
    const days = qualityRetentionDays();
    if (days === 0) return;
    let due: string[];
    try {
      due = await this.dueTenants(tenants, QUALITY_RETENTION_TASK, QUALITY_RETENTION_INTERVAL_MS);
    } catch (error) {
      console.error("[consolidation] quality retention failed", error);
      return;
    }
    for (const tenantId of due) {
      try {
        const now = this.now();
        const removed = await trimQualityRows(this.repo.pool, tenantId, days, now) + await trimUnauthenticatedEvents(this.repo.pool, days, now);
        await this.repo.recordLastRun(tenantId, QUALITY_RETENTION_TASK, new Date());
        if (removed > 0) console.log(`[consolidation] removed ${removed} quality rows older than ${days} days for tenant ${tenantId}`);
      } catch (error) {
        console.error(`[consolidation] quality retention failed for tenant ${tenantId}`, error);
      }
    }
  }

  private async measureRecallIfDue(): Promise<void> {
    const options = recallEvalOptionsFromEnv();
    if (!options) return;
    const problem = casesFileProblem(options.casesPath);
    if (problem && !this.warnedCasesFiles.has(options.casesPath)) {
      this.warnedCasesFiles.add(options.casesPath);
      console.warn(`[consolidation] recall test for tenant ${options.tenantId}: the cases file ${options.casesPath} is ${problem}`);
    }
    if (problem === "missing") return;
    try {
      if (!(await this.dueTenants([options.tenantId], RECALL_EVAL_TASK, RECALL_EVAL_INTERVAL_MS)).length) return;
      const run = await runRecallEval(this.repo, options);
      await storeRecallEvalRun(this.repo.pool, run, new Date());
      await this.repo.recordLastRun(options.tenantId, RECALL_EVAL_TASK, new Date());
      console.log(`[consolidation] recall test for tenant ${options.tenantId}: ${run.error ? `failed (${run.error})` : `${run.cases} cases, hit@5 ${run.scores?.hit5}`}`);
    } catch (error) {
      console.error("[consolidation] recall test failed", error);
    }
  }

  private async archiveUnread(due: string[]): Promise<void> {
    for (const tenantId of due) {
      const archived = await this.repo.archiveUnread({ tenantId });
      await this.repo.recordLastRun(tenantId, ARCHIVE_TASK, new Date());
      console.log(`[consolidation] archived ${archived} unread episodic memories for tenant ${tenantId}`);
    }
  }

  private async processJob(job: Record<string, unknown>): Promise<void> {
    const id = job.id as string;
    try {
      const request = { ...parseConsolidationRequest(job.request), tenantId: job.tenant_id as string };
      const result = await this.repo.runConsolidation(request);
      await this.repo.completeConsolidationJob(id, result);
      console.log(`[consolidation] job ${id} completed`, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.repo.failConsolidationJob(id, message);
      console.error(`[consolidation] job ${id} failed: ${message}`);
    }
  }
}
