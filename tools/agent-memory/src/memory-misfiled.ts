import type { Pool, PoolClient } from "pg";
import { attachTags, type ParsedTag } from "./memory-tags";

type Queryable = Pick<Pool | PoolClient, "query">;

export const MISFILE_STATES = ["open", "moved", "dismissed", "undone"] as const;
export type MisfileState = (typeof MISFILE_STATES)[number];
export const MISFILE_SCAN_LIMIT = 500;
export const MISFILE_MOVE_LIMIT = 20;
export const MISFILE_PROJECT_SHARE = 0.1;
export const MISFILE_MIN_CENTROID = 5;
export const MISFILE_DEFAULT_MARGIN = 0.05;

export async function migrateMemoryMisfiled(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS memory_misfile_flags (
      id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id     text NOT NULL,
      memory_id     uuid NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
      from_project  text NOT NULL,
      to_project    text NOT NULL,
      signal        jsonb NOT NULL DEFAULT '{}'::jsonb,
      score         real,
      state         text NOT NULL DEFAULT 'open',
      decided_by    text,
      decided_at    timestamptz,
      created_at    timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT memory_misfile_flags_state_chk CHECK (state IN ('open', 'moved', 'dismissed', 'undone'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS memory_misfile_flags_open_idx ON memory_misfile_flags (memory_id) WHERE state = 'open';
    CREATE INDEX IF NOT EXISTS memory_misfile_flags_memory_idx ON memory_misfile_flags (memory_id);
    CREATE INDEX IF NOT EXISTS memory_misfile_flags_tenant_idx ON memory_misfile_flags (tenant_id, state, from_project);
    ALTER TABLE memory_misfile_flags ADD COLUMN IF NOT EXISTS from_client text;
    CREATE TABLE IF NOT EXISTS memory_misfile_scans (
      memory_id   uuid PRIMARY KEY REFERENCES memory_items(id) ON DELETE CASCADE,
      tenant_id   text NOT NULL,
      scanned_at  timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS memory_misfile_scans_tenant_idx ON memory_misfile_scans (tenant_id, scanned_at);
  `);
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const namesProject = (text: string, projectId: string) =>
  new RegExp("(^|[^A-Za-z0-9_-])" + escapeRegExp(projectId) + "($|[^A-Za-z0-9_-])", "i").test(text);
const anchorProject = (anchor: string) => anchor.replace(/^\.\//, "").split("/")[0]?.toLowerCase() ?? "";

export function signalA(
  memory: { projectId: string; summary: string | null; anchors: string[] | null },
  registered: readonly string[]
): { target: string; anchors: string[] } | null {
  const summary = memory.summary ?? "";
  const anchors = memory.anchors ?? [];
  const names = (projectId: string) =>
    namesProject(summary, projectId) || anchors.some((anchor) => anchorProject(anchor) === projectId.toLowerCase());
  if (names(memory.projectId)) return null;
  const others = registered.filter((projectId) => projectId !== memory.projectId && names(projectId));
  if (others.length !== 1) return null;
  const target = others[0];
  const evidence = anchors.filter((anchor) => anchorProject(anchor) === target.toLowerCase()).slice(0, 5);
  return { target, anchors: namesProject(summary, target) ? [target, ...evidence] : evidence };
}

export interface DetectOptions { autoMove: boolean; margin: number }

export function misfileOptionsFromEnv(env: Record<string, string | undefined> = process.env): DetectOptions {
  const raw = env.MEMORY_MISFILED_MARGIN?.trim();
  const margin = raw ? Number(raw) : NaN;
  return { autoMove: env.MEMORY_MISFILED_AUTOMOVE === "1", margin: Number.isFinite(margin) && margin >= 0 ? margin : MISFILE_DEFAULT_MARGIN };
}

export async function detectMisfiled(pool: Pool, tenantId: string, options: DetectOptions): Promise<{ scanned: number; flagged: number; moved: number }> {
  const { scanned, flagged } = await scanMisfiled(pool, tenantId, options);
  const moved = options.autoMove ? await autoMoveMisfiled(pool, tenantId, options) : 0;
  return { scanned, flagged, moved };
}

async function scanMisfiled(pool: Pool, tenantId: string, options: DetectOptions): Promise<{ scanned: number; flagged: number }> {
  const candidates = (await pool.query(
    `SELECT m.id::text AS id, m.project_id, m.summary, m.anchors, m.embedding IS NOT NULL AS embedded
       FROM memory_items m LEFT JOIN memory_misfile_scans s ON s.memory_id = m.id
      WHERE m.tenant_id = $1 AND m.status = 'active' AND m.deleted_at IS NULL
        AND m.scope_level IN ('project', 'session') AND m.project_id IS NOT NULL
        AND m.created_at < now() - interval '24 hours'
        AND NOT (m.metadata ? 'writtenFrom')
        AND NOT EXISTS (SELECT 1 FROM memory_misfile_flags f WHERE f.memory_id = m.id)
      ORDER BY s.scanned_at ASC NULLS FIRST, m.created_at, m.id
      LIMIT $2`,
    [tenantId, MISFILE_SCAN_LIMIT]
  )).rows.filter((row) => typeof row.id === "string" && typeof row.project_id === "string");
  if (!candidates.length) return { scanned: 0, flagged: 0 };
  const flagged = await flagCandidates(pool, tenantId, options, candidates);
  await pool.query(
    `INSERT INTO memory_misfile_scans (memory_id, tenant_id) SELECT unnest($2::uuid[]), $1
     ON CONFLICT (memory_id) DO UPDATE SET scanned_at = now()`,
    [tenantId, candidates.map((row) => row.id)]
  );
  return { scanned: candidates.length, flagged };
}

async function flagCandidates(pool: Pool, tenantId: string, options: DetectOptions, candidates: Array<Record<string, any>>): Promise<number> {
  const registered = (await pool.query(
    "SELECT project_id FROM registered_projects WHERE tenant_id = $1 AND status = 'active' AND project_id IS NOT NULL",
    [tenantId]
  )).rows.map((row) => String(row.project_id));
  if (!registered.length) return 0;
  const found: Array<{ id: string; from: string; to: string; anchors: string[]; embedded: boolean; margin?: number }> = [];
  for (const row of candidates) {
    const a = signalA({ projectId: String(row.project_id), summary: row.summary, anchors: row.anchors }, registered);
    if (a) found.push({ id: row.id, from: String(row.project_id), to: a.target, anchors: a.anchors, embedded: row.embedded === true });
  }
  if (!found.length) return 0;

  const withEmbedding = found.filter((entry) => entry.embedded);
  if (withEmbedding.length) {
    const margins = await pool.query(
      `WITH c AS (
         SELECT project_id, avg(embedding) AS centroid, count(*) AS n FROM memory_items
          WHERE tenant_id = $1 AND status = 'active' AND deleted_at IS NULL AND scope_level = 'project'
            AND embedding IS NOT NULL AND project_id = ANY($4::text[])
          GROUP BY project_id)
       SELECT v.id::text AS id, (m.embedding <=> cs.centroid) - (m.embedding <=> ct.centroid) AS margin
         FROM unnest($2::uuid[], $3::text[]) AS v(id, target)
         JOIN memory_items m ON m.id = v.id AND m.tenant_id = $1 AND m.embedding IS NOT NULL
         JOIN c cs ON cs.project_id = m.project_id AND cs.n >= $5
         JOIN c ct ON ct.project_id = v.target AND ct.n >= $5`,
      [tenantId, withEmbedding.map((e) => e.id), withEmbedding.map((e) => e.to),
        [...new Set(withEmbedding.flatMap((e) => [e.from, e.to]))], MISFILE_MIN_CENTROID]
    );
    const byId = new Map(margins.rows.map((row) => [String(row.id), Number(row.margin)]));
    for (const entry of withEmbedding) {
      const margin = byId.get(entry.id);
      if (margin !== undefined && Number.isFinite(margin) && margin >= options.margin) entry.margin = Math.min(1, margin);
    }
  }

  const inserted = await pool.query(
    `INSERT INTO memory_misfile_flags (tenant_id, memory_id, from_project, to_project, signal, score)
     SELECT $1, v.memory_id, v.from_project, v.to_project, v.signal, v.score
       FROM unnest($2::uuid[], $3::text[], $4::text[], $5::jsonb[], $6::real[]) AS v(memory_id, from_project, to_project, signal, score)
     ON CONFLICT (memory_id) WHERE state = 'open' DO NOTHING`,
    [
      tenantId, found.map((e) => e.id), found.map((e) => e.from), found.map((e) => e.to),
      found.map((e) => JSON.stringify(e.margin === undefined ? { anchors: e.anchors } : { anchors: e.anchors, margin: e.margin })),
      found.map((e) => e.margin ?? null)
    ]
  );
  return inserted.rowCount ?? 0;
}

async function autoMoveMisfiled(pool: Pool, tenantId: string, options: DetectOptions): Promise<number> {
  const agreed = (await pool.query(
    `SELECT id::text AS id, from_project FROM memory_misfile_flags
      WHERE tenant_id = $1 AND state = 'open' AND score IS NOT NULL AND score >= $2
      ORDER BY created_at, id`,
    [tenantId, options.margin]
  )).rows.map((row) => ({ id: String(row.id), from: String(row.from_project) }));
  if (!agreed.length) return 0;
  const sizes = new Map((await pool.query(
    `SELECT project_id, count(*)::int AS n FROM memory_items
      WHERE tenant_id = $1 AND status = 'active' AND deleted_at IS NULL AND scope_level = 'project' AND project_id = ANY($2::text[])
      GROUP BY project_id`,
    [tenantId, [...new Set(agreed.map((e) => e.from))]]
  )).rows.map((row) => [String(row.project_id), Number(row.n)]));
  let moved = 0;
  const movedFrom = new Map<string, number>();
  for (const entry of agreed) {
    if (moved >= MISFILE_MOVE_LIMIT) break;
    const done = movedFrom.get(entry.from) ?? 0;
    if (done >= Math.floor((sizes.get(entry.from) ?? 0) * MISFILE_PROJECT_SHARE)) continue;
    const outcome = await moveMisfileFlag(pool, tenantId, entry.id, "worker", true);
    if (outcome.result !== "ok") continue;
    moved += 1;
    movedFrom.set(entry.from, done + 1);
  }
  return moved;
}

export interface MisfileFlag {
  flagId: string;
  memoryId: string;
  summary: string | null;
  from: string;
  to: string;
  signal: Record<string, unknown>;
  score: number | null;
  state: MisfileState;
}

export async function listMisfileFlags(pool: Pool, tenantId: string, filter: { state?: MisfileState; projectId?: string }): Promise<MisfileFlag[]> {
  const result = await pool.query(
    `SELECT f.id::text AS flag_id, f.memory_id::text AS memory_id, m.summary, f.from_project, f.to_project, f.signal, f.score, f.state
       FROM memory_misfile_flags f JOIN memory_items m ON m.id = f.memory_id AND m.tenant_id = f.tenant_id AND m.deleted_at IS NULL
      WHERE f.tenant_id = $1 AND ($2::text IS NULL OR f.state = $2) AND ($3::text IS NULL OR f.from_project = $3)
      ORDER BY f.created_at, f.id
      LIMIT 1000`,
    [tenantId, filter.state ?? null, filter.projectId ?? null]
  );
  return result.rows.map((row) => ({
    flagId: row.flag_id, memoryId: row.memory_id, summary: row.summary ?? null, from: row.from_project, to: row.to_project,
    signal: row.signal ?? {}, score: row.score === null ? null : Number(row.score), state: row.state
  }));
}

export type FlagOutcome =
  | { result: "ok"; flag: { flagId: string; memoryId: string; from: string; to: string; state: MisfileState } }
  | { result: "not_found" }
  | { result: "conflict"; reason: string };

async function withFlag(
  pool: Pool,
  tenantId: string,
  flagId: string,
  step: (db: PoolClient, flag: Record<string, any>) => Promise<FlagOutcome>
): Promise<FlagOutcome> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const flag = (await db.query(
      "SELECT id::text AS id, memory_id::text AS memory_id, from_project, from_client, to_project, signal, score, state FROM memory_misfile_flags WHERE id = $1 AND tenant_id = $2 FOR UPDATE",
      [flagId, tenantId]
    )).rows[0];
    const outcome = flag ? await step(db, flag) : { result: "not_found" as const };
    await db.query(outcome.result === "ok" ? "COMMIT" : "ROLLBACK");
    return outcome;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}

const decided = (db: Queryable, flagId: string, state: MisfileState, actor: string) =>
  db.query("UPDATE memory_misfile_flags SET state = $2, decided_by = $3, decided_at = now() WHERE id = $1", [flagId, state, actor]);
const okFlag = (flag: Record<string, any>, state: MisfileState): FlagOutcome =>
  ({ result: "ok", flag: { flagId: flag.id, memoryId: flag.memory_id, from: flag.from_project, to: flag.to_project, state } });

export async function auditWorkerAction(db: Queryable, tenantId: string, action: string, target: string, details: Record<string, unknown>): Promise<void> {
  await db.query(
    `INSERT INTO memory_access_log (tenant_id, user_id, project_id, operation, query, metadata) VALUES ($1,'worker','_admin','admin',$2,$3::jsonb)`,
    [tenantId, action, JSON.stringify({ action, target, at: new Date().toISOString(), details })]
  );
}

async function derivedTags(db: Queryable, tenantId: string, projectId: string, clientId: string | null): Promise<ParsedTag[]> {
  const rows = (await db.query(
    `SELECT 'client' AS namespace, client_id AS slug FROM clients WHERE tenant_id = $1 AND client_id = $3 AND status = 'active'
     UNION ALL
     SELECT 'product', pp.product_id FROM product_projects pp
       JOIN products p ON p.tenant_id = pp.tenant_id AND p.product_id = pp.product_id
      WHERE pp.tenant_id = $1 AND pp.project_id = $2 AND p.status = 'active'`,
    [tenantId, projectId, clientId]
  )).rows;
  return rows.map((row) => ({ namespace: row.namespace, slug: String(row.slug) }) as ParsedTag);
}

async function refile(
  db: PoolClient, tenantId: string, memoryId: string,
  from: { projectId: string; clientId: string | null }, to: { projectId: string; clientId: string | null },
  metadataPatch: string, patchValue?: string
): Promise<void> {
  await db.query(
    `DELETE FROM memory_item_tags t USING memory_tags_vocab v
      WHERE t.memory_id = $2 AND t.tenant_id = $1 AND v.id = t.tag_id
        AND ((v.namespace = 'client' AND v.slug = $3)
          OR (v.namespace = 'product' AND v.slug IN (SELECT product_id FROM product_projects WHERE tenant_id = $1 AND project_id = $4)))`,
    [tenantId, memoryId, from.clientId, from.projectId]
  );
  await attachTags(db, tenantId, memoryId, await derivedTags(db, tenantId, to.projectId, to.clientId), "misfile-move");
  await db.query(
    `UPDATE memory_items SET project_id = $3, client_id = $4, metadata = ${metadataPatch} WHERE id = $2 AND tenant_id = $1`,
    [tenantId, memoryId, to.projectId, to.clientId, ...(patchValue === undefined ? [] : [patchValue])]
  );
  await db.query(
    "UPDATE memory_relationships SET project_id = $3 WHERE tenant_id = $1 AND source_memory_id = $2 AND project_id = $4",
    [tenantId, memoryId, to.projectId, from.projectId]
  );
}

const activeProject = async (db: Queryable, tenantId: string, projectId: string) =>
  Boolean((await db.query(
    "SELECT 1 FROM registered_projects WHERE tenant_id = $1 AND project_id = $2 AND status = 'active'", [tenantId, projectId]
  )).rowCount);

export async function moveMisfileFlag(pool: Pool, tenantId: string, flagId: string, actor: string, audit = false): Promise<FlagOutcome> {
  return withFlag(pool, tenantId, flagId, async (db, flag) => {
    if (flag.state !== "open") return { result: "conflict", reason: "The flag is " + flag.state };
    const memory = (await db.query(
      "SELECT project_id, client_id, scope_level, status, metadata ? 'writtenFrom' AS keyed FROM memory_items WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL FOR UPDATE",
      [flag.memory_id, tenantId]
    )).rows[0];
    if (!memory || memory.project_id !== flag.from_project || !["project", "session"].includes(memory.scope_level)) {
      return { result: "conflict", reason: "The memory is no longer filed where the flag found it" };
    }
    if (memory.status !== "active") return { result: "conflict", reason: "The memory is " + memory.status };
    if (memory.keyed === true) return { result: "conflict", reason: "The memory was written with a project key" };
    if (!await activeProject(db, tenantId, flag.to_project)) return { result: "conflict", reason: "The target project is not an active registered project" };
    const filed = new Map((await db.query(
      "SELECT project_id, client_id FROM project_clients WHERE tenant_id = $1 AND project_id = ANY($2::text[])", [tenantId, [flag.from_project, flag.to_project]]
    )).rows.map((row) => [String(row.project_id), String(row.client_id)]));
    const fromClient: string | null = memory.client_id ?? null;
    const toClient: string | null = filed.get(flag.to_project) ?? null;
    if (audit && (filed.get(flag.from_project) ?? null) !== toClient) return { result: "conflict", reason: "The target project is filed under another client" };
    const movedFrom = {
      projectId: flag.from_project, clientId: fromClient, at: new Date().toISOString(), by: actor,
      signal: flag.signal ?? {}, score: flag.score === null ? null : Number(flag.score)
    };
    await refile(db, tenantId, flag.memory_id,
      { projectId: flag.from_project, clientId: fromClient },
      { projectId: flag.to_project, clientId: toClient },
      "metadata || jsonb_build_object('movedFrom', $5::jsonb)", JSON.stringify(movedFrom));
    await db.query("UPDATE memory_misfile_flags SET from_client = $2 WHERE id = $1", [flag.id, fromClient]);
    await decided(db, flag.id, "moved", actor);
    if (audit) await auditWorkerAction(db, tenantId, "memory-misfiled:move", flag.id, { memoryId: flag.memory_id, from: flag.from_project, to: flag.to_project });
    return okFlag(flag, "moved");
  });
}

export async function undoMisfileFlag(pool: Pool, tenantId: string, flagId: string, actor: string): Promise<FlagOutcome> {
  return withFlag(pool, tenantId, flagId, async (db, flag) => {
    if (flag.state !== "moved") return { result: "conflict", reason: "The flag is " + flag.state };
    const memory = (await db.query(
      "SELECT project_id, client_id FROM memory_items WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL FOR UPDATE",
      [flag.memory_id, tenantId]
    )).rows[0];
    if (!memory || memory.project_id !== flag.to_project) {
      return { result: "conflict", reason: "The memory is no longer filed where the move left it" };
    }
    if (!await activeProject(db, tenantId, flag.from_project)) {
      return { result: "conflict", reason: "The project the memory came from is not an active registered project" };
    }
    await refile(db, tenantId, flag.memory_id,
      { projectId: flag.to_project, clientId: memory.client_id ?? null },
      { projectId: flag.from_project, clientId: flag.from_client ?? null },
      "jsonb_set(metadata, '{movedFrom,undoneAt}', to_jsonb(now()))");
    await decided(db, flag.id, "undone", actor);
    return okFlag(flag, "undone");
  });
}

export async function dismissMisfileFlag(pool: Pool, tenantId: string, flagId: string, actor: string): Promise<FlagOutcome> {
  return withFlag(pool, tenantId, flagId, async (db, flag) => {
    if (flag.state !== "open") return { result: "conflict", reason: "The flag is " + flag.state };
    await decided(db, flag.id, "dismissed", actor);
    return okFlag(flag, "dismissed");
  });
}
