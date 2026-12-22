import type { Pool } from "pg";

export const QUALITY_RETENTION_DEFAULT_DAYS = 90;
export const QUALITY_RETENTION_MIN_DAYS = 30;
export const RECALL_EVAL_KEEP_DAYS = 400;
export const UNAUTHENTICATED_TENANT = "_unauthenticated";
export const QUALITY_DELETE_BATCH = 5000;

const DAY_MS = 86_400_000;

const TRIMMED: ReadonlyArray<readonly [table: string, column: string]> = [
  ["memory_recall_events", "created_at"],
  ["memory_feedback", "created_at"],
  ["memory_client_reports", "received_at"],
  ["memory_change_events", "created_at"]
];

export function qualityRetentionDays(env: Record<string, string | undefined> = process.env): number {
  const raw = env.MEMORY_QUALITY_RETENTION_DAYS?.trim();
  if (!raw) return QUALITY_RETENTION_DEFAULT_DAYS;
  const days = Number(raw);
  if (!Number.isFinite(days)) return QUALITY_RETENTION_DEFAULT_DAYS;
  return days <= 0 ? 0 : Math.max(QUALITY_RETENTION_MIN_DAYS, Math.floor(days));
}

async function deleteInBatches(pool: Pool, table: string, column: string, tenantId: string, cutoff: Date): Promise<number> {
  let removed = 0;
  for (;;) {
    const result = await pool.query(
      `WITH batch AS MATERIALIZED (
         SELECT id FROM ${table} WHERE tenant_id = $1 AND ${column} < $2
          ORDER BY ${column} LIMIT ${QUALITY_DELETE_BATCH} FOR UPDATE SKIP LOCKED)
       DELETE FROM ${table} t USING batch WHERE t.id = batch.id`,
      [tenantId, cutoff]
    );
    const batch = result.rowCount ?? 0;
    removed += batch;
    if (batch === 0) return removed;
  }
}

export async function trimQualityRows(pool: Pool, tenantId: string, days: number, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - days * DAY_MS);
  let removed = 0;
  for (const [table, column] of TRIMMED) removed += await deleteInBatches(pool, table, column, tenantId, cutoff);
  return removed + (await deleteInBatches(pool, "memory_recall_eval_runs", "ran_at", tenantId, new Date(now.getTime() - RECALL_EVAL_KEEP_DAYS * DAY_MS)));
}

export function trimUnauthenticatedEvents(pool: Pool, days: number, now: Date): Promise<number> {
  return deleteInBatches(pool, "memory_recall_events", "created_at", UNAUTHENTICATED_TENANT, new Date(now.getTime() - days * DAY_MS));
}
