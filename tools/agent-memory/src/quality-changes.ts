import type { Pool, PoolClient } from "pg";

export type ChangeKind = "edit" | "delete" | "supersede";

export async function migrateChangeEvents(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS memory_change_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      memory_id uuid NOT NULL,
      project_id text,
      kind text NOT NULL CHECK (kind IN ('edit','delete','supersede')),
      actor_user_id text,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS memory_change_events_tenant_memory_idx
      ON memory_change_events (tenant_id, memory_id, created_at);
    CREATE INDEX IF NOT EXISTS memory_change_events_tenant_created_idx
      ON memory_change_events (tenant_id, created_at DESC);
  `);
}

const SAVEPOINT = "memory_change_events_write";
let writeFailureLogged = false;

export async function recordChanges(
  db: Pick<PoolClient, "query">,
  change: { tenantId: string; projectId?: string | null; kind: ChangeKind; memoryIds: string[]; actorUserId?: string | null },
  options: { inTransaction?: boolean } = {}
): Promise<void> {
  if (!change.memoryIds.length) return;
  try {
    if (options.inTransaction) await db.query(`SAVEPOINT ${SAVEPOINT}`);
    await db.query(
      `INSERT INTO memory_change_events (tenant_id, memory_id, project_id, kind, actor_user_id)
       SELECT $1::text, id, $3::text, $4::text, $5::text FROM unnest($2::uuid[]) AS id`,
      [change.tenantId, change.memoryIds, change.projectId ?? null, change.kind, change.actorUserId ?? null]
    );
    if (options.inTransaction) await db.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
  } catch {
    if (options.inTransaction) await db.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`).catch(() => undefined);
    if (!writeFailureLogged) {
      writeFailureLogged = true;
      console.error("Failed to record memory change event");
    }
  }
}
