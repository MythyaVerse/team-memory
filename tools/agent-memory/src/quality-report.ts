import type { Pool } from "pg";

export const REPORT_SOURCES = ["session_start", "prompt", "compact", "mcp", "assistant", "synapse", "api"] as const;
export const DEFAULT_DAYS = 7;
export const MAX_DAYS = 90;
export const SUMMARY_MAX = 120;
export const PRIVATE_SUMMARY = "(private)";

const DAY_MS = 86_400_000;
const TOP_MEMORIES = 10;
const TOP_MACHINES = 20;
const TREND_RUNS = 14;
const NEVER_AFTER_DAYS = 30;
const NEVER_LOOKBACK_DAYS = 90;
const CHANGED_WITHIN_DAYS = 7;

export interface SourceNumbers {
  requests: number; ok: number; empty: number; error: number; timeout: number; refused: number;
  emptyRate: number | null; errorRate: number | null; p50Ms: number | null; p95Ms: number | null;
}

export interface QualityReport {
  window: { from: string; to: string; days: number; projectId: string | null };
  sources: Record<(typeof REPORT_SOURCES)[number] | "total", SourceNumbers>;
  mostRetrieved: Array<{ id: string; times: number; projectId: string | null; summary: string }>;
  neverRetrieved: { count: number; oldest: Array<{ id: string; projectId: string | null; createdAt: string; summary: string }> };
  feedback: { helpful: number; wrong: number; stale: number; top: Array<{ id: string; wrong: number; stale: number }> };
  changedAfterShown: { shown: number; changed: number; rate: number | null };
  machines: {
    top: Array<{
      userId: string | null; machineId: string | null; recallTimeouts: number; networkErrors: number; otherErrors: number;
      pendingWrites: number; rejectedWrites: number; oldestPendingAt: string | null;
    }>;
    totals: { recallTimeouts: number; networkErrors: number; otherErrors: number };
  };
  recallTest: null | {
    latest: {
      ranAt: string; cases: number; hit1: number | null; hit5: number | null; mrr: number | null; hit15: number | null;
      missingExpected: number; error: string | null;
    };
    trend: Array<{ ranAt: string; hit5: number | null }>;
  };
}

export interface QualityReportOptions {
  tenantId: string;
  projectId?: string;
  days: number;
  callerUserId?: string;
  now?: Date;
}

export function parseReportDays(raw: unknown): number | null {
  if (raw === undefined) return DEFAULT_DAYS;
  if (typeof raw !== "string" || !/^[0-9]{1,3}$/.test(raw)) return null;
  const days = Number(raw);
  return days >= 1 && days <= MAX_DAYS ? days : null;
}

const count = (value: unknown): number => Number(value ?? 0);
const orNull = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
const iso = (value: unknown): string | null => (value === null || value === undefined ? null : new Date(value as string | Date).toISOString());
const rate = (top: number, bottom: number): number | null => (bottom > 0 ? Math.round((top / bottom) * 10_000) / 10_000 : null);
const millis = (value: unknown): number | null => (value === null || value === undefined ? null : Math.round(Number(value) * 10) / 10);

function sourceNumbers(row: Record<string, unknown> | undefined): SourceNumbers {
  const [requests, ok, empty, error, timeout, refused] = ["requests", "ok", "empty", "error", "timeout", "refused"].map((name) => count(row?.[name]));
  return {
    requests, ok, empty, error, timeout, refused,
    emptyRate: rate(empty, ok + empty), errorRate: rate(error + timeout, requests - refused),
    p50Ms: millis(row?.p50), p95Ms: millis(row?.p95)
  };
}

export async function qualityReport(pool: Pool, options: QualityReportOptions): Promise<QualityReport> {
  const { tenantId, days } = options;
  const projectId = options.projectId ?? null;
  const to = options.now ?? new Date();
  const from = new Date(to.getTime() - days * DAY_MS);
  const neverBefore = new Date(to.getTime() - NEVER_AFTER_DAYS * DAY_MS);
  const lookback = new Date(to.getTime() - NEVER_LOOKBACK_DAYS * DAY_MS);
  const caller = options.callerUserId ?? null;

  const sources = await pool.query(
    `SELECT source,
            count(*)::int AS requests,
            count(*) FILTER (WHERE outcome = 'ok')::int AS ok,
            count(*) FILTER (WHERE outcome = 'empty')::int AS empty,
            count(*) FILTER (WHERE outcome = 'error')::int AS error,
            count(*) FILTER (WHERE outcome = 'timeout')::int AS timeout,
            count(*) FILTER (WHERE outcome = 'refused')::int AS refused,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE outcome IN ('ok', 'empty')) AS p50,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE outcome IN ('ok', 'empty')) AS p95
     FROM memory_recall_events
     WHERE tenant_id = $1 AND created_at >= $2::timestamptz AND ($3::text IS NULL OR project_id = $3)
     GROUP BY GROUPING SETS ((source), ())`,
    [tenantId, from, projectId]
  );
  const bySource = new Map<string | null, Record<string, unknown>>(sources.rows.map((row) => [row.source ?? null, row]));

  const most = await pool.query(
    `WITH shown AS (
       SELECT r.memory_id, count(DISTINCT e.id)::int AS times
       FROM memory_recall_events e CROSS JOIN LATERAL unnest(e.result_ids) AS r(memory_id)
       WHERE e.tenant_id = $1 AND e.created_at >= $2::timestamptz AND ($3::text IS NULL OR e.project_id = $3)
       GROUP BY r.memory_id
     )
     SELECT m.id, s.times,
            CASE WHEN m.scope_level IN ('private', 'personal') AND m.user_id IS DISTINCT FROM $4::text THEN NULL ELSE m.project_id END AS project_id,
            CASE WHEN m.scope_level IN ('private', 'personal') AND m.user_id IS DISTINCT FROM $4::text THEN $5::text
                 ELSE COALESCE(left(m.summary, ${SUMMARY_MAX}), '') END AS summary
     FROM shown s JOIN memory_items m ON m.id = s.memory_id AND m.tenant_id = $1 AND m.deleted_at IS NULL
     ORDER BY s.times DESC, m.id
     LIMIT ${TOP_MEMORIES}`,
    [tenantId, from, projectId, caller, PRIVATE_SUMMARY]
  );

  const never = await pool.query(
    `WITH retrieved AS (
       SELECT DISTINCT r.memory_id
       FROM memory_recall_events e CROSS JOIN LATERAL unnest(e.result_ids) AS r(memory_id)
       WHERE e.tenant_id = $1 AND e.created_at >= $2::timestamptz
     )
     SELECT m.id, m.created_at,
            CASE WHEN m.scope_level IN ('private', 'personal') AND m.user_id IS DISTINCT FROM $5::text THEN NULL ELSE m.project_id END AS project_id,
            CASE WHEN m.scope_level IN ('private', 'personal') AND m.user_id IS DISTINCT FROM $5::text THEN $6::text
                 ELSE COALESCE(left(m.summary, ${SUMMARY_MAX}), '') END AS summary,
            count(*) OVER ()::int AS total
     FROM memory_items m
     WHERE m.tenant_id = $1 AND m.status = 'active' AND m.deleted_at IS NULL AND m.created_at < $3::timestamptz
       AND ($4::text IS NULL OR m.project_id = $4)
       AND NOT EXISTS (SELECT 1 FROM retrieved r WHERE r.memory_id = m.id)
     ORDER BY m.created_at, m.id
     LIMIT ${TOP_MEMORIES}`,
    [tenantId, lookback, neverBefore, projectId, caller, PRIVATE_SUMMARY]
  );

  const votes = await pool.query(
    `WITH latest AS (
       SELECT DISTINCT ON (f.user_id, f.memory_id) f.memory_id, f.verdict
       FROM memory_feedback f LEFT JOIN memory_items m ON m.id = f.memory_id AND m.tenant_id = f.tenant_id
       WHERE f.tenant_id = $1 AND f.created_at >= $2::timestamptz AND ($3::text IS NULL OR m.project_id = $3)
       ORDER BY f.user_id, f.memory_id, f.created_at DESC, f.id DESC
     ), per_memory AS (
       SELECT memory_id,
              count(*) FILTER (WHERE verdict = 'helpful')::int AS helpful,
              count(*) FILTER (WHERE verdict = 'wrong')::int AS wrong,
              count(*) FILTER (WHERE verdict = 'stale')::int AS stale
       FROM latest GROUP BY memory_id
     )
     SELECT memory_id, wrong, stale,
            sum(helpful) OVER ()::int AS helpful_total, sum(wrong) OVER ()::int AS wrong_total, sum(stale) OVER ()::int AS stale_total
     FROM per_memory
     ORDER BY wrong + stale DESC, wrong DESC, memory_id
     LIMIT ${TOP_MEMORIES}`,
    [tenantId, from, projectId]
  );

  const changed = await pool.query(
    `WITH first_shown AS (
       SELECT r.memory_id, min(e.created_at) AS shown_at
       FROM memory_recall_events e CROSS JOIN LATERAL unnest(e.result_ids) AS r(memory_id)
       WHERE e.tenant_id = $1 AND e.created_at >= $2::timestamptz AND ($3::text IS NULL OR e.project_id = $3)
       GROUP BY r.memory_id
     )
     SELECT count(*)::int AS shown,
            count(*) FILTER (WHERE EXISTS (
              SELECT 1 FROM memory_change_events c
              WHERE c.tenant_id = $1 AND c.memory_id = f.memory_id AND c.created_at > f.shown_at
                AND c.created_at <= f.shown_at + make_interval(days => ${CHANGED_WITHIN_DAYS})
                AND ($3::text IS NULL OR c.project_id = $3)))::int AS changed
     FROM first_shown f`,
    [tenantId, from, projectId]
  );

  const machines = await pool.query(
    `WITH grouped AS (
       SELECT user_id, machine_id,
              sum(recall_timeouts)::bigint AS recall_timeouts, sum(network_errors)::bigint AS network_errors, sum(other_errors)::bigint AS other_errors,
              (array_agg(pending_writes ORDER BY received_at DESC, id DESC))[1] AS pending_writes,
              (array_agg(rejected_writes ORDER BY received_at DESC, id DESC))[1] AS rejected_writes,
              (array_agg(oldest_pending_at ORDER BY received_at DESC, id DESC))[1] AS oldest_pending_at
       FROM memory_client_reports
       WHERE tenant_id = $1 AND received_at >= $2::timestamptz
       GROUP BY user_id, machine_id
     )
     SELECT g.*, sum(recall_timeouts) OVER ()::bigint AS total_timeouts, sum(network_errors) OVER ()::bigint AS total_network,
            sum(other_errors) OVER ()::bigint AS total_other
     FROM grouped g
     ORDER BY recall_timeouts + network_errors + other_errors DESC, rejected_writes DESC, user_id, machine_id
     LIMIT ${TOP_MACHINES}`,
    [tenantId, from]
  );

  const runs = await pool.query(
    `SELECT ran_at, cases, hit1, hit5, mrr, hit15, missing_expected, error
     FROM memory_recall_eval_runs WHERE tenant_id = $1 ORDER BY ran_at DESC, id DESC LIMIT ${TREND_RUNS}`,
    [tenantId]
  );

  const sourceRows = Object.fromEntries(REPORT_SOURCES.map((name) => [name, sourceNumbers(bySource.get(name))])) as QualityReport["sources"];
  const shown = count(changed.rows[0]?.shown);
  const changedCount = count(changed.rows[0]?.changed);
  const first = votes.rows[0];
  const latestRun = runs.rows[0];
  return {
    window: { from: from.toISOString(), to: to.toISOString(), days, projectId },
    sources: { ...sourceRows, total: sourceNumbers(bySource.get(null)) },
    mostRetrieved: most.rows.map((row) => ({ id: String(row.id), times: count(row.times), projectId: row.project_id ?? null, summary: String(row.summary) })),
    neverRetrieved: {
      count: count(never.rows[0]?.total),
      oldest: never.rows.map((row) => ({ id: String(row.id), projectId: row.project_id ?? null, createdAt: iso(row.created_at) as string, summary: String(row.summary) }))
    },
    feedback: {
      helpful: count(first?.helpful_total), wrong: count(first?.wrong_total), stale: count(first?.stale_total),
      top: votes.rows.filter((row) => count(row.wrong) + count(row.stale) > 0).map((row) => ({ id: String(row.memory_id), wrong: count(row.wrong), stale: count(row.stale) }))
    },
    changedAfterShown: { shown, changed: changedCount, rate: rate(changedCount, shown) },
    machines: {
      top: machines.rows.map((row) => ({
        userId: row.user_id ?? null, machineId: row.machine_id ?? null, recallTimeouts: count(row.recall_timeouts), networkErrors: count(row.network_errors),
        otherErrors: count(row.other_errors), pendingWrites: count(row.pending_writes), rejectedWrites: count(row.rejected_writes), oldestPendingAt: iso(row.oldest_pending_at)
      })),
      totals: { recallTimeouts: count(machines.rows[0]?.total_timeouts), networkErrors: count(machines.rows[0]?.total_network), otherErrors: count(machines.rows[0]?.total_other) }
    },
    recallTest: latestRun ? {
      latest: {
        ranAt: iso(latestRun.ran_at) as string, cases: count(latestRun.cases), hit1: orNull(latestRun.hit1), hit5: orNull(latestRun.hit5), mrr: orNull(latestRun.mrr),
        hit15: orNull(latestRun.hit15), missingExpected: count(latestRun.missing_expected), error: latestRun.error ?? null
      },
      trend: runs.rows.map((row) => ({ ranAt: iso(row.ran_at) as string, hit5: orNull(row.hit5) })).reverse()
    } : null
  };
}
