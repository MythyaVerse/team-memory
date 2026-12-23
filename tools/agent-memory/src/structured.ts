import type { Pool } from "pg";
import type { MemoryType, ReadLevel } from "./repository";
import { personalRows } from "./personal-scope";

export const STRUCTURED_INTENTS = [
  "count_memories",
  "latest",
  "timeline",
  "relationships",
  "who_owns",
  "supersession_chain",
  "open_blockers"
] as const;

export type StructuredIntent = (typeof STRUCTURED_INTENTS)[number];
export type RecallMode = "structured" | "semantic" | "hybrid";
export type StructuredStatus = "active" | "superseded" | "deleted" | "expired" | "archived";

export interface StructuredParams {
  scope?: ReadLevel;
  type?: MemoryType;
  status?: StructuredStatus;
  since?: string;
  from?: string;
  to?: string;
  entity?: string;
  relType?: string;
  id?: string;
  limit?: number;
}

export interface StructuredRouteInput {
  tenantId?: string;
  projectId?: string;
  readLevel?: ReadLevel;
  mode?: RecallMode;
  intent?: StructuredIntent;
  query?: string;
  memoryTypes?: MemoryType[];
  params?: Record<string, unknown>;
}

export interface StructuredRoute {
  mode: RecallMode;
  intent?: StructuredIntent;
  params: StructuredParams;
  reason: string;
}

export interface StructuredQueryInput {
  tenantId?: string;
  userId?: string;
  actorUserId?: string;
  privilegedPrivateAccess?: boolean;
  privateOwner?: string;
  clientId?: string;
  agentId?: string;
  projectId?: string;
  readLevel?: ReadLevel;
  query?: string;
  intent: StructuredIntent;
  params?: StructuredParams | Record<string, unknown>;
}

export interface BuiltStructuredQuery {
  intent: StructuredIntent;
  sql: string;
  values: unknown[];
}

type Queryable = Pick<Pool, "query">;

export const MAX_QUERY_CHARS = 4_000;
export const MAX_ENTITY_CHARS = 200;

export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  return /\p{Surrogate}$/u.test(head) ? head.slice(0, -1) : head;
}

const MEMORY_TYPES = new Set<MemoryType>(["episodic", "semantic", "procedural"]);
const STATUSES = new Set<StructuredStatus>(["active", "superseded", "deleted", "expired", "archived"]);

function tenant(input?: string): string {
  return input?.trim() || "default";
}

function textParam(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function entityParam(value: unknown): string | undefined {
  const entity = textParam(value);
  return entity && cutText(entity, MAX_ENTITY_CHARS);
}

function normalizeLimit(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 10;
  return Math.min(Math.trunc(parsed), 100);
}

function normalizeParams(params: Record<string, unknown> | StructuredParams | undefined, input?: { readLevel?: ReadLevel }): StructuredParams {
  const raw = params ?? {};
  const scope = input?.readLevel === "personal" ? "personal"
    : raw.scope === "company" || input?.readLevel === "company" ? "company" : input?.readLevel ?? "project";
  const type = MEMORY_TYPES.has(raw.type as MemoryType) ? (raw.type as MemoryType) : undefined;
  const status = STATUSES.has(raw.status as StructuredStatus) ? (raw.status as StructuredStatus) : undefined;
  return {
    scope,
    type,
    status,
    since: textParam(raw.since),
    from: textParam(raw.from),
    to: textParam(raw.to),
    entity: entityParam(raw.entity),
    relType: textParam(raw.relType),
    id: textParam(raw.id),
    limit: raw.limit === undefined ? undefined : normalizeLimit(raw.limit)
  };
}

function addValue(values: unknown[], value: unknown): string {
  values.push(value);
  return `$${values.length}`;
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (char) => `\\${char}`);
}

export function likePattern(input: string): string {
  return `%${escapeLike(input)}%`;
}

function addMemoryScope(
  where: string[],
  values: unknown[],
  alias: string,
  input: StructuredQueryInput,
  params: StructuredParams
): void {
  where.push(`${alias}.tenant_id = ${addValue(values, tenant(input.tenantId))}`);
  if (params.scope === "company" || input.readLevel === "company") {
    where.push(`${alias}.scope_level = 'company'`);
    return;
  }

  if (params.scope === "client") {
    if (!input.clientId?.trim()) throw new Error("clientId is required for client-scoped structured queries");
    where.push(`${alias}.scope_level = 'client' AND ${alias}.client_id = ${addValue(values, input.clientId.trim())}`);
    return;
  }

  const actor = input.actorUserId?.trim();
  const namedOwner = input.privateOwner?.trim();
  const personal = params.scope !== "personal" && input.privilegedPrivateAccess
    ? (namedOwner ? `(${personalRows(alias, addValue(values, actor || null), "true")} AND ${alias}.user_id = ${addValue(values, namedOwner)})` : "false")
    : personalRows(alias, addValue(values, actor || null), input.privilegedPrivateAccess ? "true" : "false");
  if (params.scope === "personal") {
    where.push(personal);
    if (input.privilegedPrivateAccess && input.privateOwner) where.push(`${alias}.user_id = ${addValue(values, input.privateOwner)}`);
    return;
  }
  if (params.scope === "private") {
    if (!actor && !input.privilegedPrivateAccess) throw new Error("a caller identity is required when readLevel is 'private'");
    const owner = input.privilegedPrivateAccess ? input.privateOwner?.trim() : actor;
    where.push(`((${alias}.scope_level = 'private'${owner ? ` AND ${alias}.user_id = ${addValue(values, owner)}` : ""}) OR ${personal})`);
    return;
  }

  const projectId = input.projectId?.trim();
  if (!projectId) throw new Error("projectId is required for project-scoped structured queries");
  const projectParam = addValue(values, projectId);
  const privateRows = actor ? ` OR (${alias}.scope_level = 'private' AND ${alias}.project_id = ${projectParam} AND ${alias}.user_id = ${addValue(values, actor)})` : "";
  where.push(`((${alias}.scope_level IN ('project','session') AND ${alias}.project_id = ${projectParam})${privateRows} OR ${personal})`);
}

function addRelationshipScope(
  where: string[],
  values: unknown[],
  alias: string,
  input: StructuredQueryInput,
  params: StructuredParams
): void {
  where.push(`${alias}.tenant_id = ${addValue(values, tenant(input.tenantId))}`);
  for (const endpoint of ["source_memory_id", "target_memory_id"]) {
    const endpointWhere: string[] = [ `endpoint.id = ${alias}.${endpoint}` ];
    addMemoryScope(endpointWhere, values, "endpoint", input, params);
    where.push(`EXISTS (SELECT 1 FROM memory_items endpoint WHERE ${endpointWhere.join(" AND ")})`);
  }
}

function addEntityFilter(where: string[], values: unknown[], alias: string, fields: string[], entity?: string): void {
  if (!entity) return;
  const param = addValue(values, likePattern(entity));
  where.push(`(${fields.map((field) => `coalesce(${alias}.${field}, '') ILIKE ${param} ESCAPE '\\'`).join(" OR ")} OR ${alias}.metadata::text ILIKE ${param} ESCAPE '\\')`);
}

function buildMemoryWhere(input: StructuredQueryInput, params: StructuredParams): { where: string[]; values: unknown[] } {
  const values: unknown[] = [];
  const where: string[] = ["m.deleted_at IS NULL"];
  addMemoryScope(where, values, "m", input, params);
  where.push(`m.status = ${addValue(values, params.status ?? "active")}`);
  if (params.type) where.push(`m.memory_type = ${addValue(values, params.type)}`);
  if (params.since) where.push(`coalesce(m.effective_date, m.created_at) >= ${addValue(values, params.since)}::timestamptz`);
  if (params.from) where.push(`coalesce(m.effective_date, m.created_at) >= ${addValue(values, params.from)}::timestamptz`);
  if (params.to) where.push(`coalesce(m.effective_date, m.created_at) <= ${addValue(values, params.to)}::timestamptz`);
  addEntityFilter(where, values, "m", ["content", "summary", "source"], params.entity);
  return { where, values };
}

function buildTimelineQuery(input: StructuredQueryInput, params: StructuredParams): BuiltStructuredQuery {
  const values: unknown[] = [];
  const where: string[] = [];
  addMemoryScope(where, values, "e", input, params);
  if (params.from) where.push(`e.event_time >= ${addValue(values, params.from)}::timestamptz`);
  if (params.to) where.push(`e.event_time <= ${addValue(values, params.to)}::timestamptz`);
  addEntityFilter(where, values, "e", ["actor", "action", "context", "outcome"], params.entity);
  const limitParam = addValue(values, normalizeLimit(params.limit));
  return {
    intent: "timeline",
    values,
    sql: `
      SELECT e.id, e.tenant_id, e.project_id, e.scope_level, e.event_time, e.actor, e.action, e.context, e.outcome, e.importance, e.confidence, e.metadata
      FROM episodic_events e
      WHERE ${where.join(" AND ")}
      ORDER BY e.event_time DESC, e.created_at DESC
      LIMIT ${limitParam}
    `
  };
}

function buildRelationshipQuery(input: StructuredQueryInput, params: StructuredParams, ownershipOnly: boolean): BuiltStructuredQuery {
  const seedValues: unknown[] = [];
  const seedWhere: string[] = ["m.deleted_at IS NULL", "m.status = 'active'"];
  addMemoryScope(seedWhere, seedValues, "m", input, params);
  addEntityFilter(seedWhere, seedValues, "m", ["content", "summary", "source"], params.entity);

  const relationshipWhere: string[] = [];
  addRelationshipScope(relationshipWhere, seedValues, "r", input, params);
  if (ownershipOnly) {
    relationshipWhere.push(`r.relationship_type = ANY(${addValue(seedValues, ["owns", "owner", "owned_by", "responsible_for"])}::text[])`);
  } else if (params.relType) {
    relationshipWhere.push(`r.relationship_type = ${addValue(seedValues, params.relType)}`);
  }
  const limitParam = addValue(seedValues, normalizeLimit(params.limit));

  return {
    intent: ownershipOnly ? "who_owns" : "relationships",
    values: seedValues,
    sql: `
      WITH RECURSIVE seed AS (
        SELECT m.id
        FROM memory_items m
        WHERE ${seedWhere.join(" AND ")}
        ORDER BY coalesce(m.effective_date, m.created_at) DESC
        LIMIT 25
      ),
      walk AS (
        SELECT r.*, 1 AS depth
        FROM memory_relationships r
        JOIN seed s ON s.id = r.source_memory_id OR s.id = r.target_memory_id
        WHERE ${relationshipWhere.join(" AND ")}
        UNION ALL
        SELECT r2.*, walk.depth + 1 AS depth
        FROM memory_relationships r2
        JOIN walk ON r2.source_memory_id = walk.target_memory_id
        WHERE walk.depth < 3
          AND r2.tenant_id = walk.tenant_id
          AND r2.project_id = walk.project_id
          AND ${relationshipWhere.map((clause) => clause.replaceAll("r.", "r2.")).join(" AND ")}
      )
      SELECT *
      FROM walk
      ORDER BY depth ASC, created_at DESC
      LIMIT ${limitParam}
    `
  };
}

function buildSupersessionQuery(input: StructuredQueryInput, params: StructuredParams): BuiltStructuredQuery {
  if (!params.id && !params.entity) {
    return {
      intent: "supersession_chain",
      values: [],
      sql: "SELECT * FROM memory_relationships WHERE false"
    };
  }

  const values: unknown[] = [];
  const seedWhere: string[] = ["m.deleted_at IS NULL"];
  addMemoryScope(seedWhere, values, "m", input, params);
  if (params.id) seedWhere.push(`m.id = ${addValue(values, params.id)}::uuid`);
  addEntityFilter(seedWhere, values, "m", ["content", "summary", "source"], params.entity);
  const relationshipWhere: string[] = [];
  addRelationshipScope(relationshipWhere, values, "r", input, params);
  relationshipWhere.push("r.relationship_type IN ('supersedes','superseded_by')");
  const limitParam = addValue(values, normalizeLimit(params.limit));

  return {
    intent: "supersession_chain",
    values,
    sql: `
      WITH RECURSIVE seed AS (
        SELECT m.id
        FROM memory_items m
        WHERE ${seedWhere.join(" AND ")}
        LIMIT 25
      ),
      chain AS (
        SELECT r.*, 1 AS depth
        FROM memory_relationships r
        JOIN seed s ON s.id = r.source_memory_id OR s.id = r.target_memory_id
        WHERE ${relationshipWhere.join(" AND ")}
        UNION ALL
        SELECT r2.*, chain.depth + 1 AS depth
        FROM memory_relationships r2
        JOIN chain ON r2.source_memory_id = chain.target_memory_id OR r2.target_memory_id = chain.source_memory_id
        WHERE chain.depth < 10
          AND r2.tenant_id = chain.tenant_id
          AND r2.project_id = chain.project_id
          AND r2.relationship_type IN ('supersedes','superseded_by')
          AND ${relationshipWhere.map((clause) => clause.replaceAll("r.", "r2.")).join(" AND ")}
      )
      SELECT *
      FROM chain
      ORDER BY depth ASC, created_at DESC
      LIMIT ${limitParam}
    `
  };
}

export function buildStructuredQuery(input: StructuredQueryInput): BuiltStructuredQuery {
  const params = normalizeParams(input.params, input);
  if (input.intent === "open_blockers") {
    throw new Error("open_blockers is deferred; no blocker table exists yet");
  }
  if (input.intent === "timeline") return buildTimelineQuery(input, params);
  if (input.intent === "relationships") return buildRelationshipQuery(input, params, false);
  if (input.intent === "who_owns") return buildRelationshipQuery(input, params, true);
  if (input.intent === "supersession_chain") return buildSupersessionQuery(input, params);

  const { where, values } = buildMemoryWhere(input, params);
  if (input.intent === "count_memories") {
    return {
      intent: input.intent,
      values,
      sql: `
        SELECT count(*)::int AS count
        FROM memory_items m
        WHERE ${where.join(" AND ")}
      `
    };
  }

  const limitParam = addValue(values, normalizeLimit(params.limit));
  return {
    intent: "latest",
    values,
    sql: `
      SELECT m.id, m.tenant_id, m.project_id, m.scope_level, m.memory_type, m.content, m.summary, m.source,
             m.importance, m.confidence, m.status, m.effective_date, m.created_at, m.metadata
      FROM memory_items m
      WHERE ${where.join(" AND ")}
      ORDER BY coalesce(m.effective_date, m.created_at) DESC, m.created_at DESC
      LIMIT ${limitParam}
    `
  };
}

async function logStructuredQuery(pool: Queryable, input: StructuredQueryInput, params: StructuredParams, resultCount: number): Promise<void> {
  await pool.query(
    `INSERT INTO memory_access_log
       (tenant_id, user_id, agent_id, project_id, operation, query, result_count, metadata)
     VALUES ($1,$2,$3,$4,'structured_query',$5,$6,$7::jsonb)`,
    [
      tenant(input.tenantId),
      input.userId ?? null,
      input.agentId ?? null,
      input.projectId ?? null,
      input.query ?? null,
      resultCount,
      JSON.stringify({
        intent: input.intent,
        readLevel: params.scope ?? input.readLevel ?? "project",
        params
      })
    ]
  );
}

export async function executeStructuredQuery(pool: Queryable, request: StructuredQueryInput): Promise<Record<string, unknown>> {
  const input = { ...request, query: request.query === undefined ? undefined : cutText(request.query, MAX_QUERY_CHARS) };
  const params = normalizeParams(input.params, input);
  if (input.intent === "open_blockers") {
    await logStructuredQuery(pool, input, params, 0);
    return {
      mode: "structured",
      intent: input.intent,
      params,
      rows: [],
      result_count: 0,
      deferred: "No blocker memory type/table exists yet; represent blockers as semantic/procedural memories or add an additive blocker schema first.",
      generatedAt: new Date().toISOString()
    };
  }

  const built = buildStructuredQuery({ ...input, params });
  const result = await pool.query(built.sql, built.values);
  const rows = result.rows ?? [];
  await logStructuredQuery(pool, input, params, rows.length);
  return {
    mode: "structured",
    intent: input.intent,
    params,
    value: input.intent === "count_memories" ? Number(rows[0]?.count ?? 0) : undefined,
    rows,
    result_count: rows.length,
    generatedAt: new Date().toISOString()
  };
}

function extractDate(query: string): string | undefined {
  return query.match(/\b\d{4}-\d{2}-\d{2}(?:T[0-9:.+-]+Z?)?\b/)?.[0];
}

function detectType(query: string): MemoryType | undefined {
  for (const type of MEMORY_TYPES) {
    if (new RegExp(`\\b${type}\\b`, "i").test(query)) return type;
  }
  return undefined;
}

function detectStatus(query: string): StructuredStatus | undefined {
  for (const status of STATUSES) {
    if (new RegExp(`\\b${status}\\b`, "i").test(query)) return status;
  }
  return undefined;
}

function extractEntity(query: string): string | undefined {
  const patterns = [
    /\b(?:about|on|for|of)\s+(.+?)(?:\?|$)/i,
    /\bwho\s+owns\s+(.+?)(?:\?|$)/i,
    /\btimeline\s+(?:(?:for|of)\s*)?(.+?)(?:\s+from\s+\d{4}-\d{2}-\d{2}|\?|$)/i
  ];
  const text = query.replace(/\s{16,}/g, (run) => (/[\n\r\p{Zl}\p{Zp}]/u.test(run) ? "\n" : " "));
  for (const pattern of patterns) {
    const match = text.match(pattern)?.[1]?.trim();
    if (match) return cutText(match, MAX_ENTITY_CHARS);
  }
  return undefined;
}

export function routeMemoryQuery(input: StructuredRouteInput): StructuredRoute {
  const query = cutText(input.query?.trim() ?? "", MAX_QUERY_CHARS);
  const lower = query.toLowerCase();
  const params = normalizeParams(input.params, input);
  params.type ??= detectType(query) ?? input.memoryTypes?.[0];
  params.status ??= detectStatus(query);
  params.since ??= /\bsince\b/i.test(query) ? extractDate(query) : undefined;
  params.from ??= /\bfrom\b/i.test(query) ? extractDate(query) : undefined;
  params.entity ??= extractEntity(query);

  if (input.intent) {
    return { mode: input.mode ?? "structured", intent: input.intent, params, reason: "explicit intent" };
  }
  if (input.mode === "structured") {
    return { mode: "structured", intent: "latest", params, reason: "explicit structured mode without intent defaults to latest" };
  }

  if (/\b(how many|count|total number|number of)\b/.test(lower)) {
    return { mode: "structured", intent: "count_memories", params, reason: "count-like factual query" };
  }
  if (/\b(who owns|owner|responsible for)\b/.test(lower)) {
    return { mode: "structured", intent: "who_owns", params, reason: "ownership relationship query" };
  }
  if (/\b(timeline|when|history|events?)\b/.test(lower)) {
    return { mode: "structured", intent: "timeline", params, reason: "time/event factual query" };
  }
  if (/\b(supersession|superseded|supersedes|replaced by)\b/.test(lower)) {
    return { mode: "structured", intent: "supersession_chain", params, reason: "supersession query" };
  }
  if (/\b(latest|current|status|list|recent)\b/.test(lower)) {
    return { mode: "structured", intent: "latest", params, reason: "latest/current/list factual query" };
  }
  if (/\b(compare|similar|related|relationship|links?)\b/.test(lower)) {
    return { mode: input.mode ?? "hybrid", intent: "relationships", params, reason: "ambiguous relationship query uses deterministic filters plus ranking" };
  }
  return { mode: input.mode ?? "semantic", params, reason: "open-ended knowledge query" };
}

export function structuredFilterSummary(params: StructuredParams | undefined): Record<string, unknown> | null {
  if (!params) return null;
  const summary: Record<string, unknown> = {};
  for (const key of ["scope", "type", "status", "since", "from", "to", "entity", "relType", "id"] as const) {
    if (params[key] !== undefined) summary[key] = params[key];
  }
  return Object.keys(summary).length ? summary : null;
}
