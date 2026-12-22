import { inTransaction, NAME_FOLD } from "./shared";
import type { Pool, PoolClient } from "pg";

export const TAG_NAMESPACES = ["kind", "client", "product", "team", "topic"] as const;
export type TagNamespace = (typeof TAG_NAMESPACES)[number];
export const MANAGED_NAMESPACES = ["kind", "team", "topic"] as const;
export type ManagedNamespace = (typeof MANAGED_NAMESPACES)[number];

export const TAG_SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const MAX_TAGS = 20;

type Queryable = Pick<Pool | PoolClient, "query">;

export type ParsedTag = { namespace: TagNamespace; slug: string };

export function parseTag(raw: string): ParsedTag | null {
  const text = raw.trim();
  const colon = text.indexOf(":");
  if (colon < 0) return null;
  const namespace = text.slice(0, colon);
  const slug = text.slice(colon + 1);
  if (!(TAG_NAMESPACES as readonly string[]).includes(namespace) || !TAG_SLUG.test(slug)) return null;
  return { namespace: namespace as TagNamespace, slug };
}

export const tagString = (tag: ParsedTag): string => `${tag.namespace}:${tag.slug}`;

export function dedupeTags(tags: readonly string[]): string[] {
  return [...new Set(tags.map((tag) => tag.trim()))];
}

export type ResolvedTags = { valid: ParsedTag[]; unknown: string[] };

export async function resolveWriteTags(db: Queryable, tenantId: string, tags: readonly string[]): Promise<ResolvedTags> {
  const valid: ParsedTag[] = [];
  const unknown: string[] = [];
  const parsed: ParsedTag[] = [];
  for (const raw of dedupeTags(tags)) {
    const tag = parseTag(raw);
    if (tag) parsed.push(tag);
    else unknown.push(raw);
  }
  const slugsOf = (ns: TagNamespace) => parsed.filter((tag) => tag.namespace === ns).map((tag) => tag.slug);
  const clientSlugs = slugsOf("client");
  const productSlugs = slugsOf("product");
  const managed = parsed.filter((tag) => (MANAGED_NAMESPACES as readonly string[]).includes(tag.namespace));
  const activeClients = new Set<string>(clientSlugs.length
    ? (await db.query("SELECT client_id FROM clients WHERE tenant_id = $1 AND client_id = ANY($2::text[]) AND status = 'active'", [tenantId, clientSlugs]))
        .rows.map((row) => String(row.client_id))
    : []);
  const activeProducts = new Set<string>(productSlugs.length
    ? (await db.query("SELECT product_id FROM products WHERE tenant_id = $1 AND product_id = ANY($2::text[]) AND status = 'active'", [tenantId, productSlugs]))
        .rows.map((row) => String(row.product_id))
    : []);
  const activeManaged = new Set<string>(managed.length
    ? (await db.query(
        `SELECT namespace || ':' || slug AS tag FROM memory_tags_vocab
          WHERE tenant_id = $1 AND status = 'active' AND namespace || ':' || slug = ANY($2::text[])`,
        [tenantId, managed.map(tagString)]
      )).rows.map((row) => String(row.tag))
    : []);
  for (const tag of parsed) {
    const ok = tag.namespace === "client" ? activeClients.has(tag.slug)
      : tag.namespace === "product" ? activeProducts.has(tag.slug)
        : activeManaged.has(tagString(tag));
    if (ok) valid.push(tag);
    else unknown.push(tagString(tag));
  }
  return { valid, unknown };
}

export async function attachTags(db: Queryable, tenantId: string, memoryId: string, tags: readonly ParsedTag[], actor: string | null): Promise<void> {
  if (!tags.length) return;
  const catalogTags = tags.filter((tag) => tag.namespace === "client" || tag.namespace === "product");
  if (catalogTags.length) {
    await db.query(
      `INSERT INTO memory_tags_vocab (tenant_id, namespace, slug, label, created_by)
       SELECT $1, t.namespace, t.slug,
              coalesce(CASE WHEN t.namespace = 'client'
                            THEN (SELECT c.name FROM clients c WHERE c.tenant_id = $1 AND c.client_id = t.slug)
                            ELSE (SELECT p.name FROM products p WHERE p.tenant_id = $1 AND p.product_id = t.slug) END, t.slug),
              $4
         FROM unnest($2::text[], $3::text[]) AS t(namespace, slug)
       ON CONFLICT (tenant_id, namespace, slug) DO NOTHING`,
      [tenantId, catalogTags.map((tag) => tag.namespace), catalogTags.map((tag) => tag.slug), actor ?? "unknown"]
    );
  }
  await db.query(
    `INSERT INTO memory_item_tags (tenant_id, memory_id, tag_id)
     SELECT $1, $2::uuid, v.id FROM memory_tags_vocab v
      WHERE v.tenant_id = $1 AND v.namespace || ':' || v.slug = ANY($3::text[])
     ON CONFLICT (memory_id, tag_id) DO NOTHING`,
    [tenantId, memoryId, tags.map(tagString)]
  );
}

export type TagBackfillProject = { projectId: string; client: string | null; product: string | null; memories: number; wouldLink: number };

const BACKFILL_LINKS = `
  mem AS (
    SELECT m.id, m.project_id, m.client_id FROM memory_items m
     WHERE m.tenant_id = $1 AND m.status = 'active' AND m.deleted_at IS NULL AND m.scope_level IN ('project', 'session')
       AND ($2::text IS NULL OR m.project_id = $2)
  ),
  wanted AS (
    SELECT mem.id AS memory_id, mem.project_id, 'client' AS namespace, c.client_id AS slug, c.name AS label, 0 AS ord
      FROM mem JOIN clients c ON c.tenant_id = $1 AND c.client_id = mem.client_id AND c.status = 'active'
    UNION ALL
    SELECT mem.id, mem.project_id, 'product', p.product_id, p.name, 1
      FROM mem JOIN product_projects pp ON pp.tenant_id = $1 AND pp.project_id = mem.project_id
      JOIN products p ON p.tenant_id = pp.tenant_id AND p.product_id = pp.product_id AND p.status = 'active'
  ),
  missing AS (
    SELECT w.*, row_number() OVER (PARTITION BY w.memory_id ORDER BY w.ord, w.slug) AS rn,
           (SELECT count(*) FROM memory_item_tags mit WHERE mit.memory_id = w.memory_id) AS have
      FROM wanted w
     WHERE NOT EXISTS (SELECT 1 FROM memory_item_tags mit JOIN memory_tags_vocab v ON v.id = mit.tag_id
                        WHERE mit.memory_id = w.memory_id AND v.tenant_id = $1 AND v.namespace = w.namespace AND v.slug = w.slug)
  ),
  links AS (SELECT * FROM missing WHERE have + rn <= ${MAX_TAGS})`;

export async function backfillDerivedTags(
  pool: Pool, tenantId: string, options: { apply: boolean; projectId?: string; actor: string | null }
): Promise<{ dryRun: true; projects: TagBackfillProject[] } | { linked: number; projects: number }> {
  const params = [tenantId, options.projectId ?? null];
  if (!options.apply) {
    const rows = (await pool.query(
      `WITH ${BACKFILL_LINKS}
       SELECT w.project_id,
              min(w.slug) FILTER (WHERE w.namespace = 'client') AS client,
              min(w.slug) FILTER (WHERE w.namespace = 'product') AS product,
              (SELECT count(*) FROM mem WHERE mem.project_id = w.project_id)::int AS memories,
              (SELECT count(*) FROM links l WHERE l.project_id = w.project_id)::int AS would_link
         FROM wanted w GROUP BY w.project_id ORDER BY w.project_id`,
      params
    )).rows;
    return { dryRun: true, projects: rows.map((row) => ({
      projectId: String(row.project_id), client: row.client ?? null, product: row.product ?? null,
      memories: Number(row.memories), wouldLink: Number(row.would_link)
    })) };
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `WITH ${BACKFILL_LINKS}
       INSERT INTO memory_tags_vocab (tenant_id, namespace, slug, label, created_by)
       SELECT DISTINCT $1, namespace, slug, label, $3::text FROM links
       ON CONFLICT (tenant_id, namespace, slug) DO NOTHING`,
      [...params, options.actor ?? "unknown"]
    );
    const done = (await client.query(
      `WITH ${BACKFILL_LINKS},
       added AS (
         INSERT INTO memory_item_tags (tenant_id, memory_id, tag_id)
         SELECT $1, l.memory_id, v.id FROM links l
           JOIN memory_tags_vocab v ON v.tenant_id = $1 AND v.namespace = l.namespace AND v.slug = l.slug
         ON CONFLICT (memory_id, tag_id) DO NOTHING
         RETURNING memory_id
       )
       SELECT count(*)::int AS linked, count(DISTINCT m.project_id)::int AS projects
         FROM added JOIN memory_items m ON m.id = added.memory_id`,
      params
    )).rows[0];
    await client.query("COMMIT");
    return { linked: Number(done.linked), projects: Number(done.projects) };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export function tagFilterClauses(tags: readonly string[] | undefined, add: (value: unknown) => string, table = "memory_items"): string[] {
  if (!tags?.length) return [];
  const byNamespace = new Map<string, string[]>();
  let malformed = false;
  for (const raw of dedupeTags(tags)) {
    const tag = parseTag(raw);
    if (!tag) { malformed = true; continue; }
    byNamespace.set(tag.namespace, [...(byNamespace.get(tag.namespace) ?? []), tag.slug]);
  }
  const clauses: string[] = [];
  if (malformed) clauses.push("false");
  for (const [namespace, slugs] of byNamespace) {
    clauses.push(
      `EXISTS (SELECT 1 FROM memory_item_tags mit JOIN memory_tags_vocab mtv ON mtv.id = mit.tag_id` +
      ` WHERE mit.memory_id = ${table}.id AND mit.tenant_id = ${table}.tenant_id AND mtv.tenant_id = ${table}.tenant_id` +
      ` AND mtv.namespace = ${add(namespace)} AND mtv.slug = ANY(${add(slugs)}::text[]))`
    );
  }
  return clauses;
}

export async function tagsForMemories(db: Queryable, ids: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>(ids.map((id) => [id, []]));
  if (!ids.length) return out;
  const result = await db.query(
    `SELECT mit.memory_id::text AS memory_id, mtv.namespace || ':' || mtv.slug AS tag
       FROM memory_item_tags mit JOIN memory_tags_vocab mtv ON mtv.id = mit.tag_id AND mtv.tenant_id = mit.tenant_id
      WHERE mit.memory_id = ANY($1::uuid[])
      ORDER BY 1, 2`,
    [[...ids]]
  );
  for (const row of result.rows) out.get(String(row.memory_id))?.push(String(row.tag));
  return out;
}

export async function withTags<T extends Record<string, unknown>>(db: Queryable, rows: T[]): Promise<Array<T & { tags: string[] }>> {
  const ids = rows.map((row) => String(row.id ?? "")).filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  const tags = await tagsForMemories(db, ids);
  return rows.map((row) => ({ ...row, tags: tags.get(String(row.id)) ?? [] }));
}

export type TagEntry = { tag: string; namespace: TagNamespace; slug: string; label: string; status: "active" | "archived" };

export async function listTags(
  db: Queryable,
  tenantId: string,
  options: { namespace?: TagNamespace; q?: string; includeArchived?: boolean }
): Promise<TagEntry[]> {
  const words = (options.q ?? "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  const result = await db.query(
    `SELECT namespace, slug, label, status FROM (
       SELECT namespace, slug, label, status FROM memory_tags_vocab
        WHERE tenant_id = $1 AND namespace IN ('kind', 'team', 'topic')
       UNION ALL
       SELECT 'client', client_id, name, status FROM clients WHERE tenant_id = $1
       UNION ALL
       SELECT 'product', product_id, name, status FROM products WHERE tenant_id = $1
     ) t
     WHERE ($2::text IS NULL OR namespace = $2)
       AND ($3::boolean OR status = 'active')
       AND NOT EXISTS (
         SELECT 1 FROM unnest($4::text[]) AS w
          WHERE position(w IN lower(slug || ' ' || label)) = 0
       )
     ORDER BY namespace, slug
     LIMIT 1000`,
    [tenantId, options.namespace ?? null, options.includeArchived === true, words]
  );
  return result.rows.map((row) => ({
    tag: `${row.namespace}:${row.slug}`,
    namespace: row.namespace as TagNamespace,
    slug: String(row.slug),
    label: String(row.label),
    status: row.status === "archived" ? "archived" : "active"
  }));
}

export async function createTag(
  pool: Pool,
  tenantId: string,
  input: { namespace: ManagedNamespace; slug: string; label: string },
  actor: string
): Promise<{ tag: TagEntry; created: boolean }> {
  return inTransaction(pool, async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`tag-name:${tenantId}:${input.namespace}`]);
    const existing = await db.query(`SELECT namespace, slug, label, status FROM memory_tags_vocab
      WHERE tenant_id = $1 AND namespace = $2 AND (slug = $3 OR (status = 'active' AND ${NAME_FOLD("label")} = ${NAME_FOLD("$4")}))
      ORDER BY slug LIMIT 1`, [tenantId, input.namespace, input.slug, input.label]);
    const created = existing.rows.length === 0;
    const row = existing.rows[0] ?? (await db.query(
      `INSERT INTO memory_tags_vocab (tenant_id, namespace, slug, label, created_by)
       VALUES ($1, $2, $3, $4, $5) RETURNING namespace, slug, label, status`,
      [tenantId, input.namespace, input.slug, input.label, actor]
    )).rows[0];
    return { created, tag: { tag: `${row.namespace}:${row.slug}`, namespace: row.namespace, slug: row.slug, label: row.label, status: row.status } };
  });
}

export async function setTagStatus(
  db: Queryable,
  tenantId: string,
  namespace: ManagedNamespace,
  slug: string,
  status: "active" | "archived"
): Promise<TagEntry | null> {
  const result = await db.query(
    `UPDATE memory_tags_vocab SET status = $4
      WHERE tenant_id = $1 AND namespace = $2 AND slug = $3
      RETURNING namespace, slug, label, status`,
    [tenantId, namespace, slug, status]
  );
  const row = result.rows[0];
  return row ? { tag: `${row.namespace}:${row.slug}`, namespace: row.namespace, slug: row.slug, label: row.label, status: row.status } : null;
}
