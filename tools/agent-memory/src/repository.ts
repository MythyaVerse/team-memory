import { catalogMutation, CatalogEditRefusal, holdsSecret, type CatalogActor } from "./catalog-changes";
import {
  inTransaction,
  CLIENT_KINDS,
  CLIENT_STAGES,
  RESERVED_CLIENT_IDS,
  assertClientIdFree,
  type ClientKind,
  type ClientStage
} from "./shared";
import type { Pool, PoolClient } from "pg";
import type Redis from "ioredis";
import { personalRows } from "./personal-scope";
import { attachTags, MAX_TAGS, tagFilterClauses, tagsForMemories, tagString, withTags, type ParsedTag } from "./memory-tags";
import { SCOPE_LEVELS, applyScopeImportanceFloor, normalizeScopeLevel, scopeRankBoost, type AppConfig, type ScopeLevel } from "./config";
import { extractAnchors, memoryAnchors } from "./anchors";
import { recordChanges } from "./quality-changes";
import { embedQuery, embedText, embedTexts, embeddingModelName, formatVector } from "./embedding";
import { rerankRows } from "./rerank";
import { parseQueryTime } from "./query-time";
import { queryPeoplePattern } from "./query-people";
import {
  type ConsolidationRequest,
  type DedupeCandidate,
  type DuplicateLink,
  chooseWinner,
  planContentDuplicates,
  planSupersessions
} from "./consolidation";
import { type RankedRow, rrfFuse, computeRecencyBoostFactor, getSourceTierFactor, salienceBoostFactor, unreadDecayFactor } from "./rrf";
import { cutText, MAX_ENTITY_CHARS, MAX_QUERY_CHARS, type RecallMode, type StructuredIntent, type StructuredParams } from "./structured";

const ARCHIVE_AFTER_DAYS = 180;
const ARCHIVE_MAX_PER_RUN = 1000;
const RULE_EXPIRY_MAX_PER_RUN = 2000;

export function ruleExpiryDays(input: {
  summary?: string | null;
  content: string;
  source?: string | null;
  metadata?: Record<string, unknown> | null;
  scopeLevel?: string | null;
}): number {
  if (input.scopeLevel === "personal") return 0;
  const summary = input.summary?.trim() || input.content.split(/[\r\n]/, 1)[0].trim();
  if (/^handoff\b(?!-)|resume prompt/i.test(summary)) return 7;
  if (input.metadata?.compactCheckpoint === true || input.source?.endsWith("pre-compact-hook")) return 30;
  return 0;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export type MemoryType = "episodic" | "semantic" | "procedural";
export type ReadLevel = "project" | "client" | "company" | "private" | "personal";

export type WorkingMemoryScope = { tenantId?: string; projectId?: string };

export interface MemoryItemInput {
  tenantId?: string;
  userId?: string;
  projectId: string;
  clientId?: string;
  clientVersion?: string;
  scopeLevel?: ScopeLevel;
  agentId?: string;
  memoryType: MemoryType;
  content: string;
  summary?: string;
  source?: string;
  importance?: number;
  confidence?: number;
  expiresAt?: string;
  effectiveDate?: string;
  metadata?: Record<string, unknown>;
  embedding?: number[];
  embeddingModel?: string;
  anchors?: string[];
}

export interface EpisodicEventInput {
  tenantId?: string;
  userId?: string;
  projectId: string;
  clientId?: string;
  clientVersion?: string;
  scopeLevel?: ScopeLevel;
  eventTime?: string;
  actor: string;
  action: string;
  context?: string;
  outcome?: string;
  importance?: number;
  confidence?: number;
  metadata?: Record<string, unknown>;
  embedding?: number[];
  embeddingModel?: string;
}

export interface SearchInput {
  tenantId?: string;
  userId?: string;
  actorUserId?: string;
  projectId?: string;
  clientId?: string;
  clientVersion?: string;
  synapseVersion?: string;
  readLevel?: ReadLevel;
  actorRole?: string;
  privilegedPrivateAccess?: boolean;
  privateOwner?: string;
  agentId?: string;
  memoryTypes?: MemoryType[];
  query?: string;
  embedding?: number[];
  metadataContains?: Record<string, unknown>;
  minImportance?: number;
  boostWeight?: number;
  excludeNoise?: boolean;
  noTouch?: boolean;
  noAccessLog?: boolean;
  anchors?: string[];
  limit?: number;
  mode?: RecallMode;
  intent?: StructuredIntent;
  structuredParams?: StructuredParams;
  tags?: string[];
  ranking?: "rrf" | "linear";
  rerank?: boolean;
  now?: Date;
  linearWeights?: Partial<LinearWeights>;
}

export interface LinearWeights {
  keyword: number;
  anchor: number;
  prior: number;
  time: number;
  person: number;
}

export interface ProjectScope {
  tenantId?: string;
  userId?: string;
  actorUserId?: string;
  projectId: string;
  privilegedPrivateAccess?: boolean;
  canCompanyRead?: boolean;
  grants?: { client(clientId: string): boolean; project(projectId: string): boolean };
}

function tenant(input?: string): string {
  return input?.trim().toLowerCase() || "default";
}

function limit(input?: number): number {
  if (!input) return 10;
  return Math.min(Math.max(input, 1), 100);
}

function vectorOrNull(embedding: number[] | undefined, config: AppConfig): string | null {
  return embedding ? formatVector(embedding, config.embeddingDim) : null;
}

function rowScopeLevel(value: unknown): ScopeLevel {
  return SCOPE_LEVELS.includes(value as ScopeLevel) ? (value as ScopeLevel) : "project";
}

function withoutEmbedding(row: Record<string, unknown>): Record<string, unknown> {
  const { embedding: _embedding, ...rest } = row;
  return rest;
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (char) => `\\${char}`);
}

const MAX_QUERY_WORDS = 64;

function queryFromWords(words: string[], operator: "|" | "&"): string | null {
  if (!words.length) return null;
  return words.map((word) => `'${word.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`).join(` ${operator} `);
}

const FILED_CLIENT =
  "coalesce($4::text, (SELECT pc.client_id FROM project_clients pc " +
  "WHERE pc.tenant_id = $1 AND pc.project_id = $3 AND $5::text IN ('project', 'session')))";

const NOT_NOISE = "(coalesce(agent_id, '') NOT LIKE '%stop-hook-fallback' AND coalesce(summary, '') NOT LIKE 'Compact checkpoint%')";

const LINEAR_WEIGHTS: LinearWeights = { keyword: 0.9, anchor: 0.9, prior: 0.2, time: 2, person: 0.5 };

function readable(alias: string, actor: string, privileged: string, companyRead: string): string {
  const prefix = alias ? `${alias}.` : "";
  return `(${privileged}::boolean OR ${prefix}scope_level <> 'private' OR ${prefix}user_id = ${actor}) AND (${prefix}scope_level <> 'personal' OR ${personalRows(alias, actor, privileged)}) AND (${companyRead}::boolean OR ${prefix}scope_level <> 'company')`;
}

function grantedEnd(row: Record<string, unknown>, linkProject: unknown, grants: ProjectScope["grants"]): boolean {
  if (!grants) return true;
  if (row.scope_level === "client") return grants.client(String(row.client_id));
  if (row.scope_level === "company" || row.scope_level === "personal" || row.project_id === linkProject) return true;
  return grants.project(String(row.project_id));
}

function readerValues(scope?: ProjectScope): [string | null, boolean, boolean] {
  return [scope?.actorUserId?.trim() || null, scope?.privilegedPrivateAccess === true, !scope || scope.canCompanyRead === true];
}

const SIMILAR_COSINE = 0.85;
const SIMILAR_ANCHORS = 2;
const SIMILAR_LIMIT = 3;

function briefMemory(row: Record<string, unknown>): { id: string; summary: string; date: string } {
  return { id: String(row.id), summary: String(row.summary ?? ""), date: new Date(row.memory_date as string | Date).toISOString().slice(0, 10) };
}

export interface SupersedeSkip {
  id: string;
  reason: "not_found" | "not_active" | "forbidden";
}

async function resolveEmbedding(
  text: string,
  supplied: number[] | undefined,
  config: AppConfig
): Promise<{ vector: string | null; model?: string }> {
  if (supplied) {
    return { vector: formatVector(supplied, config.embeddingDim), model: "client-supplied" };
  }
  const generated = await embedText(text, config);
  return {
    vector: generated ? formatVector(generated, config.embeddingDim) : null,
    model: generated ? embeddingModelName(config) : undefined
  };
}

export class ClientNotRegisteredError extends Error {
  readonly code = "CLIENT_NOT_REGISTERED";
}

export class ClientInUseError extends Error {
  readonly code = "CLIENT_IN_USE";
}

export class PersonalProjectRenameError extends Error {}

export class MemoryRepository {
  constructor(
    readonly pool: Pool,
    private readonly redis: Redis,
    private readonly config: AppConfig
  ) {}

  private get enforceClientRegistry(): boolean {
    return this.config.enforceClientRegistry === true;
  }

  private rowOwner(supplied: string | undefined, scopeLevel: ScopeLevel): string {
    const trimmed = supplied?.trim();
    if (trimmed) return trimmed;
    if (scopeLevel === "private" || scopeLevel === "personal") {
      throw new Error(`a ${scopeLevel} memory requires an owner; the caller could not be identified`);
    }
    return this.config.defaultRowOwner || "agent";
  }

  private workingMemoryKey(scope: WorkingMemoryScope, sessionId: string): string {
    return `working:${tenant(scope.tenantId)}:${scope.projectId?.trim() || "_"}:${sessionId}`;
  }

  async setWorkingMemory(scope: WorkingMemoryScope, sessionId: string, state: unknown, ttlSeconds = 86_400): Promise<void> {
    await this.redis.set(this.workingMemoryKey(scope, sessionId), JSON.stringify({ state, updatedAt: new Date().toISOString() }), "EX", ttlSeconds);
  }

  async getWorkingMemory(scope: WorkingMemoryScope, sessionId: string): Promise<unknown | null> {
    const value = await this.redis.get(this.workingMemoryKey(scope, sessionId));
    return value ? JSON.parse(value) : null;
  }

  async deleteWorkingMemory(scope: WorkingMemoryScope, sessionId: string): Promise<void> {
    await this.redis.del(this.workingMemoryKey(scope, sessionId));
  }

  async inventory(
    dimension: "tenants" | "clients" | "projects" | "users" | "owners",
    scope: { tenantId?: string; projectId?: string; clientId?: string } = {}
  ): Promise<Array<Record<string, unknown>>> {
    const column = {
      tenants: "tenant_id",
      clients: "client_id",
      projects: "project_id",
      users: "user_id",
      owners: "user_id"
    }[dimension];

    const values: unknown[] = [];
    const where = ["status = 'active'", "deleted_at IS NULL"];
    const add = (value: unknown): string => {
      values.push(value);
      return `$${values.length}`;
    };
    if (scope.tenantId) where.push(`tenant_id = ${add(tenant(scope.tenantId))}`);
    if (scope.projectId) where.push(`project_id = ${add(scope.projectId)}`);
    if (scope.clientId) where.push(`client_id = ${add(scope.clientId)}`);

    const clientColumn =
      dimension === "projects"
        ? `,
               array_agg(DISTINCT coalesce(client_id, '')) AS client_ids`
        : "";

    const result = await this.pool.query(
      `
        SELECT ${column} AS value,
               count(*)::int AS active_memories,
               count(DISTINCT project_id)::int AS projects,
               count(DISTINCT user_id)::int AS owners,
               min(created_at) AS first_seen,
               max(created_at) AS last_seen${clientColumn}
        FROM memory_items
        WHERE ${where.join(" AND ")}
        GROUP BY ${column}
        ORDER BY count(*) DESC NULLS LAST
      `,
      values
    );
    if (dimension !== "projects") return result.rows;
    return result.rows.map((row) => {
      const ids = (row.client_ids as string[] | null) ?? [];
      const named = ids.filter((id) => id !== "");
      return {
        ...row,
        client_ids: named,
        clientId: named.length === 1 ? named[0] : null,
        unfiled: named.length === 0,
        splitAcrossClients: named.length > 1 || (named.length === 1 && ids.includes(""))
      };
    });
  }

  async promotionCandidates(scope: { tenantId?: string; minImportance?: number } = {}): Promise<Array<Record<string, unknown>>> {
    const values: unknown[] = [scope.minImportance ?? 0.7];
    const where = [
      "status = 'active'",
      "deleted_at IS NULL",
      "scope_level IN ('client','project')",
      "memory_type IN ('semantic','procedural')",
      "importance >= $1",
      "NOT (metadata ? 'promotion')"
    ];
    if (scope.tenantId) {
      values.push(tenant(scope.tenantId));
      where.push(`tenant_id = $${values.length}`);
    }
    const result = await this.pool.query(
      `
        SELECT id, tenant_id, client_id, project_id, scope_level, memory_type,
               summary, content, source, importance, confidence, created_at,
               (metadata->>'confidence_rationale') AS confidence_rationale
        FROM memory_items
        WHERE ${where.join(" AND ")}
        ORDER BY importance DESC, created_at DESC
        LIMIT 100
      `,
      values
    );
    return result.rows.map((row) => ({ ...row, content: String(row.content ?? "").slice(0, 500) }));
  }

  async promoteCandidates(input: {
    tenantId?: string;
    projectId: string;
    minRetrievals?: number;
    days?: number;
    limit?: number;
  }): Promise<Array<Record<string, unknown>>> {
    const bounded = (value: number | undefined, fallback: number, min: number, max: number) => {
      const whole = Math.floor(Number(value ?? fallback));
      return Number.isFinite(whole) ? Math.min(max, Math.max(min, whole)) : fallback;
    };
    const result = await this.pool.query(
      `
        SELECT id, memory_type, coalesce(summary, left(content, 300)) AS summary, retrieval_count, last_retrieved_at,
               created_at, importance
        FROM memory_items
        WHERE tenant_id = $1 AND project_id = $2 AND scope_level = 'project'
          AND status = 'active' AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > now())
          AND memory_type IN ('procedural','semantic')
          AND retrieval_count >= $3
          AND last_retrieved_at >= now() - make_interval(days => $4::int)
          AND ${NOT_NOISE}
        ORDER BY retrieval_count DESC, last_retrieved_at DESC, id
        LIMIT $5
      `,
      [
        tenant(input.tenantId),
        input.projectId,
        bounded(input.minRetrievals, 5, 1, 1000),
        bounded(input.days, 30, 1, 365),
        bounded(input.limit, 50, 1, 200)
      ]
    );
    return result.rows.map((row) => ({
      id: row.id,
      memoryType: row.memory_type,
      summary: row.summary,
      retrievalCount: Number(row.retrieval_count),
      lastRetrievedAt: row.last_retrieved_at,
      createdAt: row.created_at,
      importance: Number(row.importance)
    }));
  }

  async promotionHistory(scope: { tenantId?: string } = {}): Promise<Array<Record<string, unknown>>> {
    const values: unknown[] = [];
    const where = ["metadata ? 'promotion'", "deleted_at IS NULL"];
    if (scope.tenantId) {
      values.push(tenant(scope.tenantId));
      where.push(`tenant_id = $${values.length}`);
    }
    const result = await this.pool.query(
      `
        SELECT id, tenant_id, project_id, scope_level, summary, source, importance, created_at,
               metadata->'promotion' AS promotion,
               (metadata->>'confidence_rationale') AS confidence_rationale,
               (metadata->>'human_assertion')::boolean AS human_assertion
        FROM memory_items
        WHERE ${where.join(" AND ")}
        ORDER BY created_at DESC
        LIMIT 100
      `,
      values
    );
    return result.rows;
  }

  async expiryReview(scope: { tenantId?: string; withinDays?: number } = {}): Promise<Record<string, unknown>> {
    const days = scope.withinDays ?? 30;
    const values: unknown[] = [days];
    const tenantClause = scope.tenantId ? `AND tenant_id = $2` : "";
    if (scope.tenantId) values.push(tenant(scope.tenantId));

    const expiring = await this.pool.query(
      `
        SELECT id, project_id, scope_level, memory_type, summary, importance, expires_at
        FROM memory_items
        WHERE status = 'active' AND deleted_at IS NULL
          AND expires_at IS NOT NULL
          AND expires_at <= now() + ($1 || ' days')::interval
          ${tenantClause}
        ORDER BY expires_at ASC
        LIMIT 100
      `,
      values
    );

    const pressure = await this.pool.query(
      `
        SELECT
          count(*) FILTER (WHERE status = 'active' AND deleted_at IS NULL)::int AS active,
          count(*) FILTER (WHERE status = 'superseded')::int AS superseded,
          count(*) FILTER (WHERE deleted_at IS NOT NULL)::int AS soft_deleted,
          count(*) FILTER (WHERE status = 'active' AND deleted_at IS NULL AND expires_at IS NULL)::int AS never_expires,
          count(*) FILTER (WHERE status = 'active' AND deleted_at IS NULL AND agent_id LIKE '%stop-hook-fallback')::int AS reflex_captures,
          count(*) FILTER (WHERE status = 'active' AND deleted_at IS NULL AND agent_id = 'mcp')::int AS judgment_writes,
          count(*) FILTER (WHERE status = 'active' AND deleted_at IS NULL AND last_retrieved_at IS NULL)::int AS never_retrieved
        FROM memory_items
        WHERE true ${scope.tenantId ? "AND tenant_id = $1" : ""}
      `,
      scope.tenantId ? [tenant(scope.tenantId)] : []
    );

    return {
      withinDays: days,
      expiringSoon: expiring.rows,
      expiringSoonCount: expiring.rowCount,
      pressure: pressure.rows[0] ?? {}
    };
  }

  async renameProject(input: {
    tenantId?: string;
    from: string;
    to: string;
    apply?: boolean;
  }): Promise<Record<string, unknown>> {
    const from = input.from.trim();
    const to = input.to.trim().toLowerCase();
    if (!from || !to) throw new Error("both from and to are required");
    if (from.startsWith("personal/") || to.startsWith("personal/")) {
      throw new PersonalProjectRenameError("Personal memory projects cannot be renamed");
    }
    if (from === to) return { from, to, updated: 0, noop: true };

    const values = [tenant(input.tenantId), from, to];
    const counts = await this.pool.query(
      `SELECT
         (SELECT count(*)::int FROM memory_items    WHERE tenant_id = $1 AND project_id = $2) AS memories,
         (SELECT count(*)::int FROM episodic_events WHERE tenant_id = $1 AND project_id = $2) AS events,
         (SELECT count(*)::int FROM memory_items    WHERE tenant_id = $1 AND project_id = $3) AS target_existing`,
      values
    );
    const summary = counts.rows[0] ?? {};
    if (!input.apply) return { from, to, dryRun: true, ...summary };

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const items = await client.query(
        `UPDATE memory_items SET project_id = $3 WHERE tenant_id = $1 AND project_id = $2`,
        values
      );
      const events = await client.query(
        `UPDATE episodic_events SET project_id = $3 WHERE tenant_id = $1 AND project_id = $2`,
        values
      );
      await client.query(
        `UPDATE project_clients SET project_id = $3 WHERE tenant_id = $1 AND project_id = $2
            AND NOT EXISTS (SELECT 1 FROM project_clients t WHERE t.tenant_id = $1 AND t.project_id = $3)`,
        values
      );
      await client.query(`DELETE FROM project_clients WHERE tenant_id = $1 AND project_id = $2`, [values[0], from]);
      await client.query(
        `UPDATE product_projects SET project_id = $3 WHERE tenant_id = $1 AND project_id = $2
            AND NOT EXISTS (SELECT 1 FROM product_projects t WHERE t.tenant_id = $1 AND t.project_id = $3)`,
        values
      );
      await client.query(`DELETE FROM product_projects WHERE tenant_id = $1 AND project_id = $2`, [values[0], from]);
      await client.query("COMMIT");
      return {
        from,
        to,
        dryRun: false,
        updated: (items.rowCount ?? 0) + (events.rowCount ?? 0),
        memories: items.rowCount ?? 0,
        events: events.rowCount ?? 0
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  static normaliseClientId(raw: string): string {
    return raw.trim().toLowerCase();
  }

  async listClients(input: { tenantId?: string; includeArchived?: boolean; stage?: string | null }): Promise<Record<string, unknown>[]> {
    const result = await this.pool.query(
      `SELECT c.client_id, c.name, c.kind, c.stage, c.domains, c.status, c.notes, c.created_at, c.created_by, c.archived_at,
              (SELECT count(*)::int FROM memory_items m
                WHERE m.tenant_id = c.tenant_id AND m.client_id = c.client_id
                  AND m.status = 'active' AND m.deleted_at IS NULL) AS active_memories,
              (SELECT count(*)::int FROM episodic_events e
                WHERE e.tenant_id = c.tenant_id AND e.client_id = c.client_id) AS events,
              (SELECT count(*)::int FROM memory_items m
                WHERE m.tenant_id = c.tenant_id AND m.client_id = c.client_id
                  AND m.deleted_at IS NOT NULL) AS soft_deleted,
              (SELECT count(*)::int FROM (
                 SELECT m.project_id FROM memory_items m
                   WHERE m.tenant_id = c.tenant_id AND m.client_id = c.client_id
                     AND m.deleted_at IS NULL
                 UNION
                 SELECT e.project_id FROM episodic_events e
                   WHERE e.tenant_id = c.tenant_id AND e.client_id = c.client_id
               ) touched) AS projects
         FROM clients c
        WHERE c.tenant_id = $1
          AND ($2::text IS NULL OR c.stage = $2)
          ${input.includeArchived ? "" : "AND c.status = 'active'"}
        ORDER BY c.client_id`,
      [tenant(input.tenantId), input.stage || null]
    );
    return result.rows;
  }

  async createClient(input: {
    tenantId?: string;
    clientId: string;
    name?: string;
    notes?: string;
    createdBy?: string;
  }): Promise<Record<string, unknown>> {
    const clientId = MemoryRepository.normaliseClientId(input.clientId);
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(clientId)) {
      throw new Error(
        `clientId "${input.clientId}" is invalid: use lowercase letters, digits and hyphens, starting with a letter or digit (max 63 chars)`
      );
    }
    if (holdsSecret([input.name, input.notes])) throw new CatalogEditRefusal(400, "looks_like_secret");
    return catalogMutation(this.pool, "client", tenant(input.tenantId), clientId, { userId: input.createdBy ?? "unknown", canRemove: true }, undefined, async (db) => {
      if (RESERVED_CLIENT_IDS.includes(clientId)) {
        const held = await db.query("SELECT 1 FROM clients WHERE tenant_id = $1 AND client_id = $2", [tenant(input.tenantId), clientId]);
        if (!held.rowCount) assertClientIdFree(clientId);
      }
      const result = await db.query(
        `INSERT INTO clients (tenant_id, client_id, name, notes, created_by)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, client_id) DO NOTHING
         RETURNING client_id, name, status, notes, created_at, created_by`,
        [tenant(input.tenantId), clientId, input.name?.trim() || clientId, input.notes ?? null, input.createdBy ?? null]
      );
      if (result.rowCount === 0) {
        const existing = await db.query(
          `SELECT client_id, name, status, notes, created_at, created_by FROM clients
            WHERE tenant_id = $1 AND client_id = $2`,
          [tenant(input.tenantId), clientId]
        );
        return { created: false, alreadyExisted: true, client: existing.rows[0] ?? null };
      }
      return { created: true, alreadyExisted: false, client: result.rows[0] };
    }, (result) => result.created === true);
  }

  async renameClient(input: {
    tenantId?: string;
    from: string;
    to: string;
    merge?: boolean;
    apply?: boolean;
    actorUserId?: string;
  }): Promise<Record<string, unknown>> {
    const from = MemoryRepository.normaliseClientId(input.from);
    const to = MemoryRepository.normaliseClientId(input.to);
    if (!from || !to) throw new Error("both from and to are required");
    if (from === to) return { from, to, noop: true, updated: 0 };
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(to)) {
      throw new Error(`"${input.to}" is not a valid client id: lowercase letters, digits and hyphens, starting with a letter or digit`);
    }

    const tenantId = tenant(input.tenantId);
    const existing = await this.pool.query(
      `SELECT client_id, name, status FROM clients WHERE tenant_id = $1 AND client_id = ANY($2::text[])`,
      [tenantId, [from, to]]
    );
    const source = existing.rows.find((r) => r.client_id === from);
    const target = existing.rows.find((r) => r.client_id === to);
    if (!source) throw new Error(`client "${from}" does not exist in this tenant`);
    if (target && !input.merge) {
      throw new ClientInUseError(
        `client "${to}" already exists. Renaming into it would merge "${from}" and "${to}"; pass merge to do that deliberately.`
      );
    }
    if (!target) assertClientIdFree(to);

    const counts = await this.pool.query(
      `SELECT
         (SELECT count(*)::int FROM memory_items    WHERE tenant_id = $1 AND client_id = $2) AS memories,
         (SELECT count(*)::int FROM episodic_events WHERE tenant_id = $1 AND client_id = $2) AS events`,
      [tenantId, from]
    );
    const summary = counts.rows[0] ?? {};
    if (!input.apply) {
      return { from, to, dryRun: true, merge: Boolean(target), ...summary };
    }

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      let removed: Record<string, unknown> | null = null;
      if (target) {
        const gone = await client.query(`DELETE FROM clients WHERE tenant_id = $1 AND client_id = $2 RETURNING *`, [tenantId, from]);
        const { tenant_id: _tenant, ...rest } = gone.rows[0] ?? {};
        removed = gone.rows[0] ? rest : null;
      } else {
        await client.query(
          `UPDATE clients SET client_id = $3 WHERE tenant_id = $1 AND client_id = $2`,
          [tenantId, from, to]
        );
      }
      const items = await client.query(
        `UPDATE memory_items SET client_id = $3 WHERE tenant_id = $1 AND client_id = $2`,
        [tenantId, from, to]
      );
      const events = await client.query(
        `UPDATE episodic_events SET client_id = $3 WHERE tenant_id = $1 AND client_id = $2`,
        [tenantId, from, to]
      );
      await client.query(`UPDATE project_clients SET client_id = $3 WHERE tenant_id = $1 AND client_id = $2`, [tenantId, from, to]);
      await client.query(`UPDATE products SET client_id = $3, updated_at = now() WHERE tenant_id = $1 AND client_id = $2`, [tenantId, from, to]);
      await client.query("COMMIT");
      return {
        from,
        to,
        dryRun: false,
        merged: Boolean(target),
        updated: (items.rowCount ?? 0) + (events.rowCount ?? 0),
        memories: items.rowCount ?? 0,
        events: events.rowCount ?? 0,
        source: removed
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async updateClient(input: {
    tenantId?: string;
    clientId: string;
    actor?: CatalogActor;
    status?: "active" | "archived";
    name?: string;
    notes?: string;
    kind?: ClientKind;
    stage?: ClientStage | null;
    domains?: string[];
    commonRepo?: string | null;
  }): Promise<Record<string, unknown>> {
    const clientId = MemoryRepository.normaliseClientId(input.clientId);
    const sets: string[] = [];
    const values: unknown[] = [tenant(input.tenantId), clientId];
    if (!input.actor?.canRemove && Object.prototype.hasOwnProperty.call(input, "commonRepo")) {
      throw new CatalogEditRefusal(403, "owner_only_field");
    }
    if (holdsSecret([input.name, input.notes])) throw new CatalogEditRefusal(400, "looks_like_secret");
    if (input.status !== undefined) { values.push(input.status); sets.push(`status = $${values.length}`); }
    if (input.domains !== undefined) {
      values.push(input.domains);
      sets.push(`domains = $${values.length}::text[]`);
    }
    if (input.kind !== undefined) {
      if (!CLIENT_KINDS.includes(input.kind)) throw new Error(`kind must be one of ${CLIENT_KINDS.join(", ")}`);
      values.push(input.kind);
      sets.push(`kind = $${values.length}`);
    }
    if (input.stage !== undefined) {
      if (input.stage !== null && !CLIENT_STAGES.includes(input.stage)) throw new Error(`stage must be one of ${CLIENT_STAGES.join(", ")}`);
      values.push(input.stage);
      sets.push(`stage = $${values.length}`);
    }
    if (input.name !== undefined) {
      values.push(input.name.trim());
      sets.push(`name = $${values.length}`);
    }
    if (input.notes !== undefined) {
      values.push(input.notes.trim() || null);
      sets.push(`notes = $${values.length}`);
    }
    if (input.commonRepo !== undefined) {
      values.push(input.commonRepo);
      sets.push(`common_repo = $${values.length}`);
    }
    if (sets.length === 0) throw new Error("nothing to update: supply name, notes, kind, stage, domains or commonRepo");

    return catalogMutation(this.pool, "client", tenant(input.tenantId), clientId, input.actor ?? { userId: "unknown", canRemove: false }, input.status, async (db, before) => {
      if (!input.actor?.canRemove && input.kind !== undefined && before && before.kind !== input.kind
        && (before.kind === "internal" || input.kind === "internal")) {
        throw new CatalogEditRefusal(403, "kind_needs_owner");
      }
      const result = await db.query(
        `UPDATE clients SET ${sets.join(", ")}
          WHERE tenant_id = $1 AND client_id = $2
          RETURNING client_id, name, kind, stage, domains, status, notes, common_repo AS "commonRepo"`,
        values
      );
      if (result.rowCount === 0) throw new Error(`client "${clientId}" does not exist in this tenant`);
      return result.rows[0];
    });
  }

  async archiveClient(input: { tenantId?: string; clientId: string; archived?: boolean; actor?: CatalogActor }): Promise<Record<string, unknown>> {
    const clientId = MemoryRepository.normaliseClientId(input.clientId);
    const archived = input.archived !== false;
    return catalogMutation(this.pool, "client", tenant(input.tenantId), clientId, input.actor ?? { userId: "unknown", canRemove: false }, archived ? "archived" : "active", async (db) => {
      const result = await db.query(
        `UPDATE clients
            SET status = $3, archived_at = CASE WHEN $3 = 'archived' THEN now() ELSE NULL END
          WHERE tenant_id = $1 AND client_id = $2
          RETURNING client_id, name, status, archived_at`,
        [tenant(input.tenantId), clientId, archived ? "archived" : "active"]
      );
      if (result.rowCount === 0) throw new Error(`client "${clientId}" does not exist in this tenant`);
      return result.rows[0];
    });
  }

  async assertClientRegistered(
    tenantId: string | undefined,
    clientId: string | undefined,
    always = false
  ): Promise<void> {
    if (!clientId) return;
    if (!always && !this.enforceClientRegistry) return;
    if (await this.clientExists(tenantId, clientId)) return;
    const known = await this.listClients({ tenantId });
    throw new ClientNotRegisteredError(
      `client "${clientId}" is not registered in this tenant. ` +
        `Known clients: ${known.map((c) => c.client_id).join(", ") || "(none yet)"}. ` +
        `An admin creates one with POST /v1/admin/clients.`
    );
  }

  async deleteClient(input: { tenantId?: string; clientId: string; actorUserId?: string }): Promise<Record<string, unknown>> {
    const clientId = MemoryRepository.normaliseClientId(input.clientId);
    const referenced = await this.pool.query(
      `SELECT
         (SELECT count(*)::int FROM memory_items
           WHERE tenant_id = $1 AND client_id = $2 AND deleted_at IS NULL) AS memories,
         (SELECT count(*)::int FROM memory_items
           WHERE tenant_id = $1 AND client_id = $2 AND deleted_at IS NOT NULL) AS soft_deleted,
         (SELECT count(*)::int FROM episodic_events
           WHERE tenant_id = $1 AND client_id = $2) AS events,
         (SELECT count(*)::int FROM project_clients
           WHERE tenant_id = $1 AND client_id = $2) AS filed_projects,
         (SELECT count(*)::int FROM products
           WHERE tenant_id = $1 AND client_id = $2) AS products`,
      [tenant(input.tenantId), clientId]
    );
    const counts = referenced.rows[0] ?? {};
    const memories = Number(counts.memories ?? 0);
    const softDeleted = Number(counts.soft_deleted ?? 0);
    const events = Number(counts.events ?? 0);
    const filedProjects = Number(counts.filed_projects ?? 0);
    const products = Number(counts.products ?? 0);
    const rows = memories + softDeleted + events + filedProjects + products;
    if (rows > 0) {
      const parts = [
        memories > 0 ? `${memories} memories` : "",
        events > 0 ? `${events} events` : "",
        softDeleted > 0 ? `${softDeleted} soft-deleted` : "",
        filedProjects > 0 ? `${filedProjects} filed projects` : "",
        products > 0 ? `${products} products` : ""
      ].filter(Boolean);
      throw new ClientInUseError(
        `client "${clientId}" is still referenced by ${rows} row(s): ${parts.join(", ")}. ` +
          "Archive it instead, or move them to another client first (soft-deleted rows clear once purged)."
      );
    }
    await inTransaction(this.pool, async (db) => {
      const deleted = await db.query(
        `DELETE FROM clients WHERE tenant_id = $1 AND client_id = $2 RETURNING client_id`,
        [tenant(input.tenantId), clientId]
      );
      if (deleted.rowCount === 0) throw new Error(`client "${clientId}" does not exist in this tenant`);
    });
    return { clientId, deleted: true };
  }

  async clientExists(tenantId: string | undefined, clientId: string): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1 FROM clients WHERE tenant_id = $1 AND client_id = $2 AND status = 'active' LIMIT 1`,
      [tenant(tenantId), MemoryRepository.normaliseClientId(clientId)]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async backfillClients(input: { tenantId?: string; apply?: boolean }): Promise<Record<string, unknown>> {
    const found = await this.pool.query(
      `SELECT DISTINCT client_id FROM (
         SELECT client_id, tenant_id FROM memory_items
         UNION ALL
         SELECT client_id, tenant_id FROM episodic_events
       ) referenced
        WHERE tenant_id = $1 AND client_id IS NOT NULL
        ORDER BY client_id`,
      [tenant(input.tenantId)]
    );
    const ids = found.rows.map((row) => String(row.client_id));
    const reserved = ids.filter((id) => RESERVED_CLIENT_IDS.includes(id));
    if (!input.apply) return { dryRun: true, found: ids.length, clientIds: ids, reserved };

    let created = 0;
    for (const id of ids) {
      if (RESERVED_CLIENT_IDS.includes(id)) continue;
      const result = await this.createClient({ tenantId: input.tenantId, clientId: id, createdBy: "backfill" });
      if (result.created) created += 1;
    }
    return { dryRun: false, found: ids.length, created, clientIds: ids, reserved };
  }

  async assignClient(input: {
    tenantId?: string;
    clientId: string;
    projectIds: string[];
    apply?: boolean;
    reassign?: boolean;
    unassign?: boolean;
    setBy?: string;
  }): Promise<Record<string, unknown>> {
    const clientId = input.unassign ? "" : MemoryRepository.normaliseClientId(input.clientId);
    if (!clientId && !input.unassign) throw new Error("clientId is required");
    if (clientId) await this.assertClientRegistered(input.tenantId, clientId, true);
    if (!input.projectIds?.length) throw new Error("at least one projectId is required");

    const values: unknown[] = [tenant(input.tenantId), input.projectIds, clientId];
    if (input.unassign) {
      const preview = await this.pool.query(
        `SELECT project_id, count(*)::int AS rows, client_id
           FROM memory_items
          WHERE tenant_id = $1 AND project_id = ANY($2::text[]) AND deleted_at IS NULL
            AND client_id IS NOT NULL
          GROUP BY project_id, client_id ORDER BY project_id`,
        [tenant(input.tenantId), input.projectIds]
      );
      const eventPreview = await this.pool.query(
        `SELECT project_id, count(*)::int AS rows, client_id
           FROM episodic_events
          WHERE tenant_id = $1 AND project_id = ANY($2::text[])
            AND client_id IS NOT NULL
          GROUP BY project_id, client_id ORDER BY project_id`,
        [tenant(input.tenantId), input.projectIds]
      );
      const matchedMemories = preview.rows.reduce((sum, row) => sum + Number(row.rows ?? 0), 0);
      const matchedEvents = eventPreview.rows.reduce((sum, row) => sum + Number(row.rows ?? 0), 0);
      const matched = matchedMemories + matchedEvents;
      if (!input.apply) {
        return {
          unassign: true,
          dryRun: true,
          matched,
          memories: matchedMemories,
          events: matchedEvents,
          byProject: preview.rows,
          byProjectEvents: eventPreview.rows
        };
      }
      const unfiler = await this.pool.connect();
      try {
        await unfiler.query("BEGIN");
        const cleared = await unfiler.query(
          `UPDATE memory_items SET client_id = NULL
            WHERE tenant_id = $1 AND project_id = ANY($2::text[]) AND deleted_at IS NULL
              AND client_id IS NOT NULL`,
          [tenant(input.tenantId), input.projectIds]
        );
        const clearedEvents = await unfiler.query(
          `UPDATE episodic_events SET client_id = NULL
            WHERE tenant_id = $1 AND project_id = ANY($2::text[])
              AND client_id IS NOT NULL`,
          [tenant(input.tenantId), input.projectIds]
        );
        const unfiled = await unfiler.query(
          `DELETE FROM project_clients WHERE tenant_id = $1 AND project_id = ANY($2::text[])`,
          [tenant(input.tenantId), input.projectIds]
        );
        await unfiler.query("COMMIT");
        return {
          unassign: true,
          dryRun: false,
          matched,
          updated: (cleared.rowCount ?? 0) + (clearedEvents.rowCount ?? 0),
          memories: cleared.rowCount ?? 0,
          events: clearedEvents.rowCount ?? 0,
          projectsUnfiled: unfiled.rowCount ?? 0,
          byProject: preview.rows,
          byProjectEvents: eventPreview.rows
        };
      } catch (error) {
        await unfiler.query("ROLLBACK");
        throw error;
      } finally {
        unfiler.release();
      }
    }

    const where = input.reassign
      ? `
      tenant_id = $1
      AND project_id = ANY($2::text[])
      AND deleted_at IS NULL
    `
      : `
      tenant_id = $1
      AND project_id = ANY($2::text[])
      AND deleted_at IS NULL
      AND (client_id IS NULL OR client_id = $3)
    `;
    const eventWhere = input.reassign
      ? `
      tenant_id = $1
      AND project_id = ANY($2::text[])
    `
      : `
      tenant_id = $1
      AND project_id = ANY($2::text[])
      AND (client_id IS NULL OR client_id = $3)
    `;

    const preview = await this.pool.query(
      `SELECT project_id,
              count(*)::int AS rows,
              count(*) FILTER (WHERE client_id IS NULL)::int AS unassigned,
              count(*) FILTER (WHERE client_id = $3)::int AS already_assigned
       FROM memory_items WHERE ${where} GROUP BY project_id ORDER BY project_id`,
      values
    );

    const conflicts = await this.pool.query(
      `SELECT project_id, client_id, count(*)::int AS rows
       FROM memory_items
       WHERE tenant_id = $1 AND project_id = ANY($2::text[]) AND deleted_at IS NULL
         AND client_id IS NOT NULL AND client_id <> $3
       GROUP BY project_id, client_id ORDER BY project_id`,
      values
    );

    const eventPreview = await this.pool.query(
      `SELECT project_id,
              count(*)::int AS rows,
              count(*) FILTER (WHERE client_id IS NULL)::int AS unassigned,
              count(*) FILTER (WHERE client_id = $3)::int AS already_assigned
       FROM episodic_events WHERE ${eventWhere} GROUP BY project_id ORDER BY project_id`,
      values
    );
    const eventConflicts = await this.pool.query(
      `SELECT project_id, client_id, count(*)::int AS rows
       FROM episodic_events
       WHERE tenant_id = $1 AND project_id = ANY($2::text[])
         AND client_id IS NOT NULL AND client_id <> $3
       GROUP BY project_id, client_id ORDER BY project_id`,
      values
    );

    const sum = (rows: Record<string, unknown>[], field: string) =>
      rows.reduce((total, row) => total + Number(row[field] ?? 0), 0);
    const memoryConflicts = sum(conflicts.rows, "rows");
    const eventConflictRows = sum(eventConflicts.rows, "rows");
    const conflictRows = memoryConflicts + eventConflictRows;
    const matchedMemories =
      sum(preview.rows, "unassigned") + (input.reassign ? memoryConflicts : 0);
    const matchedEvents =
      sum(eventPreview.rows, "unassigned") + (input.reassign ? eventConflictRows : 0);
    const matched = matchedMemories + matchedEvents;

    if (!input.apply) {
      return {
        clientId,
        dryRun: true,
        reassign: Boolean(input.reassign),
        matched,
        memories: matchedMemories,
        events: matchedEvents,
        wouldReassign: input.reassign ? conflictRows : 0,
        byProject: preview.rows,
        byProjectEvents: eventPreview.rows,
        conflicts: [...conflicts.rows, ...eventConflicts.rows]
      };
    }

    const filer = await this.pool.connect();
    try {
      await filer.query("BEGIN");
      const updated = await filer.query(
        input.reassign
          ? `UPDATE memory_items SET client_id = $3 WHERE ${where} AND (client_id IS DISTINCT FROM $3)`
          : `UPDATE memory_items SET client_id = $3 WHERE ${where} AND client_id IS NULL`,
        values
      );
      const updatedEvents = await filer.query(
        input.reassign
          ? `UPDATE episodic_events SET client_id = $3 WHERE ${eventWhere} AND (client_id IS DISTINCT FROM $3)`
          : `UPDATE episodic_events SET client_id = $3 WHERE ${eventWhere} AND client_id IS NULL`,
        values
      );
      const filedProjects = await filer.query(
        `INSERT INTO project_clients (tenant_id, project_id, client_id, set_by)
         SELECT $1, p, $3, $4 FROM unnest($2::text[]) AS p
         ON CONFLICT (tenant_id, project_id)
         DO UPDATE SET client_id = EXCLUDED.client_id, set_by = EXCLUDED.set_by, set_at = now()`,
        [tenant(input.tenantId), [...new Set(input.projectIds)], clientId, input.setBy?.trim() || "admin"]
      );
      await filer.query("COMMIT");
      return {
        clientId,
        dryRun: false,
        reassign: Boolean(input.reassign),
        matched,
        updated: (updated.rowCount ?? 0) + (updatedEvents.rowCount ?? 0),
        memories: updated.rowCount ?? 0,
        events: updatedEvents.rowCount ?? 0,
        projectsFiled: filedProjects.rowCount ?? 0,
        reassigned: input.reassign ? conflictRows : 0,
        byProject: preview.rows,
        byProjectEvents: eventPreview.rows,
        conflicts: [...conflicts.rows, ...eventConflicts.rows]
      };
    } catch (error) {
      await filer.query("ROLLBACK");
      throw error;
    } finally {
      filer.release();
    }
  }

  async backfillExpiry(input: {
    tenantId?: string;
    agentIdLike?: string;
    olderThanDays?: number;
    neverRetrievedOnly?: boolean;
    ttlDays?: number;
    apply?: boolean;
    clear?: boolean;
  }): Promise<Record<string, unknown>> {
    const agentIdLike = input.agentIdLike ?? "%stop-hook-fallback";
    const olderThanDays = input.olderThanDays ?? 30;
    const neverRetrievedOnly = input.neverRetrievedOnly !== false;
    const ttlDays = input.ttlDays ?? 30;

    const values: unknown[] = [tenant(input.tenantId), agentIdLike, olderThanDays];
    const where = `
      tenant_id = $1
      AND status = 'active'
      AND deleted_at IS NULL
      AND expires_at IS ${input.clear ? "NOT NULL" : "NULL"}
      AND agent_id LIKE $2
      AND created_at < now() - ($3 || ' days')::interval
      ${neverRetrievedOnly ? "AND last_retrieved_at IS NULL" : ""}
    `;

    const preview = await this.pool.query(
      `SELECT count(*)::int AS matched,
              min(created_at) AS oldest,
              max(created_at) AS newest,
              round(avg(importance)::numeric, 3)::float8 AS mean_importance
       FROM memory_items WHERE ${where}`,
      values
    );
    const summary = preview.rows[0] ?? {};

    if (!input.apply) {
      return {
        dryRun: true,
        mode: input.clear ? "clear" : "set",
        criteria: { agentIdLike, olderThanDays, neverRetrievedOnly, ...(input.clear ? {} : { ttlDays }) },
        ...summary
      };
    }

    const updated = input.clear
      ? await this.pool.query(`UPDATE memory_items SET expires_at = NULL WHERE ${where}`, values)
      : await this.pool.query(
          `UPDATE memory_items
           SET expires_at = now() + ($4 || ' days')::interval
           WHERE ${where}`,
          [...values, ttlDays]
        );
    return {
      dryRun: false,
      mode: input.clear ? "clear" : "set",
      criteria: { agentIdLike, olderThanDays, neverRetrievedOnly, ...(input.clear ? {} : { ttlDays }) },
      ...summary,
      updated: updated.rowCount ?? 0
    };
  }

  async clientVersions(input: { tenantId?: string; sinceDays?: number }): Promise<Array<Record<string, unknown>>> {
    const sinceDays = input.sinceDays ?? 14;
    const values: unknown[] = [sinceDays];
    let scope = "";
    if (input.tenantId) {
      values.push(tenant(input.tenantId));
      scope = `AND tenant_id = $${values.length}`;
    }

    const result = await this.pool.query(
      `SELECT tenant_id,
              coalesce(user_id, '(none)')                             AS user_id,
              (array_remove(array_agg(client_version ORDER BY created_at DESC), NULL))[1] AS latest_version,
              count(*)::int                                           AS requests,
              count(*) FILTER (WHERE client_version IS NOT NULL)::int AS reporting_requests,
              count(DISTINCT project_id)::int                         AS projects,
              max(created_at)                                         AS last_seen,
              max(created_at) FILTER (WHERE client_version IS NOT NULL) AS last_reported_at,
              bool_or(project_id IS NOT NULL AND project_id <> '_admin') AS from_plugin,
              count(*) FILTER (WHERE project_id IS NOT NULL AND project_id <> '_admin')::int AS memory_reads,
              array_remove(array_agg(DISTINCT agent_id), NULL)        AS agents
         FROM memory_access_log
        WHERE created_at > now() - ($1 || ' days')::interval ${scope}
        GROUP BY tenant_id, user_id
        ORDER BY last_seen DESC`,
      values
    );
    return result.rows;
  }

  async scopeBreakdown(scope: { tenantId?: string; projectId?: string } = {}): Promise<Array<Record<string, unknown>>> {
    const values: unknown[] = [];
    const where = ["status = 'active'", "deleted_at IS NULL"];
    const add = (value: unknown): string => {
      values.push(value);
      return `$${values.length}`;
    };
    if (scope.tenantId) where.push(`tenant_id = ${add(tenant(scope.tenantId))}`);
    if (scope.projectId) where.push(`project_id = ${add(scope.projectId)}`);

    const result = await this.pool.query(
      `
        SELECT scope_level, memory_type, agent_id,
               count(*)::int AS active_memories,
               round(avg(importance)::numeric, 3)::float8 AS mean_importance
        FROM memory_items
        WHERE ${where.join(" AND ")}
        GROUP BY scope_level, memory_type, agent_id
        ORDER BY count(*) DESC
      `,
      values
    );
    return result.rows;
  }

  async createMemory(
    input: MemoryItemInput,
    inTransaction?: (db: Pick<PoolClient, "query">, created: Record<string, unknown>) => Promise<void>,
    transaction?: Pick<PoolClient, "query">,
    deriveTags = false
  ): Promise<Record<string, unknown>> {
    if (input.scopeLevel === "personal") {
      const owner = this.rowOwner(input.userId, "personal");
      input = { ...input, projectId: `personal/${owner}`, clientId: undefined };
    }
    await this.assertClientRegistered(input.tenantId, input.clientId);
    const embedded = await resolveEmbedding(`${input.summary ?? ""}\n${input.content}`, input.embedding, this.config);
    const scopeLevel = normalizeScopeLevel(input.scopeLevel);
    const importance = applyScopeImportanceFloor(input.importance, scopeLevel, this.config);
    let expiresAt = input.expiresAt ?? null;
    if (expiresAt === null) {
      const expiryDays = ruleExpiryDays({ ...input, scopeLevel });
      if (expiryDays) expiresAt = new Date(Date.now() + expiryDays * 86_400_000).toISOString();
    }
    const derivedTagsColumn = deriveTags ? `,
          (SELECT jsonb_agg(to_jsonb(tag) ORDER BY tag.namespace) FROM (
             SELECT 'client' AS namespace, c.client_id AS slug FROM clients c
              WHERE c.tenant_id = memory_items.tenant_id AND c.client_id = memory_items.client_id AND c.status = 'active'
             UNION ALL
             SELECT 'product' AS namespace, pp.product_id AS slug FROM product_projects pp
               JOIN products p ON p.tenant_id = pp.tenant_id AND p.product_id = pp.product_id
              WHERE pp.tenant_id = memory_items.tenant_id AND pp.project_id = memory_items.project_id AND p.status = 'active'
           ) AS tag) AS derived_tags` : "";
    const insert = `
        INSERT INTO memory_items (
          tenant_id, user_id, project_id, client_id, scope_level, agent_id, memory_type, content, summary, source,
          importance, confidence, expires_at, effective_date, metadata, embedding, embedding_model, anchors
        )
        VALUES ($1,$2,$3,${FILED_CLIENT},$5,$6,$7,$8,$9,$10,$11,$12,$13,coalesce($14::timestamptz, now()),$15::jsonb,$16::vector,$17,$18::text[])
        RETURNING *${derivedTagsColumn}
      `;
    const values = [
      tenant(input.tenantId),
      this.rowOwner(input.userId, scopeLevel),
      input.projectId,
      input.clientId ?? null,
      scopeLevel,
      input.agentId ?? null,
      input.memoryType,
      input.content,
      input.summary ?? null,
      input.source ?? null,
      importance,
      input.confidence ?? 0.5,
      expiresAt,
      input.effectiveDate ?? null,
      JSON.stringify(input.metadata ?? {}),
      embedded.vector,
      input.embeddingModel ?? embedded.model ?? null,
      memoryAnchors(`${input.summary ?? ""}\n${input.content}`, input.anchors)
    ];
    if (transaction) {
      const created = (await transaction.query(insert, values)).rows[0];
      if (inTransaction) await inTransaction(transaction, created);
      return created;
    }
    if (!inTransaction) return (await this.pool.query(insert, values)).rows[0];

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const created = (await client.query(insert, values)).rows[0];
      await inTransaction(client, created);
      await client.query("COMMIT");
      return created;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async writeMemory(
    input: MemoryItemInput,
    options: { supersedes?: string[]; actorUserId?: string; canCompanyRead: boolean; tags?: ParsedTag[] },
    transaction?: Pick<PoolClient, "query">
  ): Promise<Record<string, unknown>> {
    const ids = [...new Set((options.supersedes ?? []).map((id) => id.toLowerCase()))];
    const tags = new Map((options.tags ?? []).map((tag) => [tagString(tag), tag]));
    const scopeLevel = normalizeScopeLevel(input.scopeLevel);
    const deriveTags = (scopeLevel === "project" || scopeLevel === "session") && tags.size < MAX_TAGS;
    let outcome: { superseded: string[]; supersede_skipped: SupersedeSkip[] } = { superseded: [], supersede_skipped: [] };
    let tagged: string[] = [];
    const { derived_tags, ...created } = await this.createMemory(
      input,
      ids.length || tags.size || deriveTags
        ? async (db, row: Record<string, unknown> & { derived_tags?: ParsedTag[] | null }) => {
            if (ids.length) outcome = await this.supersedeMemories(db, row, ids, options);
            for (const tag of row.derived_tags ?? []) tags.set(tagString(tag), tag);
            if (tags.size) {
              const memoryId = String(row.id);
              const selected = [...tags.values()].slice(0, MAX_TAGS);
              await attachTags(db, String(row.tenant_id), memoryId, selected, options.actorUserId ?? null);
              tagged = (await tagsForMemories(db, [memoryId])).get(memoryId) ?? [];
            }
          }
        : undefined,
      transaction,
      deriveTags
    );
    return { ...created, tags: tagged, similar: transaction ? [] : await this.similarMemories(created), ...(ids.length ? outcome : {}) };
  }

  private async supersedeMemories(
    db: Pick<PoolClient, "query">,
    row: Record<string, unknown>,
    ids: string[],
    writer: { actorUserId?: string; canCompanyRead: boolean }
  ): Promise<{ superseded: string[]; supersede_skipped: SupersedeSkip[] }> {
    const found = await db.query(
      `
        SELECT id, status, scope_level, client_id FROM memory_items
         WHERE id = ANY($1::uuid[]) AND tenant_id = $2 AND project_id = $3
           AND status <> 'deleted' AND deleted_at IS NULL
           AND ${readable("memory_items", "$4", "false", "$5")}
         ORDER BY id
           FOR UPDATE
      `,
      [ids, row.tenant_id, row.project_id, writer.actorUserId ?? null, writer.canCompanyRead]
    );
    const byId = new Map(found.rows.map((memory) => [String(memory.id), memory]));
    const superseded: string[] = [];
    const supersede_skipped: SupersedeSkip[] = [];
    for (const id of ids) {
      const memory = byId.get(id);
      const reason = !memory
        ? "not_found"
        : memory.status !== "active" && memory.status !== "archived"
          ? "not_active"
          : memory.scope_level !== row.scope_level || memory.client_id !== row.client_id
            ? "forbidden"
            : null;
      if (reason) supersede_skipped.push({ id, reason });
      else superseded.push(id);
    }
    if (superseded.length) {
      await db.query(
        `
          WITH changed AS (
            UPDATE memory_items SET status = 'superseded' WHERE id = ANY($1::uuid[]) AND status IN ('active', 'archived') RETURNING id
          )
          INSERT INTO memory_relationships (tenant_id, project_id, source_memory_id, target_memory_id, relationship_type, confidence, metadata)
          SELECT $2, $3, id, $4, 'superseded_by', 1, '{"reason":"supersedes"}'::jsonb FROM changed
        `,
        [superseded, row.tenant_id, row.project_id, row.id]
      );
      await recordChanges(
        db,
        { tenantId: String(row.tenant_id), projectId: row.project_id as string | null, kind: "supersede", memoryIds: superseded, actorUserId: writer.actorUserId },
        { inTransaction: true }
      );
    }
    return { superseded, supersede_skipped };
  }

  private async similarMemories(row: Record<string, unknown>, max = SIMILAR_LIMIT): Promise<Array<Record<string, unknown>>> {
    try {
      const words = [...new Set(String(row.summary ?? "").toLowerCase().match(/[a-z0-9]{3,}/g) ?? [])].slice(0, 20);
      const result = await this.pool.query(
        `
          SELECT id, left(coalesce(summary, content), 200) AS summary, coalesce(effective_date, created_at) AS memory_date, cosine, shared
            FROM (
              SELECT *,
                     1 - (embedding <=> $6::vector) AS cosine,
                     (SELECT count(*)::int FROM unnest(anchors) AS a WHERE a = ANY($7::text[])) AS shared,
                     to_tsvector('english', coalesce(summary, '')) @@ to_tsquery('english', array_to_string($8::text[], ' | ')) AS keyword
                FROM memory_items
               WHERE tenant_id = $1 AND project_id = $2 AND memory_type = $3 AND scope_level = $4 AND id <> $5
                 AND status = 'active' AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > now())
                 AND (scope_level <> 'private' OR user_id = $9)
                 AND client_id IS NOT DISTINCT FROM $10
                 AND ($14::text IS NULL OR source IS DISTINCT FROM $14)
                 AND ${NOT_NOISE}
            ) candidates
           WHERE cosine >= $11 OR (shared >= $12 AND keyword)
           ORDER BY cosine DESC NULLS LAST, shared DESC, memory_date DESC
           LIMIT $13
        `,
        [
          row.tenant_id,
          row.project_id,
          row.memory_type,
          row.scope_level,
          row.id,
          row.embedding ?? null,
          Array.isArray(row.anchors) ? row.anchors : [],
          words,
          row.user_id,
          row.client_id ?? null,
          SIMILAR_COSINE,
          SIMILAR_ANCHORS,
          max,
          row.exclude_source ?? null
        ]
      );
      return result.rows.map((similar) => {
        const cosine = similar.cosine === null ? null : Number(similar.cosine);
        return {
          ...briefMemory(similar),
          ...(cosine !== null && cosine >= SIMILAR_COSINE ? { similarity: Math.round(cosine * 100) / 100 } : { anchors_shared: Number(similar.shared) })
        };
      });
    } catch (error) {
      console.error("[similar-memories] lookup failed, answering without it:", (error as Error).message);
      return [];
    }
  }

  async similarToFact(
    fact: { tenantId: string; projectId: string; memoryType: MemoryType; scopeLevel: ScopeLevel; clientId?: string; userId?: string; summary: string; content: string; anchors: string[]; excludeSource?: string },
    max: number
  ): Promise<Array<Record<string, unknown>>> {
    const embedded = await resolveEmbedding(`${fact.summary}\n${fact.content}`, undefined, this.config);
    return this.similarMemories(
      {
        id: "00000000-0000-0000-0000-000000000000",
        tenant_id: tenant(fact.tenantId),
        project_id: fact.projectId,
        memory_type: fact.memoryType,
        scope_level: fact.scopeLevel,
        user_id: fact.userId ?? null,
        client_id: fact.clientId ?? null,
        summary: fact.summary,
        anchors: fact.anchors,
        embedding: embedded.vector,
        exclude_source: fact.excludeSource ?? null
      },
      max
    );
  }

  async embedForWrite(text: string): Promise<{ embedding: number[]; embeddingModel?: string } | undefined> {
    const embedding = await embedText(text, this.config);
    return embedding ? { embedding, embeddingModel: embeddingModelName(this.config) } : undefined;
  }

  async createEpisodicEvent(input: EpisodicEventInput): Promise<Record<string, unknown>> {
    if (input.scopeLevel === "personal") {
      const owner = this.rowOwner(input.userId, "personal");
      input = { ...input, projectId: `personal/${owner}`, clientId: undefined };
    }
    await this.assertClientRegistered(input.tenantId, input.clientId);
    const embedded = await resolveEmbedding(`${input.action}\n${input.context ?? ""}\n${input.outcome ?? ""}`, input.embedding, this.config);
    const scopeLevel = normalizeScopeLevel(input.scopeLevel);
    const importance = applyScopeImportanceFloor(input.importance, scopeLevel, this.config);
    const result = await this.pool.query(
      `
        INSERT INTO episodic_events (
          tenant_id, user_id, project_id, client_id, scope_level, event_time, actor, action, context, outcome,
          importance, confidence, metadata, embedding, embedding_model
        )
        VALUES ($1,$2,$3,${FILED_CLIENT},$5,coalesce($6::timestamptz, now()),$7,$8,$9,$10,$11,$12,$13::jsonb,$14::vector,$15)
        RETURNING *
      `,
      [
        tenant(input.tenantId),
        this.rowOwner(input.userId, scopeLevel),
        input.projectId,
        input.clientId ?? null,
        scopeLevel,
        input.eventTime ?? null,
        input.actor,
        input.action,
        input.context ?? null,
        input.outcome ?? null,
        importance,
        input.confidence ?? 0.5,
        JSON.stringify(input.metadata ?? {}),
        embedded.vector,
        input.embeddingModel ?? embedded.model ?? null
      ]
    );
    return result.rows[0];
  }

  async getMemory(id: string, scope?: ProjectScope, options: { touch?: boolean } = {}): Promise<Record<string, unknown> | null> {
    const values: unknown[] = [id];
    const where = ["id = $1", "status <> 'deleted'", "deleted_at IS NULL"];
    if (scope) {
      values.push(tenant(scope.tenantId));
      where.push(`tenant_id = $${values.length}`);
      values.push(scope.projectId);
      const projectParam = `$${values.length}`;
      values.push(scope.actorUserId?.trim() || null, scope.privilegedPrivateAccess === true);
      const personal = personalRows("", `$${values.length - 1}`, `$${values.length}`);
      where.push(`((scope_level <> 'personal' AND ${projectParam}::text <> '' AND project_id = ${projectParam}) OR ${personal})`);
      where.push(readable("", `$${values.length - 1}`, `$${values.length}`, "true"));
      if (scope.projectId?.startsWith("clients/")) {
        values.push(scope.projectId.slice("clients/".length));
        where.push(`(scope_level = 'personal' OR (scope_level = 'client' AND client_id = $${values.length}))`);
      }
    }
    if (!scope) where.push("scope_level <> 'personal'");
    const result = await this.pool.query(`SELECT * FROM memory_items WHERE ${where.join(" AND ")}`, values);
    const found = result.rows[0] ?? null;
    const row = found?.scope_level === "client" && scope?.grants && !scope.grants.client(String(found.client_id)) ? null : found;
    if (row) {
      if (options.touch !== false) {
        this.pool
          .query("UPDATE memory_items SET last_retrieved_at = NOW(), retrieval_count = retrieval_count + 1 WHERE id = $1", [row.id])
          .catch(() => {  });
      }
      if (row.status === "superseded") {
        const replacement = await this.pool.query(
          `
            SELECT m.id, left(coalesce(m.summary, m.content), 200) AS summary, coalesce(m.effective_date, m.created_at) AS memory_date,
                   m.scope_level, m.client_id, m.project_id
              FROM memory_relationships r
              JOIN memory_items m ON m.id = r.target_memory_id
             WHERE r.source_memory_id = $1 AND r.relationship_type = 'superseded_by'
               AND m.status <> 'deleted' AND m.deleted_at IS NULL
               AND ${readable("m", "$2", "$3", "$4")}
             ORDER BY r.created_at DESC
          `,
          [row.id, ...readerValues(scope)]
        );
        const granted = replacement.rows.find((next) => grantedEnd(next, row.project_id, scope?.grants));
        if (granted) row.superseded_by = briefMemory(granted);
      }
    }
    return row;
  }

  async updateMemory(id: string, patch: Partial<MemoryItemInput> & { status?: string }, scope?: Omit<ProjectScope, "projectId"> & { projectId?: string }): Promise<Record<string, unknown> | null> {
    const allowed: Record<string, string> = {
      content: "content",
      summary: "summary",
      source: "source",
      importance: "importance",
      confidence: "confidence",
      expiresAt: "expires_at",
      effectiveDate: "effective_date",
      metadata: "metadata",
      status: "status"
    };
    const sets: string[] = [];
    const values: unknown[] = [];

    for (const [key, column] of Object.entries(allowed)) {
      const value = patch[key as keyof typeof patch];
      if (value === undefined) continue;
      values.push(column === "metadata" ? JSON.stringify(value) : value);
      const cast = column === "metadata" ? "::jsonb" : "";
      sets.push(`${column} = $${values.length}${cast}`);
    }

    if (patch.embedding) {
      values.push(vectorOrNull(patch.embedding, this.config));
      sets.push(`embedding = $${values.length}::vector`);
      values.push(patch.embeddingModel ?? "client-supplied");
      sets.push(`embedding_model = $${values.length}`);
    }

    if (patch.status === "active") {
      sets.push("last_retrieved_at = CASE WHEN status = 'archived' THEN coalesce(last_retrieved_at, now()) ELSE last_retrieved_at END");
    }

    if (!sets.length) return this.getMemory(id, scope ? {
      ...scope, projectId: scope.projectId ?? ""
    } : undefined, { touch: false });

    values.push(id);
    const where = [`id = $${values.length}`];
    if (scope) {
      values.push(tenant(scope.tenantId));
      where.push(`tenant_id = $${values.length}`);
      values.push(scope.projectId ?? null);
      const projectWhere = [`scope_level <> 'personal'`, `$${values.length}::text <> ''`, `project_id = $${values.length}`];
      if (scope.userId) {
        values.push(scope.userId);
        projectWhere.push(`user_id = $${values.length}`);
      }
      values.push(scope.actorUserId?.trim() || null);
      where.push(`((${projectWhere.join(" AND ")}) OR ${personalRows("", `$${values.length}`)})`);
    } else where.push("scope_level <> 'personal'");
    const result = await this.pool.query(
      `UPDATE memory_items SET ${sets.join(", ")}
       FROM (SELECT id AS prev_id, summary AS prev_summary, content AS prev_content, importance AS prev_importance
             FROM memory_items WHERE ${where.join(" AND ")} FOR UPDATE) prev
       WHERE memory_items.id = prev.prev_id
       RETURNING memory_items.*, prev.prev_summary, prev.prev_content, prev.prev_importance`,
      values
    );
    const row = result.rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    const { prev_summary: prevSummary, prev_content: prevContent, prev_importance: prevImportance, ...updated } = row;
    if (patch.content !== undefined || patch.summary !== undefined) {
      updated.anchors = extractAnchors(`${updated.summary ?? ""}\n${updated.content ?? ""}`);
      await this.pool.query("UPDATE memory_items SET anchors = $2::text[] WHERE id = $1", [id, updated.anchors]);
    }
    if (prevSummary !== updated.summary || prevContent !== updated.content || prevImportance !== updated.importance) {
      await recordChanges(this.pool, {
        tenantId: String(updated.tenant_id), projectId: updated.project_id as string | null, kind: "edit", memoryIds: [id], actorUserId: scope?.actorUserId?.trim() || null
      });
    }
    return updated;
  }

  async backfillEmbeddings(max: number): Promise<number> {
    if (!this.config.embedding) return 0;
    const model = embeddingModelName(this.config) ?? null;
    const jobs: Array<{ table: string; text: string; where: string }> = [
      { table: "memory_items", text: "coalesce(summary, '') || E'\\n' || content", where: "status = 'active' AND deleted_at IS NULL" },
      { table: "episodic_events", text: "action || E'\\n' || coalesce(context, '') || E'\\n' || coalesce(outcome, '')", where: "true" },
      { table: "procedural_documents", text: "title || E'\\n' || content", where: "true" }
    ];
    let filled = 0;
    for (const job of jobs) {
      const exists = await this.pool.query("SELECT to_regclass($1) IS NOT NULL AS ok", [job.table]);
      if (!exists.rows[0]?.ok) continue;
      while (filled < max) {
        const batch = Math.min(96, max - filled);
        const res = await this.pool.query<{ id: string; t: string }>(
          `SELECT id::text AS id, ${job.text} AS t FROM ${job.table} WHERE embedding IS NULL AND ${job.where} ORDER BY id LIMIT ${batch}`
        );
        if (res.rows.length === 0) break;
        const vectors = await embedTexts(res.rows.map((r) => r.t ?? ""), this.config, "document");
        if (!vectors || vectors.length !== res.rows.length) break;
        await this.pool.query(
          `UPDATE ${job.table} AS t SET embedding = v.e::vector, embedding_model = $3
             FROM unnest($1::uuid[], $2::text[]) AS v(id, e)
            WHERE t.id = v.id AND t.embedding IS NULL`,
          [res.rows.map((r) => r.id), vectors.map((v) => formatVector(v, this.config.embeddingDim)), model]
        );
        filled += res.rows.length;
        if (res.rows.length < batch) break;
      }
    }
    return filled;
  }

  async backfillAnchors(max: number): Promise<number> {
    const result = await this.pool.query("SELECT id, summary, content FROM memory_items WHERE anchors IS NULL ORDER BY created_at LIMIT $1", [max]);
    if (!result.rows.length) return 0;
    const filled = result.rows.map((row) => ({ id: row.id, anchors: extractAnchors(`${row.summary ?? ""}\n${row.content ?? ""}`) }));
    await this.pool.query(
      `UPDATE memory_items m SET anchors = ARRAY(SELECT jsonb_array_elements_text(v.anchors))
       FROM jsonb_to_recordset($1::jsonb) AS v(id uuid, anchors jsonb)
       WHERE m.id = v.id AND m.anchors IS NULL`,
      [JSON.stringify(filled)]
    );
    return filled.length;
  }

  async exportPersonalMemories(scope: { tenantId?: string; actorUserId: string }): Promise<Record<string, unknown>[]> {
    const result = await this.pool.query(
      `SELECT id, memory_type, summary, content, metadata, status, created_at, updated_at
         FROM memory_items
        WHERE tenant_id = $1 AND ${personalRows("", "$2")}
          AND status <> 'deleted' AND deleted_at IS NULL
        ORDER BY created_at, id`,
      [tenant(scope.tenantId), scope.actorUserId]
    );
    return result.rows;
  }

  async deleteMemory(id: string, scope?: ProjectScope): Promise<boolean> {
    const values: unknown[] = [id];
    const where = ["id = $1"];
    if (scope) {
      values.push(tenant(scope.tenantId));
      where.push(`tenant_id = $${values.length}`);
      values.push(scope.projectId);
      where.push(`project_id = $${values.length}`);
      if (scope.userId) {
        values.push(scope.userId);
        where.push(`user_id = $${values.length}`);
      }
    }
    const result = await this.pool.query(
      `UPDATE memory_items SET status = 'deleted', deleted_at = NOW()
       WHERE ${where.join(" AND ")} AND deleted_at IS NULL
       RETURNING tenant_id, project_id`,
      values
    );
    const deleted = result.rows[0] as { tenant_id: string; project_id: string | null } | undefined;
    if (deleted) {
      await recordChanges(this.pool, { tenantId: deleted.tenant_id, projectId: deleted.project_id, kind: "delete", memoryIds: [id], actorUserId: scope?.actorUserId?.trim() || null });
    }
    return (result.rowCount ?? 0) > 0;
  }

  async addRawHistory(input: {
    tenantId?: string;
    userId?: string;
    actorUserId?: string;
    projectId: string;
    sessionId?: string;
    source?: string;
    content: string;
    summary?: string;
    metadata?: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    const result = await this.pool.query(
      `
        INSERT INTO raw_history (tenant_id, user_id, project_id, session_id, source, content, summary, metadata, actor_user_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)
        RETURNING *
      `,
      [
        tenant(input.tenantId),
        input.userId ?? null,
        input.projectId,
        input.sessionId ?? null,
        input.source ?? null,
        input.content,
        input.summary ?? null,
        JSON.stringify(input.metadata ?? {}),
        input.actorUserId ?? null
      ]
    );
    return result.rows[0];
  }

  private async firstQueryWords(query: string): Promise<string[] | null> {
    if (query.length <= MAX_QUERY_WORDS) return null;
    const res = await this.pool.query<{ words: string[] | null }>(
      `SELECT CASE WHEN EXISTS (
         SELECT 1 FROM ts_debug('english', $1) WHERE lexemes IS NOT NULL OFFSET $2
       ) THEN ARRAY(
         SELECT lexeme FROM unnest(to_tsvector('english', $1)) ORDER BY positions[1], lexeme LIMIT $2
       ) END AS words`,
      [query, MAX_QUERY_WORDS]
    );
    return res.rows[0].words;
  }

  async search(input: SearchInput): Promise<Record<string, unknown>[]> {
    input = {
      ...input,
      query: input.query === undefined ? undefined : cutText(input.query.trim(), MAX_QUERY_CHARS),
      structuredParams: input.structuredParams?.entity
        ? { ...input.structuredParams, entity: cutText(input.structuredParams.entity, MAX_ENTITY_CHARS) }
        : input.structuredParams
    };

    function buildFilters(input: SearchInput): { where: string[]; values: unknown[] } {
      const values: unknown[] = [];
      const where = [
        "status = 'active'",
        "deleted_at IS NULL",
        "(expires_at IS NULL OR expires_at > now())",
      ];

      function add(value: unknown): string {
        values.push(value);
        return `$${values.length}`;
      }

      where.push(`tenant_id = ${add(tenant(input.tenantId))}`);

      const readLevel = input.readLevel ?? "project";
      const actor = input.actorUserId?.trim();
      const namedOwner = input.privateOwner?.trim();
      const personal = readLevel === "company" || readLevel === "client" ? "false"
        : readLevel !== "personal" && input.privilegedPrivateAccess
          ? (namedOwner ? `(${personalRows("", add(actor || null), "true")} AND user_id = ${add(namedOwner)})` : "false")
          : personalRows("", add(actor || null), input.privilegedPrivateAccess ? "true" : "false");

      if (readLevel === "company") {
        where.push("scope_level = 'company'");
      } else if (readLevel === "client") {
        const scopedClientId = input.clientId?.trim();
        if (!scopedClientId) {
          throw new Error("clientId is required when readLevel is 'client'");
        }
        where.push(`scope_level = 'client' AND client_id = ${add(scopedClientId)}`);
      } else if (readLevel === "personal") {
        const owner = input.privateOwner?.trim();
        where.push(input.privilegedPrivateAccess && owner ? `(${personal} AND user_id = ${add(owner)})` : personal);
      } else if (readLevel === "private") {
        if (input.privilegedPrivateAccess) {
          const owner = input.privateOwner?.trim();
          where.push(owner ? `((scope_level = 'private' OR ${personal}) AND user_id = ${add(owner)})` : `(scope_level = 'private' OR ${personal})`);
        } else {
          if (!actor) {
            throw new Error("a caller identity is required when readLevel is 'private'");
          }
          where.push(`((scope_level = 'private' AND user_id = ${add(actor)}) OR ${personal})`);
        }
      } else {
        const scopedProjectId = input.projectId?.trim();
        if (!scopedProjectId) {
          throw new Error("projectId is required when readLevel is 'project'");
        }
        const projectParam = add(scopedProjectId);
        if (actor) {
          where.push(
            `((scope_level IN ('project','session') AND project_id = ${projectParam})` +
            ` OR (scope_level = 'private' AND project_id = ${projectParam} AND user_id = ${add(actor)}) OR ${personal})`
          );
        } else {
          where.push(`((scope_level IN ('project','session') AND project_id = ${projectParam}) OR ${personal})`);
        }
        const scopedClientId = input.clientId?.trim();
        if (scopedClientId) {
          where.push(`(client_id IS NULL OR client_id = ${add(scopedClientId)})`);
        }
      }
      if (input.agentId) where.push(`agent_id = ${add(input.agentId)}`);
      const memoryTypes = input.memoryTypes?.length
        ? input.memoryTypes
        : input.structuredParams?.type
          ? [input.structuredParams.type]
          : undefined;
      if (memoryTypes?.length)
        where.push(`memory_type = ANY(${add(memoryTypes)}::text[])`);
      if (input.metadataContains)
        where.push(`metadata @> ${add(JSON.stringify(input.metadataContains))}::jsonb`);
      if (input.minImportance !== undefined)
        where.push(`importance >= ${add(input.minImportance)}`);
      if (input.excludeNoise) where.push(NOT_NOISE);
      if (input.structuredParams?.since)
        where.push(`coalesce(effective_date, created_at) >= ${add(input.structuredParams.since)}::timestamptz`);
      if (input.structuredParams?.from)
        where.push(`coalesce(effective_date, created_at) >= ${add(input.structuredParams.from)}::timestamptz`);
      if (input.structuredParams?.to)
        where.push(`coalesce(effective_date, created_at) <= ${add(input.structuredParams.to)}::timestamptz`);
      where.push(...tagFilterClauses(input.tags, add));
      if (input.structuredParams?.entity) {
        const pattern = add(`%${escapeLike(input.structuredParams.entity)}%`);
        where.push(`(coalesce(content,'') ILIKE ${pattern} ESCAPE '\\' OR coalesce(summary,'') ILIKE ${pattern} ESCAPE '\\' OR coalesce(source,'') ILIKE ${pattern} ESCAPE '\\' OR metadata::text ILIKE ${pattern} ESCAPE '\\')`);
      }

      return { where, values };
    }

    const query   = input.query?.trim();
    const vector  = input.embedding
      ? vectorOrNull(input.embedding, this.config)
      : query
        ? vectorOrNull(await embedQuery(query, this.config), this.config)
        : null;

    const words = query ? await this.firstQueryWords(query) : null;

    const armLimit = Math.min(limit(input.limit) * 3, 100);

    const logSearch = (resultCount: number, ranking = "rrf") => this.pool.query(
      `INSERT INTO memory_access_log
         (tenant_id, user_id, agent_id, project_id, client_id, client_version, operation, query, result_count, metadata, synapse_version)
       VALUES ($1,$2,$3,$4,$5,$6,'search',$7,$8,$9::jsonb,$10)`,
      [
        tenant(input.tenantId),
        input.actorUserId ?? input.userId ?? null,
        input.agentId ?? null,
        input.projectId ?? null,
        input.clientId ?? null,
        input.clientVersion ?? null,
        query ?? null,
        resultCount,
        JSON.stringify({
          projectId: input.projectId,
          claimedOwner: input.userId ?? null,
          readLevel: input.readLevel ?? "project",
          memoryTypes: input.memoryTypes,
          mode: input.mode ?? "semantic",
          intent: input.intent ?? null,
          structuredFilter: input.structuredParams ?? null,
          ranking
        }),
        input.synapseVersion ?? null
      ]
    );

    if ((input.ranking ?? this.config.searchRanking ?? "rrf") === "linear" && (vector || query || input.anchors?.length)) {
      const { where, values } = buildFilters(input);
      const add = (value: unknown) => { values.push(value); return `$${values.length}`; };
      const vParam = vector ? add(vector) : null;
      const qParam = query ? add(words ? queryFromWords(words, "|") : query) : null;
      const aParam = input.anchors?.length ? add(input.anchors) : null;
      const poolParam = add(armLimit);
      const w = { ...LINEAR_WEIGHTS, ...input.linearWeights };
      const when = w.time > 0 ? parseQueryTime(query, input.now ?? new Date()) : null;
      const timeSql = when
        ? `CASE WHEN coalesce(m.effective_date, m.created_at) BETWEEN ${add(when.from.toISOString())}::timestamptz AND ${add(when.to.toISOString())}::timestamptz
                 OR m.content LIKE ANY(${add(when.textPatterns.map((p) => `%${p}%`))}::text[]) THEN 1 ELSE 0 END`
        : "0";
      const people = w.person > 0 && query ? await queryPeoplePattern(this.pool, tenant(input.tenantId), query) : null;
      const personParam = people ? add(people) : null;
      const personSql = personParam ? `CASE WHEN m.content ~* ${personParam} OR coalesce(m.summary, '') ~* ${personParam} THEN 1 ELSE 0 END` : "0";
      const tsv = "to_tsvector('english', coalesce(content,'') || ' ' || coalesce(summary,''))";
      const res = await this.pool.query(
        `WITH kq AS (
           SELECT ${qParam ? (words ? `${qParam}::tsquery` : `nullif(replace(plainto_tsquery('english', ${qParam})::text, '&', '|'), '')::tsquery`) : "NULL::tsquery"} AS tq
         ),
         kw AS (
           SELECT id, ts_rank_cd(${tsv}, kq.tq, 1)::float8 AS text_score
             FROM memory_items, kq
            WHERE kq.tq IS NOT NULL AND ${where.join(" AND ")} AND ${tsv} @@ kq.tq
         ),
         scored AS (
           SELECT m.id,
                  ${vParam ? `CASE WHEN m.embedding IS NULL THEN NULL ELSE nullif(1 - (m.embedding <=> ${vParam}::vector), 'NaN'::float8) END` : "NULL::float8"} AS vector_score,
                  coalesce(kw.text_score, 0) AS text_score,
                  ${aParam ? `(SELECT count(*) FROM unnest(m.anchors) AS a WHERE a = ANY(${aParam}::text[]))` : "0"}::float8 AS anchor_hits,
                  (${timeSql})::float8 AS time_hit,
                  (${personSql})::float8 AS person_hit
             FROM (SELECT id, embedding, anchors, content, summary, effective_date, created_at FROM memory_items WHERE ${where.join(" AND ")}) AS m
             LEFT JOIN kw ON kw.id = m.id
         ),
         stats AS (
           SELECT avg(vector_score) AS mu, stddev_pop(vector_score) AS sd, max(text_score) AS kmax, max(anchor_hits) AS amax FROM scored
         ),
         ranked AS (
           SELECT s.*,
                  coalesce((s.vector_score - st.mu) / nullif(st.sd, 0), 0)
                  + ${Number(w.keyword)} * coalesce(s.text_score / nullif(st.kmax, 0), 0)
                  + ${Number(w.anchor)} * coalesce(s.anchor_hits / nullif(st.amax, 0), 0)
                  + ${Number(w.time)} * s.time_hit
                  + ${Number(w.person)} * s.person_hit AS fused_score
             FROM scored s, stats st
            WHERE s.vector_score IS NOT NULL OR s.text_score > 0 OR s.anchor_hits > 0
            ORDER BY fused_score DESC
            LIMIT ${poolParam}
         )
         SELECT m.*, r.vector_score, r.text_score, r.anchor_hits, r.time_hit, r.person_hit, r.fused_score
           FROM ranked r JOIN memory_items m ON m.id = r.id
          ORDER BY r.fused_score DESC`,
        values
      );
      const boostWeight = input.boostWeight ?? 1;
      const scored = res.rows.map((row) => {
        const memoryType = String(row.memory_type ?? "");
        const originTs = row.effective_date ?? row.created_at;
        const daysOld = originTs ? Math.max(0, (Date.now() - new Date(originTs as string | Date).getTime()) / 86_400_000) : 0;
        const prior =
          getSourceTierFactor(memoryType) *
          computeRecencyBoostFactor(memoryType, daysOld, Number(row.importance ?? 0.5)) *
          salienceBoostFactor(Number(row.salience ?? 0)) *
          scopeRankBoost(this.config, rowScopeLevel(row.scope_level)) *
          unreadDecayFactor(memoryType, daysOld, Number(row.retrieval_count ?? 0), row.last_retrieved_at);
        const score = Number(row.fused_score) + Number(w.prior) * boostWeight * Math.log(Math.max(prior, 1e-6));
        return { row, score };
      });
      scored.sort((a, b) => b.score - a.score || new Date(b.row.created_at ?? 0).getTime() - new Date(a.row.created_at ?? 0).getTime());
      const top = scored.slice(0, limit(input.limit));
      const hi = scored[0]?.score ?? 0;
      const lo = scored[scored.length - 1]?.score ?? 0;
      let finalRows: Record<string, unknown>[] = top.map(({ row, score }) => ({
        ...withoutEmbedding(row),
        ranking: "linear",
        rrf_base_score: Number(row.fused_score),
        rrf_score: hi > lo ? (score - lo) / (hi - lo) : 1,
        vector_score: row.vector_score === null ? null : Number(row.vector_score),
        text_score: Number(row.text_score),
        anchor_hits: Number(row.anchor_hits),
        time_hit: Number(row.time_hit),
        person_hit: Number(row.person_hit)
      }));
      if (input.rerank && query) finalRows = await rerankRows(query, finalRows, this.config);
      if (!input.noAccessLog) await logSearch(finalRows.length, "linear");
      return withTags(this.pool, finalRows);
    }

    let vectorRows: RankedRow[] = [];
    if (vector) {
      const { where, values } = buildFilters(input);
      values.push(vector);
      const vParam = `$${values.length}`;
      values.push(armLimit);
      const limitParam = `$${values.length}`;

      const res = await this.pool.query(
        `SELECT *,
           (1 - (embedding <=> ${vParam}::vector)) AS vector_score,
           0::float8                               AS text_score
         FROM memory_items
         WHERE ${where.join(" AND ")}
           AND embedding IS NOT NULL
         ORDER BY embedding <=> ${vParam}::vector ASC
         LIMIT ${limitParam}`,
        values
      );
      vectorRows = res.rows.map((row) => ({
        ...row,
        id:    row.id as string,
        score: Number(row.vector_score),
      }));
    }

    const wordOnly = !vector;
    let keywordRows: RankedRow[] = [];
    if (query) {
      const { where, values } = buildFilters(input);
      values.push(words ? queryFromWords(words, wordOnly ? "|" : "&") : query);
      const qParam = `$${values.length}`;
      const wordsParam = wordOnly && words ? `$${values.push(words)}` : null;
      values.push(armLimit);
      const limitParam = `$${values.length}`;

      const tsv = "to_tsvector('english', coalesce(content,'') || ' ' || coalesce(summary,''))";
      const tsQuery = words
        ? `${qParam}::tsquery`
        : wordOnly
          ? `(nullif(replace(plainto_tsquery('english', ${qParam})::text, '&', '|'), '')::tsquery)`
          : `plainto_tsquery('english', ${qParam})`;
      const wordHits = wordOnly
        ? `(SELECT count(*) FROM unnest(tsvector_to_array(${tsv})) AS w
              WHERE w = ANY(${wordsParam ? `${wordsParam}::text[]` : `tsvector_to_array(to_tsvector('english', ${qParam}))`})) AS word_hits, `
        : "";
      const order = wordOnly ? "word_hits DESC, text_score DESC" : "text_score DESC";

      const res = await this.pool.query(
        `SELECT *,
           ts_rank_cd(
             ${tsv},
             ${tsQuery}
           ) AS text_score,
           ${wordHits}0::float8 AS vector_score
         FROM memory_items
         WHERE ${where.join(" AND ")}
           AND ${tsv}
               @@ ${tsQuery}
         ORDER BY ${order}
         LIMIT ${limitParam}`,
        values
      );
      keywordRows = res.rows.map((row) => ({
        ...row,
        id:    row.id as string,
        score: Number(row.text_score),
        ...(wordOnly ? { word_hits: Number(row.word_hits ?? 0) } : {}),
      }));
    }

    let anchorRows: RankedRow[] = [];
    if (input.anchors?.length) {
      const { where, values } = buildFilters(input);
      values.push(input.anchors);
      const aParam = `$${values.length}`;
      values.push(armLimit);
      const limitParam = `$${values.length}`;

      const res = await this.pool.query(
        `SELECT *,
           (SELECT count(*) FROM unnest(anchors) AS a WHERE a = ANY(${aParam}::text[])) AS anchor_hits,
           0::float8 AS text_score,
           0::float8 AS vector_score
         FROM memory_items
         WHERE ${where.join(" AND ")}
           AND anchors && ${aParam}::text[]
         ORDER BY anchor_hits DESC, coalesce(effective_date, created_at) DESC
         LIMIT ${limitParam}`,
        values
      );
      anchorRows = res.rows.map((row) => ({
        ...row,
        id:    row.id as string,
        score: Number(row.anchor_hits),
      }));
    }

    if (!vector && !query && !input.anchors?.length) {
      const { where, values } = buildFilters(input);
      values.push(limit(input.limit));
      const limitParam = `$${values.length}`;

      const res = await this.pool.query(
        `SELECT *,
           0::float8 AS text_score,
           0::float8 AS vector_score,
           0::float8 AS rrf_score
         FROM memory_items
         WHERE ${where.join(" AND ")}
         ORDER BY created_at DESC
         LIMIT ${limitParam}`,
        values
      );

      await this.pool.query(
        `INSERT INTO memory_access_log
           (tenant_id, user_id, agent_id, project_id, client_id, client_version, operation, query, result_count, metadata, synapse_version)
         VALUES ($1,$2,$3,$4,$5,$6,'search',$7,$8,$9::jsonb,$10)`,
        [
          tenant(input.tenantId),
          input.actorUserId ?? input.userId ?? null,
          input.agentId ?? null,
          input.projectId ?? null,
          input.clientId ?? null,
          input.clientVersion ?? null,
          null,
          res.rowCount ?? 0,
          JSON.stringify({
            projectId: input.projectId,
            claimedOwner: input.userId ?? null,
            readLevel: input.readLevel ?? "project",
            memoryTypes: input.memoryTypes,
            mode: input.mode ?? "semantic",
            intent: input.intent ?? null,
            structuredFilter: input.structuredParams ?? null
          }),
          input.synapseVersion ?? null
        ]
      );
      return withTags(this.pool, res.rows.map((row) => withoutEmbedding(row)));
    }

    const fused = rrfFuse(vectorRows, keywordRows, [], anchorRows);

    const boostWeight = input.boostWeight ?? 1;
    const damp = (m: number) => (boostWeight === 1 ? m : 1 + boostWeight * (m - 1));
    const boostedRows: Array<Record<string, unknown> & { rrf_score: number }> = fused.map((row) => {
      const memoryType = String(row.memory_type ?? "");
      const importance = Number(row.importance ?? 0.5);
      const salience   = Number(row.salience   ?? 0);

      const originTs   = row.effective_date ?? row.created_at;
      const daysOld    = originTs
        ? Math.max(0, (Date.now() - new Date(originTs as string | Date).getTime()) / 86_400_000)
        : 0;

      const tier    = damp(getSourceTierFactor(memoryType));
      const recency = damp(computeRecencyBoostFactor(memoryType, daysOld, importance));
      const sal     = damp(salienceBoostFactor(salience));
      const scope   = damp(scopeRankBoost(this.config, rowScopeLevel(row.scope_level)));
      const decay   = damp(unreadDecayFactor(memoryType, daysOld, Number(row.retrieval_count ?? 0), row.last_retrieved_at));

      const boostedScore = row.rrf_score * tier * recency * sal * scope * decay;

      return {
        ...withoutEmbedding(row),
        rrf_base_score: row.rrf_score,
        rrf_score: boostedScore,
        source_tier: memoryType || "unknown",
        source_tier_factor: tier,
        recency_factor: recency,
        age_origin: row.effective_date ? "effective_date" : "created_at",
        scope_factor: scope,
        salience_factor: sal,
        decay_factor: decay,
      };
    });

    boostedRows.sort((a, b) => {
      if (wordOnly) {
        const words = Number(b.word_hits ?? 0) - Number(a.word_hits ?? 0);
        if (words !== 0) return words;
      }
      const diff = (b.rrf_score as number) - (a.rrf_score as number);
      if (Math.abs(diff) > 1e-12) return diff;
      const tA = new Date((a.created_at ?? 0) as string | number | Date).getTime();
      const tB = new Date((b.created_at ?? 0) as string | number | Date).getTime();
      return tB - tA;
    });

    let finalRows: Record<string, unknown>[] = boostedRows.slice(0, limit(input.limit));
    if (input.rerank && query) finalRows = await rerankRows(query, finalRows, this.config);

    if (!input.noAccessLog) await logSearch(finalRows.length);

    return withTags(this.pool, finalRows);
  }

  async recall(input: SearchInput & { sessionId?: string }): Promise<Record<string, unknown>> {
    const [workingMemory, memories] = await Promise.all([
      input.sessionId && input.projectId?.trim()
        ? this.getWorkingMemory({ tenantId: input.tenantId, projectId: input.projectId }, input.sessionId)
        : Promise.resolve(null),
      this.search(input)
    ]);

    if (memories.length > 0 && !input.noTouch) this.touchRetrieved(memories.map((m) => m.id as string));

    return {
      workingMemory,
      memories,
      generatedAt: new Date().toISOString()
    };
  }

  touchRetrieved(ids: string[]): void {
    if (!ids.length) return;
    this.pool
      .query("UPDATE memory_items SET last_retrieved_at = NOW(), retrieval_count = retrieval_count + 1 WHERE id = ANY($1::uuid[])", [ids])
      .catch(() => {  });
  }

  async enqueueConsolidationJob(input: { tenantId?: string; source?: string; request?: Record<string, unknown> }): Promise<Record<string, unknown>> {
    const result = await this.pool.query(
      "INSERT INTO consolidation_jobs (tenant_id, source, request) VALUES ($1,$2,$3::jsonb) RETURNING *",
      [tenant(input.tenantId), input.source ?? null, JSON.stringify(input.request ?? {})]
    );
    return result.rows[0];
  }

  async getConsolidationJob(id: string, tenantId?: string): Promise<Record<string, unknown> | null> {
    const result = await this.pool.query("SELECT * FROM consolidation_jobs WHERE id = $1 AND ($2::text IS NULL OR tenant_id = $2)", [
      id,
      tenantId === undefined ? null : tenant(tenantId)
    ]);
    return result.rows[0] ?? null;
  }

  async listConsolidationJobs(max = 20, tenantId?: string): Promise<Record<string, unknown>[]> {
    const result = await this.pool.query(
      "SELECT * FROM consolidation_jobs WHERE ($2::text IS NULL OR tenant_id = $2) ORDER BY created_at DESC LIMIT $1",
      [Math.min(Math.max(max, 1), 100), tenantId === undefined ? null : tenant(tenantId)]
    );
    return result.rows;
  }

  async claimNextConsolidationJob(): Promise<Record<string, unknown> | null> {
    const result = await this.pool.query(`
      UPDATE consolidation_jobs
      SET status = 'running'
      WHERE id = (
        SELECT id FROM consolidation_jobs
        WHERE status = 'queued'
        ORDER BY created_at
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      RETURNING *
    `);
    return result.rows[0] ?? null;
  }

  async completeConsolidationJob(id: string, result: Record<string, unknown>): Promise<void> {
    await this.pool.query("UPDATE consolidation_jobs SET status = 'completed', result = $2::jsonb, error = NULL WHERE id = $1", [
      id,
      JSON.stringify(result)
    ]);
  }

  async failConsolidationJob(id: string, message: string): Promise<void> {
    await this.pool.query("UPDATE consolidation_jobs SET status = 'failed', error = $2 WHERE id = $1", [id, message.slice(0, 4_000)]);
  }

  async listActiveTenants(): Promise<string[]> {
    const result = await this.pool.query("SELECT DISTINCT tenant_id FROM memory_items WHERE status = 'active'");
    return result.rows.map((row) => row.tenant_id as string);
  }

  async tenantsWithOpenDedupeJob(tenantIds: string[]): Promise<Set<string>> {
    const result = await this.pool.query(
      `SELECT DISTINCT tenant_id FROM consolidation_jobs
       WHERE tenant_id = ANY($1::text[])
         AND status IN ('queued', 'running')
         AND COALESCE(request->>'type', 'all') IN ('dedupe', 'all')`,
      [tenantIds]
    );
    return new Set(result.rows.map((row) => row.tenant_id as string));
  }

  async getLastRuns(tenantIds: string[], task: string): Promise<Map<string, number>> {
    const result = await this.pool.query(
      "SELECT tenant_id, last_run_at FROM worker_last_runs WHERE tenant_id = ANY($1::text[]) AND task = $2",
      [tenantIds, task]
    );
    return new Map(result.rows.map((row) => [row.tenant_id as string, new Date(row.last_run_at as Date).getTime()]));
  }

  async recordLastRun(tenantId: string, task: string, at: Date): Promise<void> {
    await this.pool.query(
      `INSERT INTO worker_last_runs (tenant_id, task, last_run_at) VALUES ($1,$2,$3)
       ON CONFLICT (tenant_id, task) DO UPDATE SET last_run_at = EXCLUDED.last_run_at`,
      [tenantId, task, at]
    );
  }

  async expireDueMemories(
    scope: { tenantId?: string; userId?: string; projectId?: string },
    dryRun = false
  ): Promise<{ expired: number; ids: string[] }> {
    const where = ["status = 'active'", "deleted_at IS NULL", "expires_at IS NOT NULL", "expires_at <= now()"];
    const values: unknown[] = [];

    if (scope.tenantId) {
      values.push(tenant(scope.tenantId));
      where.push(`tenant_id = $${values.length}`);
    }
    if (scope.userId) {
      values.push(scope.userId);
      where.push(`user_id = $${values.length}`);
    }
    if (scope.projectId) {
      values.push(scope.projectId);
      where.push(`project_id = $${values.length}`);
    }

    const sql = dryRun
      ? `SELECT id FROM memory_items WHERE ${where.join(" AND ")}`
      : `UPDATE memory_items SET status = 'expired' WHERE ${where.join(" AND ")} RETURNING id`;
    const result = await this.pool.query(sql, values);
    return { expired: result.rowCount ?? 0, ids: result.rows.map((row) => row.id as string) };
  }

  async expireByRule(input: { tenantId: string; max?: number }): Promise<number> {
    const candidates = await this.pool.query(
      `SELECT id, summary, source, metadata, scope_level, split_part(translate(content, E'\\r', E'\\n'), E'\\n', 1) AS first_line
       FROM memory_items
       WHERE tenant_id = $1 AND status = 'active' AND deleted_at IS NULL AND expires_at IS NULL AND scope_level <> 'personal'
         AND (
           (CASE WHEN coalesce(summary, '') ~ '\\S' THEN summary ELSE split_part(translate(content, E'\\r', E'\\n'), E'\\n', 1) END)
             ~* '^\\s*handoff\\M(?!-)|resume prompt'
           OR metadata -> 'compactCheckpoint' = 'true'::jsonb
           OR source LIKE '%pre-compact-hook'
         )
       ORDER BY created_at, id
       LIMIT $2`,
      [input.tenantId, input.max ?? RULE_EXPIRY_MAX_PER_RUN]
    );
    const ids: string[] = [];
    const days: number[] = [];
    for (const row of candidates.rows) {
      const expiryDays = ruleExpiryDays({
        summary: row.summary as string | null,
        content: String(row.first_line ?? ""),
        source: row.source as string | null,
        metadata: row.metadata as Record<string, unknown> | null,
        scopeLevel: row.scope_level as string
      });
      if (!expiryDays) continue;
      ids.push(String(row.id));
      days.push(expiryDays);
    }
    if (!ids.length) return 0;
    const result = await this.pool.query(
      `UPDATE memory_items AS m SET expires_at = m.created_at + make_interval(days => v.days)
       FROM unnest($2::uuid[], $3::int[]) AS v(id, days)
       WHERE m.tenant_id = $1 AND m.id = v.id AND m.expires_at IS NULL AND m.status = 'active' AND m.deleted_at IS NULL`,
      [input.tenantId, ids, days]
    );
    return result.rowCount ?? 0;
  }

  async archiveUnread(input: { tenantId: string; olderThanDays?: number; max?: number }): Promise<number> {
    const result = await this.pool.query(
      `UPDATE memory_items SET status = 'archived'
       WHERE id IN (
         SELECT id FROM memory_items
         WHERE tenant_id = $1 AND status = 'active' AND deleted_at IS NULL AND memory_type = 'episodic'
           AND retrieval_count = 0 AND last_retrieved_at IS NULL
           AND created_at < now() - make_interval(days => $2::int)
           AND coalesce(effective_date, created_at) < now() - make_interval(days => $2::int)
         ORDER BY created_at
         LIMIT $3
       )`,
      [input.tenantId, input.olderThanDays ?? ARCHIVE_AFTER_DAYS, input.max ?? ARCHIVE_MAX_PER_RUN]
    );
    return result.rowCount ?? 0;
  }

  private async fetchDedupeCandidates(request: ConsolidationRequest): Promise<{ candidates: DedupeCandidate[]; embeddedIds: string[] }> {
    const where = ["scope_level <> 'personal'", "status = 'active'", "deleted_at IS NULL", "(expires_at IS NULL OR expires_at > now())"];
    const values: unknown[] = [tenant(request.tenantId)];
    where.push(`tenant_id = $${values.length}`);

    if (request.userId) {
      values.push(request.userId);
      where.push(`user_id = $${values.length}`);
    }
    if (request.projectId) {
      values.push(request.projectId);
      where.push(`project_id = $${values.length}`);
    }
    if (request.memoryType) {
      values.push(request.memoryType);
      where.push(`memory_type = $${values.length}`);
    }

    values.push(request.maxItems ?? this.config.consolidation.dedupeMaxItems);
    const result = await this.pool.query(
      `
        SELECT id, project_id, scope_level, user_id, client_id, content, importance, confidence, created_at, (embedding IS NOT NULL) AS has_embedding
        FROM memory_items
        WHERE ${where.join(" AND ")}
        ORDER BY created_at DESC
        LIMIT $${values.length}
      `,
      values
    );

    const candidates: DedupeCandidate[] = result.rows.map((row) => ({
      id: row.id as string,
      projectId: row.project_id as string,
      scopeLevel: row.scope_level as string,
      userId: row.user_id as string,
      clientId: (row.client_id as string | null) ?? null,
      content: row.content as string,
      importance: Number(row.importance),
      confidence: Number(row.confidence),
      createdAt: new Date(row.created_at as string | Date).toISOString()
    }));
    const embeddedIds = result.rows.filter((row) => row.has_embedding === true).map((row) => row.id as string);
    return { candidates, embeddedIds };
  }

  private async findSemanticDuplicateLinks(
    candidateIds: string[],
    byId: Map<string, DedupeCandidate>,
    threshold: number
  ): Promise<DuplicateLink[]> {
    if (candidateIds.length < 2) return [];
    const result = await this.pool.query(
      `
        SELECT a.id AS id_a, b.id AS id_b, 1 - (a.embedding <=> b.embedding) AS similarity
        FROM memory_items a
        JOIN memory_items b
          ON a.id < b.id
         AND a.tenant_id = b.tenant_id
         AND a.user_id = b.user_id
         AND a.project_id IS NOT DISTINCT FROM b.project_id
         AND a.scope_level = b.scope_level
         AND a.client_id IS NOT DISTINCT FROM b.client_id
         AND a.memory_type = b.memory_type
        WHERE a.id = ANY($1::uuid[]) AND b.id = ANY($1::uuid[])
          AND a.status = 'active' AND b.status = 'active'
          AND a.deleted_at IS NULL AND b.deleted_at IS NULL
          AND a.embedding IS NOT NULL AND b.embedding IS NOT NULL
          AND (1 - (a.embedding <=> b.embedding)) >= $2
        ORDER BY similarity DESC
        LIMIT $3
      `,
      [candidateIds, threshold, this.config.consolidation.dedupeMaxPairs]
    );

    const links: DuplicateLink[] = [];
    for (const row of result.rows) {
      const a = byId.get(row.id_a as string);
      const b = byId.get(row.id_b as string);
      if (!a || !b) continue;
      const winner = chooseWinner([a, b]);
      const loser = winner.id === a.id ? b : a;
      links.push({ loserId: loser.id, winnerId: winner.id, similarity: Number(row.similarity), strategy: "semantic" });
    }
    return links;
  }

  private async dedupeMemories(request: ConsolidationRequest): Promise<Record<string, unknown>> {
    const threshold = request.similarity ?? this.config.consolidation.dedupeSimilarity;
    const { candidates, embeddedIds } = await this.fetchDedupeCandidates(request);
    const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));

    const contentLinks = planContentDuplicates(candidates);
    const contentLosers = new Set(contentLinks.map((link) => link.loserId));
    const semanticCandidateIds = embeddedIds.filter((id) => !contentLosers.has(id));
    const semanticLinks = await this.findSemanticDuplicateLinks(semanticCandidateIds, byId, threshold);

    const actions = planSupersessions([...contentLinks, ...semanticLinks]);
    const dryRun = request.dryRun ?? false;

    let superseded = 0;
    if (!dryRun && actions.length) {
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN");
        for (const action of actions) {
          const loser = byId.get(action.loserId);
          if (!loser) continue;
          const updated = await client.query("UPDATE memory_items SET status = 'superseded' WHERE id = $1 AND status = 'active'", [
            action.loserId
          ]);
          if ((updated.rowCount ?? 0) === 0) continue;
          superseded++;
          await recordChanges(
            client,
            { tenantId: tenant(request.tenantId), projectId: loser.projectId, kind: "supersede", memoryIds: [action.loserId] },
            { inTransaction: true }
          );
          await client.query(
            `
              INSERT INTO memory_relationships (tenant_id, project_id, source_memory_id, target_memory_id, relationship_type, confidence, metadata)
              VALUES ($1,$2,$3,$4,'superseded_by',$5,$6::jsonb)
              ON CONFLICT (source_memory_id, target_memory_id, relationship_type) DO NOTHING
            `,
            [
              tenant(request.tenantId),
              loser.projectId,
              action.loserId,
              action.survivorId,
              clamp01(action.similarity),
              JSON.stringify({ reason: "dedupe", strategy: action.strategy })
            ]
          );
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }

    return {
      candidates: candidates.length,
      contentDuplicates: contentLinks.length,
      semanticDuplicates: semanticLinks.length,
      plannedSupersessions: actions.length,
      superseded,
      threshold,
      dryRun
    };
  }

  async runConsolidation(request: ConsolidationRequest): Promise<Record<string, unknown>> {
    const summary: Record<string, unknown> = { type: request.type, dryRun: request.dryRun ?? false };

    if (request.type === "all" || request.type === "expire") {
      summary.expiry = await this.expireDueMemories(
        { tenantId: request.tenantId, userId: request.userId, projectId: request.projectId },
        request.dryRun ?? false
      );
    }
    if (request.type === "all" || request.type === "dedupe") {
      summary.dedupe = await this.dedupeMemories(request);
    }
    return summary;
  }

  private async linkEndsReadable(ids: unknown[], linkProject: unknown, reader: ProjectScope): Promise<boolean> {
    const found = await this.pool.query(
      `SELECT scope_level, client_id, project_id FROM memory_items
        WHERE id = ANY($1::uuid[]) AND tenant_id = $2 AND status <> 'deleted' AND deleted_at IS NULL
          AND ${readable("", "$3", "$4", "$5")}`,
      [ids, tenant(reader.tenantId), ...readerValues(reader)]
    );
    return found.rows.length === ids.length && found.rows.every((row) => grantedEnd(row, linkProject, reader.grants));
  }

  async createRelationship(input: {
    tenantId?: string;
    projectId: string;
    sourceMemoryId: string;
    targetMemoryId: string;
    relationshipType: string;
    confidence?: number;
    metadata?: Record<string, unknown>;
  }, reader?: ProjectScope): Promise<Record<string, unknown> | null> {
    if (reader && !(await this.linkEndsReadable([input.sourceMemoryId, input.targetMemoryId], input.projectId, { ...reader, tenantId: input.tenantId }))) return null;
    const result = await this.pool.query(
      `
        WITH scoped_pair AS (
          SELECT s.tenant_id, s.project_id
          FROM memory_items s
          JOIN memory_items t
            ON t.id = $4
           AND t.tenant_id = s.tenant_id
           AND t.project_id = s.project_id
           AND t.status <> 'deleted'
           AND t.deleted_at IS NULL
          WHERE s.id = $3
            AND s.tenant_id = $1
            AND s.project_id = $2
            AND s.status <> 'deleted'
            AND s.deleted_at IS NULL
        )
        INSERT INTO memory_relationships (tenant_id, project_id, source_memory_id, target_memory_id, relationship_type, confidence, metadata)
        SELECT tenant_id, project_id, $3, $4, $5, $6, $7::jsonb
        FROM scoped_pair
        ON CONFLICT (source_memory_id, target_memory_id, relationship_type)
        DO UPDATE SET confidence = EXCLUDED.confidence, metadata = EXCLUDED.metadata
        RETURNING *
      `,
      [
        tenant(input.tenantId),
        input.projectId,
        input.sourceMemoryId,
        input.targetMemoryId,
        input.relationshipType,
        clamp01(input.confidence ?? 0.5),
        JSON.stringify(input.metadata ?? {})
      ]
    );
    return result.rows[0] ?? null;
  }

  async getRelationship(id: string, scope?: ProjectScope): Promise<Record<string, unknown> | null> {
    const values: unknown[] = [id];
    const where = ["id = $1"];
    if (scope) {
      values.push(tenant(scope.tenantId));
      where.push(`tenant_id = $${values.length}`);
      values.push(scope.projectId);
      where.push(`project_id = $${values.length}`);
    }
    const result = await this.pool.query(`SELECT * FROM memory_relationships WHERE ${where.join(" AND ")}`, values);
    const link = result.rows[0] ?? null;
    if (link && scope && !(await this.linkEndsReadable([link.source_memory_id, link.target_memory_id], link.project_id, scope))) return null;
    return link;
  }

  async listRelationshipsForMemory(
    memoryId: string,
    direction: "outgoing" | "incoming" | "both" = "both",
    scope?: ProjectScope
  ): Promise<Record<string, unknown>[]> {
    const clauses: string[] = [];
    if (direction === "outgoing" || direction === "both") clauses.push("r.source_memory_id = $1");
    if (direction === "incoming" || direction === "both") clauses.push("r.target_memory_id = $1");
    const values: unknown[] = [memoryId];
    const scopeWhere: string[] = [];
    if (scope) {
      values.push(tenant(scope.tenantId));
      scopeWhere.push(`r.tenant_id = $${values.length}`);
      values.push(scope.projectId);
      const projectParam = `$${values.length}`;
      values.push(scope.actorUserId?.trim() || null, scope.privilegedPrivateAccess === true);
      scopeWhere.push(`((base.scope_level <> 'personal' AND ${projectParam}::text <> '' AND r.project_id = ${projectParam}) OR ${personalRows("base", `$${values.length - 1}`, `$${values.length}`)})`);
    }
    const first = values.length + 1;
    values.push(...readerValues(scope));
    scopeWhere.push(readable("m", `$${first}`, `$${first + 1}`, `$${first + 2}`));
    scopeWhere.push(readable("base", `$${first}`, `$${first + 1}`, `$${first + 2}`));

    const result = await this.pool.query(
      `
        SELECT r.*,
          CASE WHEN r.source_memory_id = $1 THEN 'outgoing' ELSE 'incoming' END AS direction,
          CASE WHEN r.source_memory_id = $1 THEN r.target_memory_id ELSE r.source_memory_id END AS related_memory_id,
          m.summary AS related_summary,
          m.memory_type AS related_memory_type,
          m.status AS related_status,
          base.scope_level AS base_scope, base.client_id AS base_client,
          m.scope_level AS related_scope, m.client_id AS related_client, m.project_id AS related_project
        FROM memory_relationships r
        JOIN memory_items base
          ON base.id = $1
         AND base.status <> 'deleted'
         AND base.deleted_at IS NULL
         AND base.tenant_id = r.tenant_id
         AND base.project_id = r.project_id
        JOIN memory_items m
          ON m.id = CASE WHEN r.source_memory_id = $1 THEN r.target_memory_id ELSE r.source_memory_id END
         AND m.status <> 'deleted'
         AND m.deleted_at IS NULL
        WHERE (${clauses.join(" OR ")})
          AND ${scopeWhere.join(" AND ")}
        ORDER BY r.created_at DESC
      `,
      values
    );
    return result.rows
      .filter((row) => grantedEnd({ scope_level: row.base_scope, client_id: row.base_client, project_id: row.project_id }, row.project_id, scope?.grants)
        && grantedEnd({ scope_level: row.related_scope, client_id: row.related_client, project_id: row.related_project }, row.project_id, scope?.grants))
      .map(({ base_scope, base_client, related_scope, related_client, related_project, ...link }) => link);
  }

  async deleteRelationship(id: string, scope?: ProjectScope): Promise<boolean> {
    if (scope && !(await this.getRelationship(id, scope))) return false;
    const values: unknown[] = [id];
    const where = ["id = $1"];
    if (scope) {
      values.push(tenant(scope.tenantId));
      where.push(`tenant_id = $${values.length}`);
      values.push(scope.projectId);
      where.push(`project_id = $${values.length}`);
    }
    const result = await this.pool.query(`DELETE FROM memory_relationships WHERE ${where.join(" AND ")}`, values);
    return (result.rowCount ?? 0) > 0;
  }

  async stats(scope?: { tenantId?: string; userId?: string; projectId?: string; actorUserId?: string }): Promise<Record<string, unknown>> {
    const values: unknown[] = [];
    const scopedWhere = (alias = "", includeUser = true, memories = false) => {
      const prefix = alias ? `${alias}.` : "";
      const where: string[] = [];
      if (memories) {
        values.push(scope?.actorUserId?.trim() || null);
        where.push(`(${prefix}scope_level <> 'personal' OR ${personalRows(alias, `$${values.length}`)})`);
      }
      if (scope?.tenantId) {
        values.push(tenant(scope.tenantId));
        where.push(`${prefix}tenant_id = $${values.length}`);
      }
      if (includeUser && scope?.userId) {
        values.push(scope.userId);
        where.push(`${prefix}user_id = $${values.length}`);
      }
      if (scope?.projectId) {
        values.push(scope.projectId);
        where.push(`${prefix}project_id = $${values.length}`);
      }
      return where.length ? `WHERE ${where.join(" AND ")}` : "";
    };
    const memoryActiveWhere = scopedWhere("", true, true);
    const memorySupersededWhere = scopedWhere("", true, true);
    const memoryExpiredWhere = scopedWhere("", true, true);
    const memoryArchivedWhere = scopedWhere("", true, true);
    const episodicWhere = scopedWhere();
    const rawWhere = scopedWhere();
    const relationshipWhere = scopedWhere("", false);
    const memorySoftDeletedWhere = scopedWhere("", true, true);
    values.push(scope?.tenantId ? tenant(scope.tenantId) : null);
    const jobs = `FROM consolidation_jobs WHERE ($${values.length}::text IS NULL OR tenant_id = $${values.length}) AND status`;
    const result = await this.pool.query(
      `
      SELECT
        (SELECT count(*)::int FROM memory_items ${memoryActiveWhere ? `${memoryActiveWhere} AND` : "WHERE"} status = 'active' AND deleted_at IS NULL) AS active_memories,
        (SELECT count(*)::int FROM memory_items ${memorySupersededWhere ? `${memorySupersededWhere} AND` : "WHERE"} status = 'superseded') AS superseded_memories,
        (SELECT count(*)::int FROM memory_items ${memoryExpiredWhere ? `${memoryExpiredWhere} AND` : "WHERE"} status = 'expired') AS expired_memories,
        (SELECT count(*)::int FROM memory_items ${memoryArchivedWhere ? `${memoryArchivedWhere} AND` : "WHERE"} status = 'archived') AS archived_memories,
        (SELECT count(*)::int FROM memory_items ${memorySoftDeletedWhere ? `${memorySoftDeletedWhere} AND` : "WHERE"} deleted_at IS NOT NULL) AS soft_deleted_memories,
        (SELECT count(*)::int FROM episodic_events ${episodicWhere}) AS episodic_events,
        (SELECT count(*)::int FROM raw_history ${rawWhere}) AS raw_history_items,
        (SELECT count(*)::int FROM memory_relationships ${relationshipWhere}) AS memory_relationships,
        (SELECT count(*)::int ${jobs} IN ('queued', 'running')) AS open_consolidation_jobs,
        (SELECT count(*)::int ${jobs} = 'completed') AS completed_consolidation_jobs,
        (SELECT count(*)::int ${jobs} = 'failed') AS failed_consolidation_jobs
    `,
      values
    );
    return result.rows[0];
  }

  async purgeDeleted(olderThanHours = 72): Promise<number> {
    return purgeDeletedMemories(this.pool, olderThanHours);
  }
}

export async function purgeDeletedMemories(pool: import("pg").Pool, olderThanHours = 72): Promise<number> {
  const hours = Math.max(1, Math.floor(olderThanHours));
  const result = await pool.query(
    `DELETE FROM memory_items
     WHERE deleted_at IS NOT NULL
       AND deleted_at < NOW() - ($1 * INTERVAL '1 hour')`,
    [hours]
  );
  return result.rowCount ?? 0;
}
