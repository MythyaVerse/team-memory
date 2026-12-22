import type { Pool } from "pg";

export async function migrateMemoryHealth(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS memory_health_snapshots (
      tenant_id          text NOT NULL,
      project_id         text NOT NULL,
      taken_on           date NOT NULL,
      total              integer NOT NULL DEFAULT 0,
      tagged             integer NOT NULL DEFAULT 0,
      untagged           integer NOT NULL DEFAULT 0,
      expiring           integer NOT NULL DEFAULT 0,
      never_recalled     integer NOT NULL DEFAULT 0,
      duplicates_flagged integer NOT NULL DEFAULT 0,
      misfiled_flagged   integer NOT NULL DEFAULT 0,
      created_at         timestamptz NOT NULL DEFAULT now(),
      updated_at         timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT memory_health_snapshots_unique UNIQUE (tenant_id, project_id, taken_on)
    );
  `);
}

export interface MemoryHealth {
  projectId: string;
  takenOn: string;
  total: number;
  tagged: number;
  untagged: number;
  expiring: number;
  neverRecalled: number;
  duplicatesFlagged: number;
  misfiledFlagged: number;
}

export async function snapshotMemoryHealth(pool: Pool, tenantId: string): Promise<number> {
  const counts = await pool.query(
    `SELECT m.project_id,
            count(*)::int AS total,
            count(*) FILTER (WHERE EXISTS (
              SELECT 1 FROM memory_item_tags t WHERE t.tenant_id = m.tenant_id AND t.memory_id = m.id))::int AS tagged,
            count(*) FILTER (WHERE m.expires_at > now() AND m.expires_at <= now() + interval '7 days')::int AS expiring,
            count(*) FILTER (WHERE m.created_at < now() - interval '30 days'
              AND m.retrieval_count = 0 AND m.last_retrieved_at IS NULL)::int AS never_recalled,
            (SELECT count(*) FROM memory_misfile_flags f
              WHERE f.tenant_id = $1 AND f.from_project = m.project_id AND f.state = 'open')::int AS misfiled_flagged
     FROM memory_items m
     WHERE m.tenant_id = $1 AND m.status = 'active' AND m.deleted_at IS NULL
       AND m.scope_level IN ('project', 'session', 'private') AND m.project_id IS NOT NULL
     GROUP BY m.project_id`,
    [tenantId]
  );
  const rows = counts.rows.filter((row) => typeof row.project_id === "string" && Number(row.total) > 0);
  if (!rows.length) return 0;
  const column = (name: string) => rows.map((row) => Number(row[name] ?? 0));
  const result = await pool.query(
    `INSERT INTO memory_health_snapshots
       (tenant_id, project_id, taken_on, total, tagged, untagged, expiring, never_recalled, duplicates_flagged, misfiled_flagged)
     SELECT $1, v.project_id, (now() at time zone 'utc')::date, v.total, v.tagged, v.total - v.tagged, v.expiring, v.never_recalled, 0, v.misfiled_flagged
     FROM unnest($2::text[], $3::int[], $4::int[], $5::int[], $6::int[], $7::int[])
       AS v(project_id, total, tagged, expiring, never_recalled, misfiled_flagged)
     ON CONFLICT (tenant_id, project_id, taken_on) DO UPDATE SET
       total = EXCLUDED.total, tagged = EXCLUDED.tagged, untagged = EXCLUDED.untagged, expiring = EXCLUDED.expiring,
       never_recalled = EXCLUDED.never_recalled, duplicates_flagged = EXCLUDED.duplicates_flagged,
       misfiled_flagged = EXCLUDED.misfiled_flagged, updated_at = now()`,
    [tenantId, rows.map((row) => String(row.project_id)), column("total"), column("tagged"), column("expiring"), column("never_recalled"), column("misfiled_flagged")]
  );
  return result.rowCount ?? 0;
}

export async function latestMemoryHealth(pool: Pool, tenantId: string, projectId?: string): Promise<MemoryHealth[]> {
  const result = await pool.query(
    `SELECT DISTINCT ON (project_id) project_id, to_char(taken_on, 'YYYY-MM-DD') AS taken_on, total, tagged, untagged,
            expiring, never_recalled, duplicates_flagged, misfiled_flagged
     FROM memory_health_snapshots
     WHERE tenant_id = $1 AND ($2::text IS NULL OR project_id = $2)
     ORDER BY project_id, taken_on DESC`,
    [tenantId, projectId ?? null]
  );
  return result.rows.map((row) => ({
    projectId: String(row.project_id),
    takenOn: String(row.taken_on),
    total: Number(row.total),
    tagged: Number(row.tagged),
    untagged: Number(row.untagged),
    expiring: Number(row.expiring),
    neverRecalled: Number(row.never_recalled),
    duplicatesFlagged: Number(row.duplicates_flagged),
    misfiledFlagged: Number(row.misfiled_flagged)
  }));
}
