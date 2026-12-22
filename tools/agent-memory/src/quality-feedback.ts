import type { Pool } from "pg";
import { z } from "zod";

export const FEEDBACK_VERDICTS = ["helpful", "wrong", "stale"] as const;
export const FEEDBACK_NOTE_MAX = 500;
const COUNTER_MAX = 100_000;
const WINDOW_MS = 30 * 86_400_000;
const FUTURE_SLACK_MS = 5 * 60_000;

export async function migrateQualityFeedback(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS memory_feedback (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      memory_id uuid NOT NULL,
      user_id text NOT NULL,
      verdict text NOT NULL CHECK (verdict IN ('helpful','wrong','stale')),
      note text CHECK (char_length(note) <= ${FEEDBACK_NOTE_MAX}),
      source text,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS memory_feedback_tenant_memory_idx
      ON memory_feedback (tenant_id, memory_id);
    CREATE INDEX IF NOT EXISTS memory_feedback_tenant_created_idx
      ON memory_feedback (tenant_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS memory_client_reports (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      user_id text,
      machine_id text,
      client_version text,
      period_start timestamptz NOT NULL,
      period_end timestamptz NOT NULL,
      recall_timeouts integer NOT NULL CHECK (recall_timeouts BETWEEN 0 AND ${COUNTER_MAX}),
      network_errors integer NOT NULL CHECK (network_errors BETWEEN 0 AND ${COUNTER_MAX}),
      other_errors integer NOT NULL CHECK (other_errors BETWEEN 0 AND ${COUNTER_MAX}),
      pending_writes integer NOT NULL CHECK (pending_writes BETWEEN 0 AND ${COUNTER_MAX}),
      rejected_writes integer NOT NULL CHECK (rejected_writes BETWEEN 0 AND ${COUNTER_MAX}),
      oldest_pending_at timestamptz,
      received_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS memory_client_reports_tenant_received_idx
      ON memory_client_reports (tenant_id, received_at DESC);
  `);
}

export const feedbackBody = z.object({
  verdict: z.enum(FEEDBACK_VERDICTS),
  note: z.string().max(FEEDBACK_NOTE_MAX).refine((text) => !text.includes("\u0000")).optional(),
  tenantId: z.string().optional()
}).strict();

const moment = z.string().datetime({ offset: true });
const counter = z.number().int().min(0).max(COUNTER_MAX);
const reportBody = z.object({
  periodStart: moment,
  periodEnd: moment,
  recallTimeouts: counter,
  networkErrors: counter,
  otherErrors: counter,
  pendingWrites: counter,
  rejectedWrites: counter,
  oldestPendingAt: moment.optional(),
  tenantId: z.string().optional()
}).strict();

export type ClientReport = {
  periodStart: Date; periodEnd: Date; recallTimeouts: number; networkErrors: number; otherErrors: number;
  pendingWrites: number; rejectedWrites: number; oldestPendingAt: Date | null;
};

export type Invalid = { ok: false; fields: string[] };

export const invalidFields = (error: z.ZodError): string[] =>
  [...new Set(error.issues.flatMap((issue) => issue.path.length ? [String(issue.path[0])] : issue.code === "unrecognized_keys" ? issue.keys : ["body"]))];

export function parseClientReport(raw: unknown, now = Date.now()): { ok: true; report: ClientReport } | Invalid {
  const parsed = reportBody.safeParse(raw);
  if (!parsed.success) return { ok: false, fields: invalidFields(parsed.error) };
  const body = parsed.data;
  const start = Date.parse(body.periodStart);
  const end = Date.parse(body.periodEnd);
  const oldest = body.oldestPendingAt === undefined ? null : Date.parse(body.oldestPendingAt);
  const fields = [
    ...(Number.isFinite(start) && start >= now - WINDOW_MS && start <= end ? [] : ["periodStart"]),
    ...(Number.isFinite(end) && end >= start && end <= now + FUTURE_SLACK_MS ? [] : ["periodEnd"]),
    ...(oldest === null || (Number.isFinite(oldest) && oldest <= now + FUTURE_SLACK_MS) ? [] : ["oldestPendingAt"])
  ];
  if (fields.length) return { ok: false, fields };
  return { ok: true, report: {
    periodStart: new Date(start), periodEnd: new Date(end), oldestPendingAt: oldest === null ? null : new Date(oldest),
    recallTimeouts: body.recallTimeouts, networkErrors: body.networkErrors, otherErrors: body.otherErrors,
    pendingWrites: body.pendingWrites, rejectedWrites: body.rejectedWrites
  } };
}

export async function recordFeedback(pool: Pool, row: {
  tenantId: string; memoryId: string; userId: string; verdict: string; note: string | null; source: string;
}): Promise<string> {
  const stored = await pool.query(
    `INSERT INTO memory_feedback (tenant_id, memory_id, user_id, verdict, note, source)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [row.tenantId, row.memoryId, row.userId, row.verdict, row.note, row.source]
  );
  return String(stored.rows[0].id);
}

export async function recordClientReport(pool: Pool, row: {
  tenantId: string; userId: string | null; machineId: string | null; clientVersion: string | null; report: ClientReport;
}): Promise<void> {
  const r = row.report;
  await pool.query(
    `INSERT INTO memory_client_reports
       (tenant_id, user_id, machine_id, client_version, period_start, period_end, recall_timeouts, network_errors,
        other_errors, pending_writes, rejected_writes, oldest_pending_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [row.tenantId, row.userId, row.machineId, row.clientVersion, r.periodStart, r.periodEnd, r.recallTimeouts, r.networkErrors,
      r.otherErrors, r.pendingWrites, r.rejectedWrites, r.oldestPendingAt]
  );
}
