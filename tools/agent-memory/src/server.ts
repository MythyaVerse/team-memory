import { CatalogRemovalRefusal, holdsSecret } from "./catalog-changes";
import { createDistillModel, type DistillModel } from "./distill-model";
import {
  answerQuestion as answerConversationQuestion,
  ConversationAnswerError,
  ConversationEmbeddingError,
  ConversationExtractionError,
  conversationAnswerSchema,
  conversationIngestSchema,
  ingestConversation
} from "./conversations";
import { STATUS_CODES } from "node:http";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { MAX_ANCHORS, MAX_ANCHOR_CHARS, normalizeAnchors } from "./anchors";
import type { AppConfig, GrantConfig, UserApiKeyConfig } from "./config";
import { DEFAULT_COMPANY_WRITE_ROLES, DEFAULT_REQUEST_TIMEOUT_MS, grantsNothing, parseGrants, PLACEHOLDER_SECRET_PREFIX } from "./config";
import {
  CredentialStore,
  USER_ID_MAX_LENGTH,
  USER_ID_PATTERN,
  generateApiKey,
  secretsEqual,
  toView,
  type UserCredentialView
} from "./credentials";
import { parseConsolidationRequest } from "./consolidation";
import { CONTEXT_PACKET_INTENTS, buildContextPacket } from "./context-packet";
import type { AppClients } from "./db";
import { watchRecallQuality, qualitySource } from "./recall-quality";
import { feedbackBody, invalidFields, parseClientReport, recordClientReport, recordFeedback } from "./quality-feedback";
import {
  clientDomainsSchema,
  CLIENT_EDIT_REFUSAL,
  clientPatchAudit,
  AssistantRateError,
  plainVersion,
  RegistryInputError,
  checkRepoName,
  CLIENT_KINDS,
  CLIENT_STAGES,
  catalogRefusalOf
} from "./shared";
import { ClientInUseError, ClientNotRegisteredError, MemoryRepository, PersonalProjectRenameError } from "./repository";
import {
  STRUCTURED_INTENTS,
  executeStructuredQuery,
  routeMemoryQuery,
  structuredFilterSummary,
  type RecallMode,
  type StructuredParams
} from "./structured";
import { PACKAGE_VERSION } from "./version";
import {
  MANAGED_NAMESPACES,
  MAX_TAGS,
  TAG_NAMESPACES,
  TAG_SLUG,
  backfillDerivedTags,
  createTag,
  dedupeTags,
  listTags,
  resolveWriteTags,
  setTagStatus,
  withTags
} from "./memory-tags";
import { latestMemoryHealth } from "./memory-health";
import { parseReportDays, qualityReport } from "./quality-report";
import { UNAUTHENTICATED_TENANT } from "./quality-retention";
import {
  MISFILE_STATES,
  dismissMisfileFlag,
  listMisfileFlags,
  moveMisfileFlag,
  undoMisfileFlag,
  type FlagOutcome,
  type MisfileState
} from "./memory-misfiled";

function noteReply(res: Response, body: unknown): void {
  if (!body || typeof body !== "object") return;
  const { code, field } = body as { code?: unknown; field?: unknown };
  if (typeof code === "string") res.locals.replyCode = code;
  if (typeof field === "string") res.locals.replyField = field;
}

function writeRawAnswer(req: Request, res: Response, status: number, body: Record<string, unknown>, headers: Record<string, string> = {}): void {
  const socket = req.socket;
  if (res.locals.cutStatus !== undefined || !socket || socket.destroyed) return;
  res.locals.cutStatus = status;
  noteReply(res, body);
  if (res.headersSent || !socket.writable) return;
  const text = JSON.stringify(body);
  const extra = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join("");
  socket.write(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}\r\nConnection: close\r\n${extra}`
    + `Content-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
}

function cutRequest(req: Request, res: Response, code: string): void {
  if (!req.socket || req.socket.destroyed) return;
  writeRawAnswer(req, res, 408, { error: "The request took too long to arrive", code });
  req.socket.destroy();
}

type ArrivalLimit = { extendTo(limitMs: number, code: string): void };

function limitArrival(req: Request, res: Response, limitMs: number, code: string): ArrivalLimit {
  const none: ArrivalLimit = { extendTo: () => undefined };
  if (!(limitMs > 0) || req.complete) return none;
  const startedAt = Date.now();
  const socket = req.socket;
  let timer: NodeJS.Timeout | undefined;
  let ended = false;
  const done = () => {
    ended = true;
    clearTimeout(timer);
    req.off("end", done);
    socket.off("close", done);
  };
  const arm = (ms: number, reason: string) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      done();
      if (!req.complete) cutRequest(req, res, reason);
    }, Math.max(0, startedAt + ms - Date.now()));
    timer.unref();
  };
  arm(limitMs, code);
  req.once("end", done);
  socket.once("close", done);
  return {
    extendTo(ms: number, reason: string) {
      if (!ended && ms > 0) arm(ms, reason);
    }
  };
}

export function configureHttpServer(server: import("node:http").Server, config: AppConfig): void {
  server.requestTimeout = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
}

const SERVER_VERSION: string = PACKAGE_VERSION;
export const MIN_CLIENT_VERSION = "0.4.21";

const ENFORCE_MIN_CLIENT = String(process.env.MEMORY_ENFORCE_MIN_CLIENT ?? "true").toLowerCase() !== "false";

export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

const memoryType = z.enum(["episodic", "semantic", "procedural"]);
const scopeLevel = z.enum(["company", "client", "project", "session", "private", "personal"]);
const readLevel = z.enum(["project", "client", "company", "private", "personal"]);
const recallMode = z.enum(["structured", "semantic", "hybrid"]);
const structuredIntent = z.enum(STRUCTURED_INTENTS);
const contextPacketIntent = z.enum(CONTEXT_PACKET_INTENTS);
const metadata = z.record(z.string(), z.unknown()).default({});
const embedding = z.array(z.number()).optional();
const projectId = z.string().trim().min(1);
const highImportance = 0.75;

const scopeSchema = z.object({
  tenantId: z.string().optional(),
  userId: z.string().optional(),
  projectId,
  actorRole: z.string().optional(),
  adminPrivateAccess: z
    .union([z.boolean(), z.enum(["true", "false"])])
    .optional()
    .transform((v) => v === true || v === "true")
});

const memoryItemSchema = z.object({
  tenantId: z.string().optional(),
  userId: z.string().min(1).optional(),
  projectId,
  clientId: z.string().trim().min(1).optional(),
  scopeLevel: scopeLevel.optional(),
  agentId: z.string().optional(),
  memoryType,
  content: z.string().min(1),
  summary: z.string().optional(),
  source: z.string().optional(),
  importance: z.number().min(0).max(1).optional(),
  confidence: z.number().min(0).max(1).optional(),
  expiresAt: z.string().datetime().optional(),
  effectiveDate: z.string().datetime().optional(),
  metadata,
  embedding,
  embeddingModel: z.string().optional()
});

const episodicEventSchema = z.object({
  tenantId: z.string().optional(),
  userId: z.string().min(1).optional(),
  projectId,
  clientId: z.string().trim().min(1).optional(),
  scopeLevel: scopeLevel.optional(),
  eventTime: z.string().datetime().optional(),
  actor: z.string().min(1),
  action: z.string().min(1),
  context: z.string().optional(),
  outcome: z.string().optional(),
  importance: z.number().min(0).max(1).optional(),
  confidence: z.number().min(0).max(1).optional(),
  metadata,
  embedding,
  embeddingModel: z.string().optional()
});

const searchSchemaBase = z.object({
  tenantId: z.string().optional(),
  userId: z.string().optional(),
  projectId: projectId.optional(),
  clientId: z.string().trim().min(1).optional(),
  readLevel: readLevel.default("project"),
  actorRole: z.string().optional(),
  agentId: z.string().optional(),
  sessionId: z.string().optional(),
  memoryTypes: z.array(memoryType).optional(),
  query: z.string().optional(),
  embedding,
  metadataContains: z.record(z.string(), z.unknown()).optional(),
  minImportance: z.number().min(0).max(1).optional(),
  boostWeight: z.number().min(0).max(1).default(1),
  excludeNoise: z.boolean().default(false),
  rerank: z.boolean().default(false),
  noTouch: z.boolean().default(false),
  anchors: z.array(z.string().max(MAX_ANCHOR_CHARS)).max(MAX_ANCHORS).transform(normalizeAnchors).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  mode: recallMode.optional(),
  intent: structuredIntent.optional(),
  params: z.record(z.string(), z.unknown()).optional(),
  adminPrivateAccess: z.boolean().optional(),
  privateOwner: z.string().trim().min(1).optional(),
  tags: z.array(z.string().max(200)).max(MAX_TAGS).optional()
});

function requireProjectIdForProjectReads(
  value: { params?: Record<string, unknown>; readLevel?: string; projectId?: string; clientId?: string },
  ctx: z.RefinementCtx
) {
  checkProjectRead(value, ctx, false);
}

function requireProjectOrClientForReads(
  value: { params?: Record<string, unknown>; readLevel?: string; projectId?: string; clientId?: string },
  ctx: z.RefinementCtx
) {
  checkProjectRead(value, ctx, true);
}

function checkProjectRead(
  value: { params?: Record<string, unknown>; readLevel?: string; projectId?: string; clientId?: string },
  ctx: z.RefinementCtx,
  clientWithoutProject: boolean
) {
  const effectiveReadLevel = value.readLevel === "personal" ? "personal" : value.params?.scope === "company" ? "company" : value.readLevel;
  if (effectiveReadLevel === "project" && !value.projectId && !(clientWithoutProject && value.clientId)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["projectId"],
      message: "projectId is required when readLevel is project"
    });
  }
  if (effectiveReadLevel === "client" && !value.clientId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["clientId"],
      message: "clientId is required when readLevel is client"
    });
  }
}

const searchSchema = searchSchemaBase.superRefine(requireProjectOrClientForReads);

const contextPacketSchema = searchSchemaBase.extend({
  contextIntent: contextPacketIntent.default("generic"),
  contextBudgetChars: z.number().int().min(500).max(30_000).optional(),
  maxItems: z.number().int().min(1).max(50).optional(),
  maxItemChars: z.number().int().min(120).max(4_000).optional()
}).superRefine(requireProjectIdForProjectReads);

const promoteCandidatesSchema = z.object({
  tenantId: z.string().optional(),
  projectId,
  minRetrievals: z.coerce.number().int().min(1).max(1000).optional(),
  days: z.coerce.number().int().min(1).max(365).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional()
});

const memoryWriteSchema = memoryItemSchema.extend({
  projectId: projectId.optional().transform((value) => value ?? ""),
  supersedes: z.array(z.string().uuid()).max(5).optional(),
  actorRole: z.string().optional(),
  confidenceRationale: z.string().trim().min(1).max(1_000).optional(),
  humanAssertion: z.boolean().optional(),
  tags: z.array(z.string().max(200)).max(MAX_TAGS * 5).optional().transform((tags) => (tags ? dedupeTags(tags) : undefined))
    .refine((tags) => !tags || tags.length <= MAX_TAGS, { message: `at most ${MAX_TAGS} tags` }),
  aboutProject: z.string().optional().transform((value) => value?.trim() || undefined)
    .refine((value) => value === undefined || (value.length <= 200 && ABOUT_PROJECT_ID.test(value) &&
      !value.startsWith("personal/") && !value.startsWith("clients/")),
    { message: "aboutProject must be a project id of 1 to 200 characters from letters, digits and . _ : / + -, outside personal/ and clients/" })
}).superRefine((value, ctx) => {
  if (value.scopeLevel === "client" && value.clientId && !value.projectId) return;
  requireProjectForWrite(value, ctx);
});

const ABOUT_PROJECT_ID = /^[A-Za-z0-9._:/+-]+$/;

async function projectKnownInTenant(pool: Pick<AppClients["pool"], "query">, tenantId: string, project: string): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM registered_projects WHERE tenant_id = $1 AND project_id = $2)
         OR EXISTS (SELECT 1 FROM project_clients WHERE tenant_id = $1 AND project_id = $2)
         OR EXISTS (SELECT 1 FROM product_projects WHERE tenant_id = $1 AND project_id = $2)
         OR EXISTS (SELECT 1 FROM memory_items WHERE tenant_id = $1 AND project_id = $2) AS known`,
    [tenantId, project]
  );
  return rows[0]?.known === true;
}

const memoryPatchSchema = memoryItemSchema.partial().extend({
  projectId,
  status: z.enum(["active", "superseded", "deleted", "expired"]).optional(),
  actorRole: z.string().optional(),
  confidenceRationale: z.string().trim().min(1).max(1_000).optional(),
  humanAssertion: z.boolean().optional()
});

const memoryPromotionSchema = z.object({
  tenantId: z.string().optional(),
  userId: z.string().optional(),
  projectId,
  actorRole: z.string().optional(),
  source: z.string().optional(),
  confidenceRationale: z.string().trim().min(1).max(1_000),
  humanAssertion: z.boolean().optional(),
  deidentified: z.boolean().optional(),
  metadata
});

const episodicEventWriteSchema = episodicEventSchema.extend({
  projectId: projectId.optional().transform((value) => value ?? ""),
  actorRole: z.string().optional()
}).superRefine(requireProjectForWrite);

function requireProjectForWrite(value: { scopeLevel?: string; projectId: string }, ctx: z.RefinementCtx): void {
  if (value.scopeLevel !== "personal" && !value.projectId) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["projectId"], message: "projectId is required for non-personal writes" });
  }
}

const memoryReadScopeSchema = scopeSchema.extend({ projectId: projectId.optional().transform((value) => value ?? "") });

function byIdProjectAllowed(auth: AuthAccess | undefined, projectId: string | undefined, write = false): boolean {
  const client = projectId?.startsWith("clients/") ? projectId.slice("clients/".length) : undefined;
  if (client !== undefined) return client !== "" && grantsAllow(auth, { scope: "client", target: client, write });
  return grantsAllow(auth, { scope: "project", target: projectId, write });
}

function rowGrants(auth: AuthAccess | undefined, write = false) {
  return {
    client: (clientId: string) => grantsAllow(auth, { scope: "client", target: clientId, write }),
    project: (projectId: string) => byIdProjectAllowed(auth, projectId, write)
  };
}

function memoryReadScope(raw: unknown, res: Response, config: AppConfig) {
  const parsed = memoryReadScopeSchema.parse(raw);
  return {
    ...parsed,
    projectId: byIdProjectAllowed(res.locals.auth, parsed.projectId) ? parsed.projectId : "",
    actorUserId: actorUserId(res),
    canCompanyRead: requestCanCompanyAccess(parsed.actorRole, res, config),
    grants: rowGrants(res.locals.auth)
  };
}

const relationshipSchema = z
  .object({
    tenantId: z.string().optional(),
    projectId,
    sourceMemoryId: z.string().uuid(),
    targetMemoryId: z.string().uuid(),
    relationshipType: z.string().min(1).max(64),
    confidence: z.number().min(0).max(1).optional(),
    metadata
  })
  .refine((value) => value.sourceMemoryId !== value.targetMemoryId, {
    message: "sourceMemoryId and targetMemoryId must differ"
  });

const relationshipDirection = z.enum(["outgoing", "incoming", "both"]);

function applyCredentialTenant(req: Request, res: Response, auth: AuthAccess): boolean {
  const pinned = auth.tenantId?.trim();
  if (!pinned) return true;

  const container = req.method === "GET" || req.method === "DELETE"
    ? (req.query as Record<string, unknown>)
    : (req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : undefined);
  if (!container) return true;

  const asserted = typeof container.tenantId === "string" ? container.tenantId.trim() : "";
  const assertedSnake = typeof container.tenant_id === "string" ? container.tenant_id.trim() : "";
  for (const value of [asserted, assertedSnake]) {
    if (value && value !== pinned) {
      res.status(403).json({
        error: `This credential is scoped to tenant "${pinned}" and cannot act on tenant "${value}"`
      });
      return false;
    }
  }

  container.tenantId = pinned;
  delete container.tenant_id;
  return true;
}

function actorUserId(res: Response): string | undefined {
  const auth = res.locals.auth as AuthAccess | undefined;
  return auth?.userId?.trim() || undefined;
}

function personalMemoryScope(raw: unknown, res: Response) {
  const actor = actorUserId(res);
  if (!actor) {
    res.status(403).json({ error: "A personal memory requires an identified caller; use a user-scoped API key" });
    return null;
  }
  const { tenantId } = z.object({ tenantId: z.string().optional() }).parse(raw);
  return { tenantId, userId: actor, actorUserId: actor, projectId: `personal/${actor}` };
}

function resolvePrivateAccess(requested: boolean | undefined, res: Response): boolean | null {
  if (!requested) return false;
  if (res.locals.hasAdminKey !== true) {
    res.status(403).json({
      error: "adminPrivateAccess requires the root admin key",
      detail:
        "Private memories are readable only by their owner. Administrative access to them is " +
        "deliberately limited to the root credential and is recorded in the admin audit log."
    });
    return null;
  }
  return true;
}

function resolveClientRead<T extends { readLevel?: string; projectId?: string; clientId?: string; sessionId?: string; params?: Record<string, unknown> }>(body: T): T {
  if (body.projectId || !body.clientId || (body.readLevel ?? "project") !== "project" || body.params?.scope === "company") return body;
  return { ...body, readLevel: "client", sessionId: undefined };
}

function rankedModeForTags(body: { tags?: string[]; mode?: RecallMode }, mode: RecallMode, res: Response): RecallMode | null {
  if (!body.tags?.length || mode !== "structured") return mode;
  if (body.mode === "structured") {
    res.status(400).json({ error: "A tag filter works with semantic or hybrid mode, not structured", code: "tags_need_ranked_mode" });
    return null;
  }
  return "hybrid";
}

function readNeed(body: { readLevel?: string; projectId?: string; clientId?: string; params?: Record<string, unknown> }) {
  const level = body.params?.scope === "company" ? "company" : body.readLevel ?? "project";
  if (level === "company") return { scope: "company" as const };
  if (level === "client") return { scope: "client" as const, target: body.clientId };
  return { scope: "project" as const, target: body.projectId };
}

function authorizeRead<
  T extends {
    readLevel?: string;
    projectId?: string;
    clientId?: string;
    params?: Record<string, unknown>;
    adminPrivateAccess?: boolean;
  }
>(
  body: T,
  res: Response
): (T & { actorUserId?: string; privilegedPrivateAccess?: boolean }) | null {
  const auth = res.locals.auth as AuthAccess | undefined;
  const need = readNeed(body);
  if (body.readLevel !== "personal" && !grantsAllow(auth, need)) {
    res.status(403).json({
      error: need.target
        ? `This credential has no read grant for ${need.scope} "${need.target}"`
        : `This credential has no read grant for ${need.scope} scope`
    });
    return null;
  }

  const privileged = resolvePrivateAccess(body.adminPrivateAccess, res);
  if (privileged === null) return null;
  if (body.readLevel === "private" && !actorUserId(res) && !privileged) {
    res.status(403).json({ error: "Private reads require an identified caller or explicit root adminPrivateAccess" });
    return null;
  }

  return {
    ...body,
    ...(body.readLevel === "personal" ? { projectId: undefined, sessionId: undefined } : {}),
    ...(!body.projectId?.trim() || !byIdProjectAllowed(auth, body.projectId) ? { sessionId: undefined } : {}),
    actorUserId: actorUserId(res),
    privilegedPrivateAccess: privileged
  };
}

function authorizeWrite(
  body: { scopeLevel?: string; userId?: string; projectId?: string; clientId?: string },
  res: Response
): { userId?: string } | null {
  const auth = res.locals.auth as AuthAccess | undefined;
  const level = body.scopeLevel ?? "project";

  if (level !== "personal" && body.projectId?.startsWith("personal/")) {
    res.status(400).json({ error: "The personal/ project namespace is reserved for personal memories" });
    return null;
  }
  if (body.projectId?.startsWith("clients/") && !(level === "client" && body.clientId && body.projectId === `clients/${body.clientId}`)) {
    res.status(400).json({ error: "The clients/ project namespace is reserved for client memories of that client" });
    return null;
  }

  if (level === "personal") {
    const actor = actorUserId(res);
    if (!actor) {
      res.status(403).json({ error: "A personal memory requires an identified caller; use a user-scoped API key" });
      return null;
    }
    body.projectId = `personal/${actor}`;
    body.clientId = undefined;
    return { userId: actor };
  }

  if (level === "client" && !body.clientId) {
    res.status(400).json({
      error:
        'scopeLevel "client" needs a clientId, and this repo is not filed under a client. ' +
        "File it with: agent-memory-init --list-clients, then agent-memory-init --client <id>. " +
        "Until then write at project scope.",
      code: "CLIENT_SCOPE_UNFILED"
    });
    return null;
  }
  const need = level === "company"
    ? { scope: "company" as const, write: true }
    : level === "client"
      ? { scope: "client" as const, target: body.clientId, write: true }
      : { scope: "project" as const, target: body.projectId, write: true };
  if (!grantsAllow(auth, need)) {
    res.status(403).json({
      error: need.target
        ? `This credential has no write grant for ${need.scope} "${need.target}"`
        : `This credential has no write grant for ${need.scope} scope`
    });
    return null;
  }
  if (level === "client" && !body.projectId) body.projectId = `clients/${body.clientId}`;

  if (level !== "private") return { userId: body.userId };

  const actor = actorUserId(res);
  if (!actor) {
    res.status(403).json({ error: "A private memory requires an identified caller; use a user-scoped API key" });
    return null;
  }
  if (body.userId && body.userId.trim() !== actor) {
    res.status(403).json({ error: "A private memory can only be filed under the authenticated caller" });
    return null;
  }
  return { userId: actor };
}

function asyncRoute(handler: (req: Request, res: Response, next: NextFunction) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res, next).catch(next);
  };
}

function clientVersionOf(req: Request): string | undefined {
  const value = req.header("X-Memory-Client-Version");
  return value && value.trim() ? value.trim().slice(0, 32) : undefined;
}

function synapseVersionOf(req: Request): string | undefined {
  return plainVersion(req.header("X-Synapse-Version")?.trim()) ?? undefined;
}

const MACHINE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_SHAPE = MACHINE_ID_PATTERN;

function machineIdOf(req: Request): string | null {
  const value = req.header("X-Memory-Machine-Id")?.trim();
  return value && MACHINE_ID_PATTERN.test(value) ? value.toLowerCase() : null;
}

function requestScope(req: Request): { tenantId?: string; userId?: string; projectId?: string } {
  const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
  const query = req.query as Record<string, unknown>;
  const request = body.request && typeof body.request === "object" ? (body.request as Record<string, unknown>) : {};
  const source = req.method === "GET" || req.method === "DELETE" ? query : body;
  const tenantId = source.tenantId ?? source.tenant_id ?? request.tenantId ?? request.tenant_id;
  const userId = source.userId ?? source.user_id ?? request.userId ?? request.user_id;
  const projectId = source.projectId ?? source.project_id ?? request.projectId ?? request.project_id;
  return {
    tenantId: typeof tenantId === "string" && tenantId.trim() ? tenantId.trim() : undefined,
    userId: typeof userId === "string" && userId.trim() ? userId.trim() : undefined,
    projectId: typeof projectId === "string" && projectId.trim() ? projectId.trim() : undefined
  };
}

export type AuthAccess = {
  kind: "admin" | "project" | "user";
  userId?: string;
  tenantId?: string;
  role?: string;
  fullAccess?: boolean;
  projectIds?: string[];
  grants?: GrantConfig[];
};

type UserKeyCheck = {
  auth?: AuthAccess;
  failure?: "missing-project" | "project-forbidden" | "tenant-forbidden";
  pinnedTenant?: string;
};

export function grantsAllow(
  auth: AuthAccess | undefined,
  need: { scope: "company" | "client" | "project"; target?: string; write?: boolean }
): boolean {
  if (!auth) return true;
  if (auth.fullAccess === true) return true;

  if (auth.grants === undefined && auth.projectIds === undefined) return true;
  const grants = auth.grants ?? [];
  const legacyProjects = auth.projectIds ?? [];

  const rank = { read: 1, write: 2, admin: 3 } as const;
  const required = need.write ? rank.write : rank.read;

  for (const grant of grants) {
    if (rank[grant.access] < required) continue;
    if (grant.scope === "company") return true;
    if (grant.scope !== need.scope) continue;
    if (!need.target || grant.target === need.target) return true;
  }

  if (need.scope === "project" && need.target && legacyProjects.includes(need.target)) return true;

  return false;
}

function projectKeyFor(config: AppConfig, apiKey: string | undefined, scope: { tenantId?: string; projectId?: string }) {
  if (!apiKey || !scope.projectId) return undefined;
  const requestedTenant = scope.tenantId?.trim();
  return (config.projectApiKeys ?? []).find((entry) => {
    if (!secretsEqual(entry.apiKey, apiKey)) return false;
    if (entry.projectId !== scope.projectId) return false;
    return !entry.tenantId || !requestedTenant || entry.tenantId === requestedTenant;
  });
}

const SCOPE_FREE_PATHS = new Set(["/v1/clients", "/v1/quality/client-report"]);
const PERSONAL_CONVERSATION_PATHS = new Set(["/v1/conversations", "/v1/answer"]);
const isScopeFreePath = (path: string): boolean => SCOPE_FREE_PATHS.has(path);
const isTagBackfillAdminPath = (path: string, method: string): boolean => method === "POST"
  && path === "/v1/admin/memory-tags/backfill";
const isMemoryHealthAdminPath = (path: string, method: string): boolean => method === "GET" && path === "/v1/admin/memory-health";
const isQualityReportAdminPath = (path: string, method: string): boolean => method === "GET" && path === "/v1/admin/quality-report";
const MISFILE_ACTION_PATH = /^\/v1\/admin\/memory-misfiled\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/(move|dismiss|undo)$/i;
const isMemoryMisfiledAdminPath = (path: string, method: string): boolean =>
  (method === "GET" && path === "/v1/admin/memory-misfiled") || (method === "POST" && MISFILE_ACTION_PATH.test(path));
const CLIENT_ITEM_PATH = /^\/v1\/admin\/clients\/[^/]+$/;
const CLIENT_EDIT_PATH = /^\/v1\/admin\/clients\/[^/]+\/(rename|archive)$/;

function isProductPath(path: string, method: string): boolean {
  const normalized = path.toLowerCase().replace(/\/$/, "");
  return normalized === "/v1/me" || ((method === "PATCH" || method === "DELETE") && CLIENT_ITEM_PATH.test(normalized))
    || (method === "POST" && CLIENT_EDIT_PATH.test(normalized))
    || (normalized === "/v1/tags" && ["GET", "HEAD", "POST"].includes(method))
    || (method === "PATCH" && /^\/v1\/tags\/[^/]+\/[^/]+$/.test(normalized));
}

function projectAllowed(entry: UserApiKeyConfig, projectId?: string, allowWithoutProject = false): UserKeyCheck {
  const base: AuthAccess = {
    kind: "user",
    userId: entry.userId,
    tenantId: entry.tenantId,
    role: entry.role,
    projectIds: entry.projectIds,
    grants: entry.grants
  };
  if (entry.fullAccess === true) {
    return { auth: { ...base, fullAccess: true } };
  }
  if (!projectId) {
    if (allowWithoutProject) return { auth: { ...base, fullAccess: false } };
    return { failure: "missing-project" };
  }
  if (entry.projectIds?.length ? !entry.projectIds.includes(projectId) : grantsNothing(entry)) return { failure: "project-forbidden" };
  return { auth: { ...base, fullAccess: false } };
}

function userKeyAllows(
  userApiKeys: UserApiKeyConfig[],
  apiKey: string | undefined,
  scope: { tenantId?: string; userId?: string; projectId?: string },
  allowWithoutProject = false
): UserKeyCheck {
  if (!apiKey) return {};
  const requestedTenant = scope.tenantId?.trim();
  for (const entry of userApiKeys) {
    if (!secretsEqual(entry.apiKey, apiKey)) continue;
    if (entry.tenantId && requestedTenant && entry.tenantId !== requestedTenant) {
      return { failure: "tenant-forbidden", pinnedTenant: entry.tenantId };
    }
    return projectAllowed(entry, scope.projectId, allowWithoutProject);
  }
  return {};
}

function roleListAllows(
  roles: string[],
  actorRole: string | undefined,
  auth?: Pick<AuthAccess, "kind" | "role">
): boolean {
  const normalized = roles.map((role) => role.trim().toLowerCase());
  const wildcard = normalized.includes("*");
  if (auth?.kind === "user" && wildcard) return true;
  const role = auth ? (auth.kind === "user" ? auth.role : undefined) : actorRole;
  const normalizedRole = role?.trim().toLowerCase();
  if (!normalizedRole) return false;
  return wildcard || normalized.includes(normalizedRole);
}

export function canCompanyAccess(
  actorRole: string | undefined,
  hasAdminKey: boolean,
  config: Pick<AppConfig, "companyReadRoles">,
  auth?: Pick<AuthAccess, "kind" | "role" | "fullAccess" | "grants" | "projectIds">
): boolean {
  if (hasAdminKey) return true;
  if (auth?.fullAccess === true) return true;
  if (!roleListAllows(config.companyReadRoles ?? [], actorRole, auth)) return false;
  if (auth?.kind === "user" && (config.companyReadRoles ?? []).some((role) => role.trim() === "*")) {
    return grantsAllow(auth, { scope: "company" });
  }
  return true;
}

export function canCompanyWrite(
  actorRole: string | undefined,
  hasAdminKey: boolean,
  config: Partial<Pick<AppConfig, "companyWriteRoles">>,
  auth?: Pick<AuthAccess, "kind" | "role" | "fullAccess">
): boolean {
  if (hasAdminKey) return true;
  if (auth?.fullAccess === true) return true;
  return roleListAllows(config.companyWriteRoles ?? DEFAULT_COMPANY_WRITE_ROLES, actorRole, auth);
}

function requestCanCompanyAccess(actorRole: string | undefined, res: Response, config: Pick<AppConfig, "companyReadRoles">): boolean {
  return canCompanyAccess(actorRole, res.locals.hasAdminKey === true, config, res.locals.auth as AuthAccess | undefined);
}

function requestCanCompanyWrite(actorRole: string | undefined, res: Response, config: Partial<Pick<AppConfig, "companyWriteRoles">>): boolean {
  return canCompanyWrite(actorRole, res.locals.hasAdminKey === true, config, res.locals.auth as AuthAccess | undefined);
}

export function requiresCompanyAccess(input: { readLevel?: string; params?: Record<string, unknown> }): boolean {
  return input.readLevel !== "personal" && (input.readLevel === "company" || input.params?.scope === "company");
}

function isCompanyMemory(memory: Record<string, unknown> | null | undefined): boolean {
  return String(memory?.scope_level ?? memory?.scopeLevel ?? "") === "company";
}

function hybridParams(routed: StructuredParams, explicit: Record<string, unknown> | undefined): StructuredParams {
  return { ...routed, entity: routeMemoryQuery({ params: explicit }).params.entity };
}

function emptyTimelineFallsBack(
  body: { mode?: RecallMode; intent?: string; embedding?: number[] },
  routed: { mode: RecallMode; intent?: string },
  config: Pick<AppConfig, "embedding">,
  answer: Record<string, unknown>
): boolean {
  if (config.embedding || body.embedding) return false;
  if (body.mode === "structured" || body.intent || routed.intent !== "timeline") return false;
  const rows = answer.rows;
  return Array.isArray(rows) && rows.length === 0;
}

async function runRecallQuery(
  body: z.infer<typeof searchSchema>,
  repo: MemoryRepository,
  clients: AppClients,
  clientVersion?: string,
  synapseVersion?: string,
  config?: Pick<AppConfig, "embedding">
): Promise<Record<string, unknown>> {
  const routed = routeMemoryQuery(body);
  const asked: RecallMode = body.mode ?? routed.mode;
  const mode: RecallMode = body.tags?.length && asked === "structured" ? "hybrid" : asked;
  const intent = body.intent ?? routed.intent;
  const params = routed.params;

  if (mode === "structured") {
    if (!intent) throw new Error("Structured recall requires an intent");
    const answer = await executeStructuredQuery(clients.pool, { ...body, readLevel: params.scope ?? body.readLevel, intent, params });
    if (config && emptyTimelineFallsBack(body, routed, config, answer)) {
      return rankedRecall({ ...body, mode: "hybrid" }, repo, routed, clientVersion, synapseVersion);
    }
    return answer;
  }

  return rankedRecall(body, repo, routed, clientVersion, synapseVersion);
}

async function rankedRecall(
  body: z.infer<typeof searchSchema>,
  repo: MemoryRepository,
  routed: ReturnType<typeof routeMemoryQuery>,
  clientVersion?: string,
  synapseVersion?: string
): Promise<Record<string, unknown>> {
  const mode: RecallMode = body.mode ?? routed.mode;
  const intent = body.intent ?? routed.intent;
  const params = routed.params;
  const structuredParams = mode === "hybrid" ? hybridParams(params, body.params) : undefined;
  const recalled = await repo.recall({
    ...body,
    clientVersion,
    synapseVersion,
    mode,
    intent,
    structuredParams,
    memoryTypes: body.memoryTypes ?? (structuredParams?.type ? [structuredParams.type] : undefined)
  });
  return {
    ...recalled,
    mode,
    intent: intent ?? null,
    params,
    filter: mode === "hybrid" ? structuredFilterSummary(structuredParams) : null,
    routing: { reason: routed.reason }
  };
}

type MemoryWritePayload = z.infer<typeof memoryWriteSchema>;
type MemoryPatchPayload = z.infer<typeof memoryPatchSchema>;

export function normalizeMemoryWriteProvenance(input: MemoryWritePayload): {
  ok: boolean;
  issues: string[];
  payload?: Omit<MemoryWritePayload, "actorRole" | "confidenceRationale" | "humanAssertion">;
} {
  const source = input.source?.trim();
  const confidenceRationale =
    input.confidenceRationale?.trim() ||
    (typeof input.metadata.confidence_rationale === "string" ? input.metadata.confidence_rationale.trim() : "") ||
    (typeof input.metadata.confidenceRationale === "string" ? input.metadata.confidenceRationale.trim() : "");
  const humanAssertion = input.humanAssertion === true || input.metadata.human_assertion === true || input.metadata.humanAssertion === true;
  const importance = typeof input.importance === "number" ? input.importance : 0.5;
  const issues: string[] = [];

  if (!confidenceRationale) {
    issues.push("confidenceRationale is required so auditors can understand why the confidence score is defensible");
  }

  if (!source && !humanAssertion) {
    issues.push(
      importance >= highImportance
        ? "high-importance memory writes require source evidence unless explicitly marked as a human assertion"
        : "memory writes require source evidence unless explicitly marked as a human assertion"
    );
  }

  if (issues.length) return { ok: false, issues };

  const provenanceWarning = !source && humanAssertion ? "human assertion without source evidence" : undefined;
  const metadataWithProvenance: Record<string, unknown> = {
    ...input.metadata,
    confidence_rationale: confidenceRationale,
    human_assertion: humanAssertion,
    provenance: {
      source: source || null,
      confidenceRationale,
      humanAssertion,
      warning: provenanceWarning
    }
  };
  if (provenanceWarning) metadataWithProvenance.provenance_warning = provenanceWarning;

  const { actorRole: _actorRole, confidenceRationale: _confidenceRationale, humanAssertion: _humanAssertion, ...payload } = input;
  return {
    ok: true,
    issues: [],
    payload: {
      ...payload,
      source,
      metadata: metadataWithProvenance
    }
  };
}

const provenancePatchFields = new Set([
  "agentId",
  "content",
  "summary",
  "source",
  "importance",
  "confidence",
  "expiresAt",
  "effectiveDate",
  "metadata",
  "embedding",
  "embeddingModel",
  "memoryType",
  "scopeLevel"
]);

export function normalizeMemoryPatchProvenance(input: MemoryPatchPayload): {
  ok: boolean;
  issues: string[];
  patch?: Omit<MemoryPatchPayload, "actorRole" | "confidenceRationale" | "humanAssertion" | "tenantId" | "userId" | "projectId">;
} {
  const { actorRole: _actorRole, confidenceRationale: _confidenceRationale, humanAssertion: _humanAssertion, tenantId: _tenantId, userId: _userId, projectId: _projectId, ...patch } = input;
  const touchesProvenancePolicy = Object.keys(patch).some((key) => provenancePatchFields.has(key));
  if (!touchesProvenancePolicy) {
    return { ok: true, issues: [], patch };
  }

  const metadataInput = input.metadata ?? {};
  const source = input.source?.trim();
  const confidenceRationale =
    input.confidenceRationale?.trim() ||
    (typeof metadataInput.confidence_rationale === "string" ? metadataInput.confidence_rationale.trim() : "") ||
    (typeof metadataInput.confidenceRationale === "string" ? metadataInput.confidenceRationale.trim() : "");
  const humanAssertion = input.humanAssertion === true || metadataInput.human_assertion === true || metadataInput.humanAssertion === true;
  const importance = typeof input.importance === "number" ? input.importance : 0.5;
  const issues: string[] = [];

  if (!confidenceRationale) {
    issues.push("confidenceRationale is required for memory updates that change stored memory content, source, confidence, importance, or metadata");
  }

  if (!source && !humanAssertion) {
    issues.push(
      importance >= highImportance
        ? "high-importance memory updates require source evidence unless explicitly marked as a human assertion"
        : "memory updates require source evidence unless explicitly marked as a human assertion"
    );
  }

  if (issues.length) return { ok: false, issues };

  const provenanceWarning = !source && humanAssertion ? "human assertion without source evidence" : undefined;
  const metadataWithProvenance: Record<string, unknown> = {
    ...metadataInput,
    confidence_rationale: confidenceRationale,
    human_assertion: humanAssertion,
    provenance: {
      source: source || null,
      confidenceRationale,
      humanAssertion,
      warning: provenanceWarning
    }
  };
  if (provenanceWarning) metadataWithProvenance.provenance_warning = provenanceWarning;

  return {
    ok: true,
    issues: [],
    patch: {
      ...patch,
      ...(source ? { source } : {}),
      metadata: metadataWithProvenance
    }
  };
}

export function permanentFailureStatus(
  error: unknown
): { status: number; body: Record<string, unknown> } | null {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const type = error && typeof error === "object" ? (error as { type?: string }).type : undefined;

  if (type === "entity.too.large" || /request entity too large/i.test(message)) {
    return {
      status: 413,
      body: {
        error: "Request body is too large",
        detail:
          "The memory API accepts bodies up to 2mb. Split the content, or store a summary and keep the " +
          "detail in the repository.",
        permanent: true
      }
    };
  }

  const pgCode =
    error && typeof error === "object" && "code" in error ? String((error as { code?: string }).code) : "";
  if (pgCode === "23514" || pgCode === "23502" || pgCode === "22001") {
    return {
      status: 400,
      body: {
        error: `This memory does not satisfy the schema and cannot be stored (${pgCode}).`,
        code: "UNSTORABLE_PAYLOAD"
      }
    };
  }

  if (/embedding request failed: 400/i.test(message) || /maximum context length/i.test(message)) {
    return {
      status: 400,
      body: {
        error: "Content is too long to embed",
        detail:
          "The embedding model has a token limit that this content exceeds. Roughly 30,000 characters of " +
          "prose is safe; dense or repetitive text tokenises worse. Store a summary instead.",
        permanent: true
      }
    };
  }

  return null;
}

export function createApp(config: AppConfig, clients: AppClients, options: {
  conversationModel?: DistillModel;
  answerModel?: (modelId: string) => DistillModel;
} = {}): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.use((req: Request, res: Response, next: NextFunction) => {
    watchRecallQuality(clients.pool, req, res, () => ({
      body: req.body, userId: actorUserId(res), clientVersion: clientVersionOf(req),
      synapseVersion: synapseVersionOf(req), machineId: machineIdOf(req)
    }));
    next();
  });
  const repo = new MemoryRepository(clients.pool, clients.redis, config);
  const requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  app.use((req: Request, res: Response, next: NextFunction) => {
    res.locals.arrivalLimit = limitArrival(req, res, requestTimeoutMs, "REQUEST_TIMEOUT");
    next();
  });
  app.use(cors());
  const generalJson = express.json({ limit: "2mb" });
  const conversationJson = express.json({ limit: "4mb" });
  app.use("/v1/conversations", (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "POST") {
      next();
      return;
    }
    conversationJson(req, res, (error?: unknown) => {
      const type = error && typeof error === "object" ? (error as { type?: string }).type : undefined;
      if (type === "entity.too.large") {
        res.status(413).json({ error: "Request body is too large", detail: "A conversation holds at most 200 sessions, 4,000 turns and 4 MB." });
        return;
      }
      if (type === "entity.parse.failed") {
        res.status(400).json({ error: "Request body is not valid JSON" });
        return;
      }
      next(error);
    });
  });
  app.use((req: Request, res: Response, next: NextFunction) => {
    generalJson(req, res, next);
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader("X-Memory-Server-Version", SERVER_VERSION);
    const claimed = req.header("X-Memory-Client-Version");
    if (!claimed || compareVersions(claimed, MIN_CLIENT_VERSION) >= 0) {
      next();
      return;
    }

    res.setHeader("X-Memory-Client-Outdated", "true");
    res.setHeader("X-Memory-Min-Client-Version", MIN_CLIENT_VERSION);
    next();
  });

  const credentials = new CredentialStore({
    secretId: config.runtimeSecretId,
    region: process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION,
    ttlMs: config.credentialTtlMs,
    fallback: config.userApiKeys ?? []
  });

  app.use(asyncRoute(async (req, res, next) => {
    if (req.method === "HEAD") req.method = "GET";
    const projectApiKeys = config.projectApiKeys ?? [];
    const userApiKeys = await credentials.current();
    if (req.path === "/health" || (!config.apiKey && projectApiKeys.length === 0 && userApiKeys.length === 0)) {
      res.locals.hasAdminKey = false;
      next();
      return;
    }
    const apiKey = req.header("x-memory-api-key");
    if (apiKey?.startsWith(PLACEHOLDER_SECRET_PREFIX)) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    if (config.apiKey && apiKey && secretsEqual(config.apiKey, apiKey)) {
      res.locals.hasAdminKey = true;
      res.locals.auth = { kind: "admin", fullAccess: true } satisfies AuthAccess;
      next();
      return;
    }
    const personalRoute = (req.method === "GET" && req.path === "/v1/personal/export") ||
      (req.method === "DELETE" && /^\/v1\/personal\/memories\/[^/]+$/.test(req.path));
    const personalStats = ["GET", "POST"].includes(req.method) && req.path === "/v1/stats" &&
      requestScope(req).projectId?.startsWith("personal/");
    const personalRequest = personalRoute || personalStats || (req.method === "POST" && ((["/v1/search", "/v1/recall", "/v1/context-packet"].includes(req.path) && req.body?.readLevel === "personal") ||
      (["/v1/memories", "/v1/episodic-events"].includes(req.path) && req.body?.scopeLevel === "personal") ||
      PERSONAL_CONVERSATION_PATHS.has(req.path.toLowerCase().replace(/\/$/, ""))));
    const bodyOf = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    const namesClientOnly = typeof bodyOf.clientId === "string" && bodyOf.clientId.trim() !== "" &&
      !(typeof bodyOf.projectId === "string" && bodyOf.projectId.trim() !== "") && bodyOf.project_id === undefined;
    const clientOnlyRequest = req.method === "POST" && namesClientOnly && ((["/v1/search", "/v1/recall"].includes(req.path) && [undefined, "project", "client"].includes(bodyOf.readLevel as string | undefined)) ||
      (req.path === "/v1/memories" && bodyOf.scopeLevel === "client"));
    const memoryRead = (req.method === "GET" && /^\/v1\/memories\/[^/]+(?:\/relationships)?$/.test(req.path)) ||
      (req.method === "PATCH" && /^\/v1\/memories\/[^/]+$/.test(req.path)) ||
      (req.method === "POST" && /^\/v1\/memories\/[^/]+\/(?:get|relationships|feedback)$/.test(req.path));
    const scope = personalRequest || memoryRead ? { tenantId: requestScope(req).tenantId } : requestScope(req);
    const userKey = userKeyAllows(userApiKeys, apiKey, scope, personalRequest || clientOnlyRequest || memoryRead || isScopeFreePath(req.path) || isProductPath(req.path, req.method) || isTagBackfillAdminPath(req.path, req.method) || isMemoryHealthAdminPath(req.path, req.method) || isQualityReportAdminPath(req.path, req.method) || isMemoryMisfiledAdminPath(req.path, req.method));
    if (userKey.auth) {
      res.locals.hasAdminKey = false;
      res.locals.auth = userKey.auth;
      if (!applyCredentialTenant(req, res, userKey.auth)) return;
      next();
      return;
    }
    if (userKey.failure === "tenant-forbidden") {
      res.locals.recognizedTenant = userKey.pinnedTenant;
      res.status(403).json({
        error: `This credential is scoped to tenant "${userKey.pinnedTenant}" and cannot act on the requested tenant`
      });
      return;
    }
    if (userKey.failure === "missing-project") {
      res.status(403).json({ error: "User-scoped API key requires a projectId in the request scope unless fullAccess is enabled" });
      return;
    }
    if (userKey.failure === "project-forbidden") {
      res.status(403).json({ error: "User-scoped API key is not authorized for this projectId" });
      return;
    }

    const personalProjectKey = (personalRoute) && apiKey
      ? projectApiKeys.find((entry) => secretsEqual(entry.apiKey, apiKey)) : undefined;
    if (personalProjectKey) {
      res.locals.hasAdminKey = false;
      res.locals.auth = { kind: "project", fullAccess: false, tenantId: personalProjectKey.tenantId, projectIds: [personalProjectKey.projectId] } satisfies AuthAccess;
      if (!applyCredentialTenant(req, res, res.locals.auth)) return;
      next();
      return;
    }
    const projectKey = projectKeyFor(config, apiKey, personalRequest || memoryRead ? requestScope(req) : scope);
    if (projectKey) {
      res.locals.hasAdminKey = false;
      res.locals.auth = { kind: "project", fullAccess: false, tenantId: projectKey.tenantId, projectIds: [projectKey.projectId] } satisfies AuthAccess;
      if (!applyCredentialTenant(req, res, res.locals.auth)) return;
      next();
      return;
    }
    if (projectApiKeys.length > 0 && !scope.projectId) {
      res.status(403).json({ error: "Project-scoped API key requires a projectId in the request scope" });
      return;
    }
    {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
  }));

  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!ENFORCE_MIN_CLIENT) {
      next();
      return;
    }
    if (req.path === "/health") {
      next();
      return;
    }
    const claimed = req.header("X-Memory-Client-Version");
    if (!claimed || compareVersions(claimed, MIN_CLIENT_VERSION) >= 0) {
      next();
      return;
    }
    res.status(426).json({
      error:
        "client too old. Upgrade: npm i -g <path to your agent-memory-plugin checkout> " +
        "then agent-memory-install. Safe -- refused writes are queued locally and replay, nothing is lost.",
      code: "CLIENT_OUTDATED",
      clientVersion: claimed,
      minClientVersion: MIN_CLIENT_VERSION,
      serverVersion: SERVER_VERSION,
      upgrade: [
        "npm i -g <path to your agent-memory-plugin checkout>",
        "agent-memory-install",
        "agent-memory-doctor"
      ],
      message:
        `This memory client is ${claimed}; the minimum is ${MIN_CLIENT_VERSION}. ` +
        "Upgrading is safe and expected -- run: npm i -g <path to your agent-memory-plugin checkout> " +
        "then agent-memory-install. Writes refused while outdated are queued locally and " +
        "replay automatically once the upgrade is done, so nothing is lost."
    });
  });

  async function mayEditCatalog(req: Request, res: Response, tenantId: string): Promise<boolean> {
    if (await callerIsOwnerOrAdmin(res, tenantId)) return true;
    return false;
  }

  async function catalogActor(req: Request, res: Response, tenantId: string) {
    return { userId: actorName(res), canRemove: await callerIsOwnerOrAdmin(res, tenantId) };
  }

  app.post("/v1/admin/memory-tags/backfill", asyncRoute(async (req, res) => {
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    if (!await callerIsOwnerOrRoot(res, tenantId)) { res.status(403).json({ error: "Tag backfill requires an owner" }); return; }
    const body = z.object({ apply: z.boolean().optional(), projectId: z.string().trim().min(1).max(200).optional() }).passthrough().parse(req.body ?? {});
    const result = await backfillDerivedTags(clients.pool, tenantId, { apply: body.apply === true, projectId: body.projectId, actor: actorName(res) });
    if ("linked" in result) {
      await auditAdminAction(res, `memory-tags-backfill:${tenantId}`, String(result.linked), tenantId, { projects: result.projects, linked: result.linked });
    }
    res.json(result);
  }));

  app.get("/v1/admin/memory-health", asyncRoute(async (req, res) => {
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    if (!await callerIsOwnerOrRoot(res, tenantId)) { res.status(403).json({ error: "Memory health requires an owner" }); return; }
    const projectId = typeof req.query.projectId === "string" && req.query.projectId.trim() !== "" ? req.query.projectId.trim() : undefined;
    res.json({ projects: await latestMemoryHealth(clients.pool, tenantId, projectId) });
  }));

  app.get("/v1/admin/quality-report", asyncRoute(async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    if (!await callerIsOwnerOrRoot(res, tenantId)) { res.status(403).json({ error: "Quality report requires an owner" }); return; }
    if (tenantId === UNAUTHENTICATED_TENANT) { res.status(400).json({ error: "tenantId is not a tenant" }); return; }
    const days = parseReportDays(req.query.days);
    if (days === null) { res.status(400).json({ error: "days must be a whole number from 1 to 90" }); return; }
    if (req.query.projectId !== undefined && typeof req.query.projectId !== "string") { res.status(400).json({ error: "projectId must be one value" }); return; }
    const projectId = typeof req.query.projectId === "string" && req.query.projectId.trim() !== "" ? req.query.projectId.trim() : undefined;
    res.json(await qualityReport(clients.pool, { tenantId, projectId, days, callerUserId: actorUserId(res) }));
  }));

  app.get("/v1/admin/memory-misfiled", asyncRoute(async (req, res) => {
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    if (!await callerIsOwnerOrRoot(res, tenantId)) { res.status(403).json({ error: "Misfiled memories require an owner" }); return; }
    const state = typeof req.query.state === "string" && req.query.state.trim() !== "" ? req.query.state.trim() : undefined;
    if (state !== undefined && !(MISFILE_STATES as readonly string[]).includes(state)) {
      res.status(400).json({ error: "state must be one of " + MISFILE_STATES.join(", ") });
      return;
    }
    const projectId = typeof req.query.projectId === "string" && req.query.projectId.trim() !== "" ? req.query.projectId.trim() : undefined;
    res.json({ flags: await listMisfileFlags(clients.pool, tenantId, { state: state as MisfileState | undefined, projectId }) });
  }));

  const misfileActions: Record<string, (pool: typeof clients.pool, tenantId: string, flagId: string, actor: string) => Promise<FlagOutcome>> = {
    move: moveMisfileFlag, dismiss: dismissMisfileFlag, undo: undoMisfileFlag
  };
  app.post(/^\/v1\/admin\/memory-misfiled\/([^/]+)\/(move|dismiss|undo)$/, asyncRoute(async (req, res) => {
    const match = MISFILE_ACTION_PATH.exec(req.path);
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    if (!await callerIsOwnerOrRoot(res, tenantId)) { res.status(403).json({ error: "Misfiled memories require an owner" }); return; }
    if (!match) { res.status(404).json({ error: "No such flag" }); return; }
    const [, flagId, verb] = match;
    const outcome = await misfileActions[verb.toLowerCase()](clients.pool, tenantId, flagId.toLowerCase(), actorName(res));
    if (outcome.result === "not_found") { res.status(404).json({ error: "No such flag" }); return; }
    if (outcome.result === "conflict") { res.status(409).json({ error: outcome.reason }); return; }
    await auditAdminAction(res, "memory-misfiled:" + verb.toLowerCase(), outcome.flag.flagId, tenantId,
      { memoryId: outcome.flag.memoryId, from: outcome.flag.from, to: outcome.flag.to });
    res.json({ flag: outcome.flag });
  }));

  app.get("/health", asyncRoute(async (_req, res) => {
    await clients.pool.query("SELECT 1");
    await clients.redis.ping();
    res.json({
      ok: true,
      service: "agent-memory",
      time: new Date().toISOString(),
      version: SERVER_VERSION,
      minClientVersion: MIN_CLIENT_VERSION,
      distill: config.distill?.provider ? "on" : "off"
    });
  }));

  const workingMemoryScopeSchema = z.object({
    tenantId: z.string().optional(),
    projectId: z.string().trim().min(1, "projectId is required to address working memory")
  });

  function workingMemoryAllowed(res: Response, projectId: string, write: boolean): boolean {
    if (byIdProjectAllowed(res.locals.auth, projectId, write)) return true;
    res.status(403).json({ error: `This credential has no ${write ? "write" : "read"} grant for project "${projectId}"` });
    return false;
  }

  app.post("/v1/working-memory/:sessionId", asyncRoute(async (req, res) => {
    const body = z.object({
      tenantId: z.string().optional(),
      projectId: z.string().trim().min(1, "projectId is required to address working memory"),
      state: z.unknown(),
      ttlSeconds: z.number().int().min(60).max(2_592_000).optional()
    }).parse(req.body);
    if (!workingMemoryAllowed(res, body.projectId, true)) return;
    await repo.setWorkingMemory({ tenantId: body.tenantId, projectId: body.projectId }, req.params.sessionId, body.state, body.ttlSeconds);
    res.status(204).send();
  }));

  app.get("/v1/working-memory/:sessionId", asyncRoute(async (req, res) => {
    const scope = workingMemoryScopeSchema.parse(req.query);
    if (!workingMemoryAllowed(res, scope.projectId, false)) return;
    res.json(await repo.getWorkingMemory(scope, req.params.sessionId));
  }));

  app.delete("/v1/working-memory/:sessionId", asyncRoute(async (req, res) => {
    const scope = workingMemoryScopeSchema.parse(req.query);
    if (!workingMemoryAllowed(res, scope.projectId, true)) return;
    await repo.deleteWorkingMemory(scope, req.params.sessionId);
    res.status(204).send();
  }));

  app.post("/v1/memories", asyncRoute(async (req, res) => {
    const { actorRole, supersedes, tags, aboutProject, ...body } = memoryWriteSchema.parse(req.body);
    const writtenFrom = aboutProject && aboutProject !== body.projectId ? body.projectId : undefined;
    if (body.metadata && "writtenFrom" in body.metadata) {
      const { writtenFrom: _forged, ...rest } = body.metadata;
      body.metadata = rest;
    }
    if (aboutProject && writtenFrom !== undefined) {
      if (!["project", "session", "private"].includes(body.scopeLevel ?? "project")) {
        res.status(400).json({ error: "aboutProject applies only to project, session and private memories" });
        return;
      }
      if ((res.locals.auth as AuthAccess | undefined)?.kind === "project") {
        res.status(403).json({ error: `This credential has no write grant for project "${aboutProject}"` });
        return;
      }
      body.projectId = aboutProject;
      body.clientId = undefined;
      body.metadata = { ...body.metadata, writtenFrom };
    }
    const owner = authorizeWrite(body, res);
    if (!owner) return;
    const provenance = normalizeMemoryWriteProvenance({ actorRole, ...body, userId: owner.userId });
    if (!provenance.ok || !provenance.payload) {
      res.status(400).json({ error: "Memory provenance validation failed", issues: provenance.issues });
      return;
    }
    if (writtenFrom !== undefined &&
        !(await projectKnownInTenant(clients.pool, provenance.payload.tenantId?.trim().toLowerCase() || "default", body.projectId))) {
      res.status(400).json({ error: `Unknown project "${body.projectId}" in this tenant` });
      return;
    }
    if (provenance.payload.scopeLevel === "company" && !requestCanCompanyWrite(actorRole, res, config)) {
      res.status(403).json({ error: "Company-brain write requires an authorized role or admin key" });
      return;
    }
    const resolvedTags = tags?.length
      ? await resolveWriteTags(clients.pool, (provenance.payload.tenantId?.trim().toLowerCase() || "default"), tags)
      : { valid: [], unknown: [] };
    if (resolvedTags.unknown.length) {
      res.status(400).json({
        error: `Unknown or archived tag: ${resolvedTags.unknown.join(", ")}. Pick from GET /v1/tags; an owner or administrator adds new ones.`,
        code: "unknown_tag",
        tags: resolvedTags.unknown
      });
      return;
    }
    res.status(201).json(
      await repo.writeMemory(provenance.payload, {
        supersedes,
        actorUserId: actorUserId(res),
        canCompanyRead: requestCanCompanyAccess(actorRole, res, config),
        tags: resolvedTags.valid
      })
    );
  }));

  const conversationModel = options.conversationModel ?? createDistillModel(config.distill);

  function conversationCaller(res: Response): { tenantId: string; userId: string } | undefined {
    const auth = res.locals.auth as AuthAccess | undefined;
    const tenantId = auth?.kind === "user" ? auth.tenantId?.trim() : undefined;
    if (tenantId && auth?.userId) return { tenantId, userId: auth.userId };
    res.status(403).json({ error: "Conversations require a tenant-pinned user credential" });
    return undefined;
  }

  function answerConversationFailure(res: Response, error: unknown): boolean {
    if (error instanceof ConversationEmbeddingError) {
      res.status(502).json({ error: "embedding failed" });
      return true;
    }
    if (error instanceof ConversationExtractionError) {
      res.status(502).json({ error: "extraction failed" });
      return true;
    }
    if (error instanceof ConversationAnswerError) {
      res.status(502).json({ error: "answer model failed" });
      return true;
    }
    if (error instanceof AssistantRateError) {
      res.setHeader("Retry-After", String(error.retryAfterSeconds));
      res.status(429).json({ error: "Too many conversation extractions in the last hour" });
      return true;
    }
    return false;
  }

  app.post("/v1/conversations", asyncRoute(async (req, res) => {
    const scope = personalMemoryScope(req.body, res);
    if (!scope) return;
    const caller = conversationCaller(res);
    if (!caller) return;
    const body = conversationIngestSchema.parse(req.body);
    let aborted = false;
    const onClose = () => { aborted = true; };
    res.on("close", onClose);
    try {
      res.json(await ingestConversation(
        { repo, config, conversationModel },
        { ...body, tenantId: caller.tenantId, actorUserId: scope.actorUserId, isAborted: () => aborted || res.writableEnded }
      ));
    } catch (error) {
      if (!answerConversationFailure(res, error)) throw error;
    } finally {
      res.off("close", onClose);
    }
  }));

  app.post("/v1/answer", asyncRoute(async (req, res) => {
    const scope = personalMemoryScope(req.body, res);
    if (!scope) return;
    const caller = conversationCaller(res);
    if (!caller) return;
    const body = conversationAnswerSchema.parse(req.body);
    try {
      const reply = await answerConversationQuestion(
        { repo, config, answerModel: options.answerModel },
        { ...body, tenantId: caller.tenantId, actorUserId: scope.actorUserId }
      );
      res.status(reply.status).json(reply.body);
    } catch (error) {
      if (!answerConversationFailure(res, error)) throw error;
    }
  }));

  app.get("/v1/personal/export", asyncRoute(async (req, res) => {
    const scope = personalMemoryScope(req.query, res);
    if (!scope) return;
    res.json({ memories: await repo.exportPersonalMemories(scope) });
  }));

  app.delete("/v1/personal/memories/:id", asyncRoute(async (req, res) => {
    const scope = personalMemoryScope(req.query, res);
    if (!scope) return;
    const id = UUID_SHAPE.test(req.params.id) ? req.params.id.toLowerCase() : null;
    const memory = id ? await repo.getMemory(id, scope, { touch: false }) : null;
    if (!memory || memory.scope_level !== "personal") {
      res.status(404).json({ error: "Memory not found" });
      return;
    }
    const deleted = await repo.deleteMemory(String(memory.id), scope);
    res.status(deleted ? 204 : 404).send();
  }));

  app.get("/v1/memories/:id", asyncRoute(async (req, res) => {
    const parsed = memoryReadScope(req.query, res, config);
    const privileged = resolvePrivateAccess(parsed.adminPrivateAccess, res);
    if (privileged === null) return;
    const scope = {
      ...parsed,
      actorUserId: actorUserId(res),
      privilegedPrivateAccess: privileged,
      canCompanyRead: requestCanCompanyAccess(parsed.actorRole, res, config)
    };
    const memory = await repo.getMemory(req.params.id, scope);
    if (!memory) {
      res.status(404).json({
        error: "Memory not found",
        ...(res.locals.hasAdminKey === true
          ? {
              searchedTenant: scope.tenantId ?? "(default)",
              hint: scope.tenantId
                ? undefined
                : "the root key is not pinned to a tenant; pass tenantId to address another tenant's rows"
            }
          : {})
      });
      return;
    }
    if (isCompanyMemory(memory) && !scope.canCompanyRead) {
      res.status(403).json({ error: "Company-brain read requires an authorized role or admin key" });
      return;
    }
    if (privileged && ["private", "personal"].includes(String(memory.scope_level)) && memory.user_id !== actorUserId(res)) {
      await auditAdminAction(res, "private-read", String(memory.id), scope.tenantId);
    }
    res.json((await withTags(clients.pool, [memory]))[0]);
  }));

  app.post("/v1/memories/:id/get", asyncRoute(async (req, res) => {
    const parsed = memoryReadScope(req.body, res, config);
    const scope = { ...parsed, actorUserId: actorUserId(res), canCompanyRead: requestCanCompanyAccess(parsed.actorRole, res, config) };
    const memory = await repo.getMemory(req.params.id, scope);
    if (!memory) {
      res.status(404).json({ error: "Memory not found" });
      return;
    }
    if (isCompanyMemory(memory) && !scope.canCompanyRead) {
      res.status(403).json({ error: "Company-brain read requires an authorized role or admin key" });
      return;
    }
    res.json((await withTags(clients.pool, [memory]))[0]);
  }));

  app.post("/v1/memories/:id/feedback", asyncRoute(async (req, res) => {
    const tenantId = scopedTenant(req, res)?.toLowerCase();
    if (!tenantId) return;
    const actor = actorUserId(res);
    if (!actor) {
      res.status(403).json({ error: "Feedback requires an identified caller; use a user-scoped API key" });
      return;
    }
    const body = feedbackBody.safeParse(req.body);
    if (!body.success) { res.status(400).json({ error: "invalid", fields: invalidFields(body.error) }); return; }
    const note = body.data.note?.trim() || null;
    if (holdsSecret([note])) { res.status(422).json({ error: "looks_like_secret", field: "note" }); return; }
    const found = UUID_SHAPE.test(req.params.id)
      ? await clients.pool.query("SELECT project_id FROM memory_items WHERE id = $1 AND tenant_id = $2", [req.params.id, tenantId])
      : { rows: [] };
    const projectId = String(found.rows[0]?.project_id ?? "");
    const canCompanyRead = requestCanCompanyAccess(undefined, res, config);
    const memory = found.rows.length === 0 ? null : await repo.getMemory(req.params.id, {
      tenantId, projectId: byIdProjectAllowed(res.locals.auth, projectId) ? projectId : "", actorUserId: actor, canCompanyRead,
      grants: rowGrants(res.locals.auth)
    }, { touch: false });
    if (!memory || (isCompanyMemory(memory) && !canCompanyRead)) { res.status(404).json({ error: "Memory not found" }); return; }
    const id = await recordFeedback(clients.pool, {
      tenantId, memoryId: req.params.id, userId: actor, verdict: body.data.verdict, note,
      source: qualitySource(req.header("X-Memory-Source"), synapseVersionOf(req))
    });
    res.status(201).json({ id });
  }));

  app.post("/v1/quality/client-report", asyncRoute(async (req, res) => {
    const tenantId = scopedTenant(req, res)?.toLowerCase();
    if (!tenantId) return;
    const parsed = parseClientReport(req.body);
    if (!parsed.ok) { res.status(400).json({ error: "invalid", fields: parsed.fields }); return; }
    await recordClientReport(clients.pool, {
      tenantId, userId: actorUserId(res) ?? null, machineId: machineIdOf(req), clientVersion: clientVersionOf(req) ?? null, report: parsed.report
    });
    res.status(204).send();
  }));

  app.patch("/v1/memories/:id", asyncRoute(async (req, res) => {
    const parsed = memoryPatchSchema.parse(req.body);
    const { tenantId, userId, actorRole } = parsed;
    const scopedProjectId = byIdProjectAllowed(res.locals.auth, parsed.projectId, true) ? parsed.projectId : "";
    const provenance = normalizeMemoryPatchProvenance(parsed);
    if (!provenance.ok || !provenance.patch) {
      res.status(400).json({ error: "Memory provenance validation failed", issues: provenance.issues });
      return;
    }
    const grants = rowGrants(res.locals.auth, true);
    const existing = await repo.getMemory(req.params.id, { tenantId, userId, projectId: scopedProjectId, actorUserId: actorUserId(res), grants }, { touch: false });
    if (!existing) {
      res.status(404).json({ error: "Memory not found" });
      return;
    }
    if ((res.locals.auth as AuthAccess | undefined)?.kind === "project" && provenance.patch.scopeLevel === "client") {
      res.status(403).json({ error: "A project key cannot read or write client memory" });
      return;
    }
    if (provenance.patch.scopeLevel && provenance.patch.scopeLevel !== existing.scope_level &&
        (existing.scope_level === "personal" || provenance.patch.scopeLevel === "personal")) {
      res.status(409).json({ error: "Personal memories cannot change scope" });
      return;
    }
    if ((isCompanyMemory(existing) || provenance.patch.scopeLevel === "company") && !requestCanCompanyWrite(actorRole, res, config)) {
      res.status(403).json({ error: "Company-brain mutation requires an authorized role or admin key" });
      return;
    }
    const memory = await repo.updateMemory(req.params.id, provenance.patch, {
      tenantId,
      userId: existing.scope_level === "personal" ? actorUserId(res) : userId,
      actorUserId: actorUserId(res),
      projectId: scopedProjectId,
      grants
    });
    if (!memory) {
      res.status(404).json({ error: "Memory not found" });
      return;
    }
    res.json(memory);
  }));

  app.delete("/v1/memories/:id", asyncRoute(async (req, res) => {
    const parsed = scopeSchema.parse(req.query);
    const privileged = resolvePrivateAccess(parsed.adminPrivateAccess, res);
    if (privileged === null) return;
    if (!byIdProjectAllowed(res.locals.auth, parsed.projectId, true)) {
      res.status(404).json({ error: "Memory not found" });
      return;
    }
    const scope = { ...parsed, actorUserId: actorUserId(res), privilegedPrivateAccess: privileged, grants: rowGrants(res.locals.auth, true) };
    const existing = await repo.getMemory(req.params.id, scope, { touch: false });
    if (!existing) {
      res.status(404).json({ error: "Memory not found" });
      return;
    }
    if (isCompanyMemory(existing) && !requestCanCompanyWrite(scope.actorRole, res, config)) {
      res.status(403).json({ error: "Company-brain mutation requires an authorized role or admin key" });
      return;
    }
    if (privileged && ["private", "personal"].includes(String(existing.scope_level)) && existing.user_id !== actorUserId(res)) {
      await auditAdminAction(res, "private-delete", String(existing.id), scope.tenantId);
    }
    const deleted = await repo.deleteMemory(req.params.id, scope);
    res.status(deleted ? 204 : 404).send();
  }));

  app.post("/v1/memories/:id/promote", asyncRoute(async (req, res) => {
    const body = memoryPromotionSchema.parse(req.body);
    if (!requestCanCompanyWrite(body.actorRole, res, config)) {
      res.status(403).json({ error: "Company-brain promotion requires an authorized role or admin key" });
      return;
    }

    if (!byIdProjectAllowed(res.locals.auth, body.projectId)) {
      res.status(404).json({ error: "Memory not found" });
      return;
    }
    const original = await repo.getMemory(req.params.id, {
      tenantId: body.tenantId,
      userId: body.userId,
      projectId: body.projectId,
      actorUserId: actorUserId(res),
      grants: rowGrants(res.locals.auth)
    }, { touch: false });
    if (!original) {
      res.status(404).json({ error: "Memory not found" });
      return;
    }
    if (original.scope_level === "personal" || original.scope_level === "private") {
      res.status(409).json({ error: "Personal and private memories are never shared" });
      return;
    }
    if (isCompanyMemory(original)) {
      res.status(409).json({ error: "Memory is already company-scoped" });
      return;
    }

    const source = body.source?.trim() || String(original.source ?? "").trim();
    const humanAssertion =
      body.humanAssertion === true ||
      body.metadata.human_assertion === true ||
      body.metadata.humanAssertion === true;
    if (!source && !humanAssertion) {
      res.status(400).json({
        error: "Company-brain promotion requires source evidence unless explicitly marked as a human assertion"
      });
      return;
    }

    const originalClientId = typeof original.client_id === "string" ? original.client_id : null;
    if (original.scope_level === "client" || originalClientId) {
      const reviewed =
        body.deidentified === true ||
        body.metadata.deidentified === true ||
        body.metadata.de_identified === true;
      if (!reviewed) {
        res.status(400).json({
          error:
            "Promoting client-scoped memory to company scope requires an explicit de-identification review: " +
            "set deidentified: true to confirm client names, data, and specifics have been removed",
          clientId: originalClientId
        });
        return;
      }
    }

    const originalMetadata =
      original.metadata && typeof original.metadata === "object" && !Array.isArray(original.metadata)
        ? (original.metadata as Record<string, unknown>)
        : {};
    const promoted = await repo.createMemory({
      tenantId: String(original.tenant_id ?? body.tenantId ?? ""),
      userId: String(original.user_id ?? body.userId ?? "agent"),
      projectId: String(original.project_id ?? body.projectId),
      scopeLevel: "company",
      agentId: typeof original.agent_id === "string" ? original.agent_id : undefined,
      memoryType: original.memory_type as "episodic" | "semantic" | "procedural",
      content: String(original.content ?? ""),
      summary: typeof original.summary === "string" ? original.summary : undefined,
      source,
      importance: typeof original.importance === "number" ? original.importance : Number(original.importance ?? 0.85),
      confidence: typeof original.confidence === "number" ? original.confidence : Number(original.confidence ?? 0.5),
      expiresAt: typeof original.expires_at === "string" ? original.expires_at : undefined,
      effectiveDate: typeof original.effective_date === "string" ? original.effective_date : undefined,
      metadata: {
        ...originalMetadata,
        ...body.metadata,
        confidence_rationale: body.confidenceRationale,
        human_assertion: humanAssertion,
        promotion: {
          promotedFromMemoryId: original.id,
          promotedFromProjectId: original.project_id,
          promotedFromClientId: originalClientId,
          promotedFromScopeLevel: original.scope_level ?? null,
          deidentified: originalClientId || original.scope_level === "client" ? true : undefined,
          promotedAt: new Date().toISOString(),
          actorRole: body.actorRole ?? null,
          source: source || null,
          confidenceRationale: body.confidenceRationale,
          humanAssertion
        }
      }
    });

    res.status(201).json(promoted);
  }));

  app.post("/v1/episodic-events", asyncRoute(async (req, res) => {
    const { actorRole, ...parsedEvent } = episodicEventWriteSchema.parse(req.body);
    const eventOwner = authorizeWrite(parsedEvent, res);
    if (!eventOwner) return;
    const body = { ...parsedEvent, userId: eventOwner.userId };
    if (body.scopeLevel === "company" && !requestCanCompanyWrite(actorRole, res, config)) {
      res.status(403).json({ error: "Company-brain write requires an authorized role or admin key" });
      return;
    }
    res.status(201).json(await repo.createEpisodicEvent(body));
  }));

  app.post("/v1/raw-history", asyncRoute(async (req, res) => {
    const body = z
      .object({
        tenantId: z.string().optional(),
        userId: z.string().optional(),
        projectId,
        sessionId: z.string().optional(),
        source: z.string().optional(),
        content: z.string().min(1),
        summary: z.string().optional(),
        metadata
      })
      .parse(req.body);
    const owner = authorizeWrite({ scopeLevel: body.metadata.scopeLevel === "private" ? "private" : "project", userId: body.userId, projectId: body.projectId }, res);
    if (!owner) return;
    res.status(201).json(await repo.addRawHistory({ ...body, userId: owner.userId, actorUserId: actorUserId(res) }));
  }));

  app.post("/v1/search", asyncRoute(async (req, res) => {
    const parsed = resolveClientRead(searchSchema.parse(req.body));
    if (requiresCompanyAccess(parsed) && !requestCanCompanyAccess(parsed.actorRole, res, config)) {
      res.status(403).json({ error: "Company-brain read requires an authorized role or admin key" });
      return;
    }
    const body = authorizeRead(parsed, res);
    if (!body) return;
    if (body.privilegedPrivateAccess) {
      await auditAdminAction(res, "private-search", String(body.privateOwner ?? "(all owners)"), body.tenantId);
    }
    const routed = routeMemoryQuery(body);
    const mode = rankedModeForTags(body, body.mode ?? routed.mode, res);
    if (!mode) return;
    if (mode === "structured") {
      const intent = body.intent ?? routed.intent;
      if (!intent) throw new Error("Structured search requires an intent");
      const answer = await executeStructuredQuery(clients.pool, { ...body, readLevel: routed.params.scope ?? body.readLevel, intent, params: routed.params });
      if (!emptyTimelineFallsBack(body, routed, config, answer)) {
        res.json(answer);
        return;
      }
      const fallbackParams = hybridParams(routed.params, body.params);
      res.json({
        mode: "hybrid",
        intent: body.intent ?? routed.intent ?? null,
        params: routed.params,
        filter: structuredFilterSummary(fallbackParams),
        results: await repo.search({
          ...body,
          clientVersion: clientVersionOf(req),
          synapseVersion: synapseVersionOf(req),
          mode: "hybrid",
          intent: body.intent ?? routed.intent,
          structuredParams: fallbackParams,
          memoryTypes: body.memoryTypes ?? (fallbackParams.type ? [fallbackParams.type] : undefined)
        })
      });
      return;
    }
    const structuredParams = mode === "hybrid" ? hybridParams(routed.params, body.params) : undefined;
    res.json({
      mode,
      intent: body.intent ?? routed.intent ?? null,
      params: routed.params,
      filter: mode === "hybrid" ? structuredFilterSummary(structuredParams) : null,
      results: await repo.search({
        ...body,
        clientVersion: clientVersionOf(req),
        synapseVersion: synapseVersionOf(req),
        mode,
        intent: body.intent ?? routed.intent,
        structuredParams,
        memoryTypes: body.memoryTypes ?? (structuredParams?.type ? [structuredParams.type] : undefined)
      })
    });
  }));

  async function answerRecall(res: Response, rawBody: unknown, versions: { client?: string; synapse?: string }): Promise<void> {
    const parsed = resolveClientRead(searchSchema.parse(rawBody));
    if (parsed.tags?.length && parsed.mode === "structured" && !rankedModeForTags(parsed, "structured", res)) return;
    if (requiresCompanyAccess(parsed) && !requestCanCompanyAccess(parsed.actorRole, res, config)) {
      res.status(403).json({ error: "Company-brain read requires an authorized role or admin key" });
      return;
    }
    const body = authorizeRead(parsed, res);
    if (!body) return;
    if (body.privilegedPrivateAccess) {
      await auditAdminAction(res, "private-search", String(body.privateOwner ?? "(all owners)"), body.tenantId);
    }
    res.json(await runRecallQuery(body, repo, clients, versions.client, versions.synapse, config));
  }

  app.post("/v1/recall", asyncRoute(async (req, res) => {
    await answerRecall(res, req.body, { client: clientVersionOf(req), synapse: synapseVersionOf(req) });
  }));

  app.post("/v1/context-packet", asyncRoute(async (req, res) => {
    const parsed = contextPacketSchema.parse(req.body);
    if (parsed.tags?.length) {
      res.status(400).json({ error: "The context packet does not take a tag filter; use /v1/search or /v1/recall", code: "tags_not_supported" });
      return;
    }
    if (requiresCompanyAccess(parsed) && !requestCanCompanyAccess(parsed.actorRole, res, config)) {
      res.status(403).json({ error: "Company-brain read requires an authorized role or admin key" });
      return;
    }
    const body = authorizeRead(parsed, res);
    if (!body) return;
    if (body.privilegedPrivateAccess) {
      await auditAdminAction(res, "private-search", String(body.privateOwner ?? "(all owners)"), body.tenantId);
    }
    const recall = await runRecallQuery({ ...body, noTouch: true }, repo, clients, clientVersionOf(req), synapseVersionOf(req), config);
    const packet = buildContextPacket({ request: body, recall });
    if (!body.noTouch && recall.mode !== "structured") {
      repo.touchRetrieved(
        Object.values(packet.groups)
          .flatMap((group) => group.items.map((item) => item.id))
          .filter((id): id is string => typeof id === "string" && UUID_SHAPE.test(id))
      );
    }
    res.json(packet);
  }));

  app.get("/v1/promote-candidates", asyncRoute(async (req, res) => {
    const parsed = promoteCandidatesSchema.parse(req.query);
    const query = authorizeRead(parsed, res);
    if (!query) return;
    const candidates = await repo.promoteCandidates({
      tenantId: query.tenantId,
      projectId: query.projectId,
      minRetrievals: query.minRetrievals,
      days: query.days,
      limit: query.limit
    });
    res.json({ projectId: query.projectId, count: candidates.length, candidates });
  }));

  app.post("/v1/consolidation-jobs", asyncRoute(async (req, res) => {
    const body = z
      .object({ tenantId: z.string().optional(), source: z.string().optional(), request: z.record(z.string(), z.unknown()).optional() })
      .parse(req.body);
    const request = parseConsolidationRequest(body.request);
    const tenantId = body.tenantId?.trim() || request.tenantId?.trim() || (authIsDisabled() ? "default" : undefined);
    if (!tenantId) {
      res.status(400).json({ error: "tenantId is required for this credential, which is not pinned to a tenant" });
      return;
    }
    if (request.tenantId && request.tenantId.trim().toLowerCase() !== tenantId.toLowerCase()) {
      res.status(403).json({ error: "request.tenantId must be the tenant of the job" });
      return;
    }
    if (!(await callerIsOwnerOrAdmin(res, tenantId))) {
      res.status(403).json({ error: "Running a consolidation job requires an owner or full access" });
      return;
    }
    if (request.projectId && !byIdProjectAllowed(res.locals.auth, request.projectId, true)) {
      res.status(403).json({ error: `This credential has no write grant for project "${request.projectId}"` });
      return;
    }
    res.status(202).json(await repo.enqueueConsolidationJob({ tenantId, source: body.source, request: { ...request, tenantId } }));
  }));

  function jobReadTenant(req: Request, res: Response): string | undefined {
    const auth = res.locals.auth as AuthAccess | undefined;
    const pinned = auth?.tenantId?.trim();
    if (pinned) return pinned;
    if (!auth || auth.fullAccess === true) return undefined;
    return (typeof req.query.tenantId === "string" && req.query.tenantId.trim()) || "default";
  }

  app.get("/v1/consolidation-jobs", asyncRoute(async (req, res) => {
    const limit = z.coerce.number().int().min(1).max(100).optional().parse(req.query.limit);
    res.json({ jobs: await repo.listConsolidationJobs(limit, jobReadTenant(req, res)) });
  }));

  app.get("/v1/consolidation-jobs/:id", asyncRoute(async (req, res) => {
    const job = await repo.getConsolidationJob(req.params.id, jobReadTenant(req, res));
    if (!job) {
      res.status(404).json({ error: "Consolidation job not found" });
      return;
    }
    res.json(job);
  }));

  function linkProjectAllowed(res: Response, projectId: string, write: boolean): boolean {
    const actor = actorUserId(res);
    return byIdProjectAllowed(res.locals.auth, projectId, write) || (actor !== undefined && projectId === `personal/${actor}`);
  }

  app.post("/v1/relationships", asyncRoute(async (req, res) => {
    const link = relationshipSchema.parse(req.body);
    if (!linkProjectAllowed(res, link.projectId, true)) {
      res.status(403).json({ error: `This credential has no write grant for project "${link.projectId}"` });
      return;
    }
    const created = await repo.createRelationship(link, memoryReadScope(req.body, res, config));
    if (!created) {
      res.status(404).json({ error: "Relationship memories are not in the requested project scope" });
      return;
    }
    res.status(201).json(created);
  }));

  app.get("/v1/relationships/:id", asyncRoute(async (req, res) => {
    const { projectId: linkProject } = scopeSchema.parse(req.query);
    const relationship = linkProjectAllowed(res, linkProject, false)
      ? await repo.getRelationship(req.params.id, { ...memoryReadScope(req.query, res, config), projectId: linkProject })
      : null;
    if (!relationship) {
      res.status(404).json({ error: "Relationship not found" });
      return;
    }
    res.json(relationship);
  }));

  app.delete("/v1/relationships/:id", asyncRoute(async (req, res) => {
    const { projectId: linkProject } = scopeSchema.parse(req.query);
    const deleted = linkProjectAllowed(res, linkProject, true)
      && await repo.deleteRelationship(req.params.id, { ...memoryReadScope(req.query, res, config), projectId: linkProject });
    res.status(deleted ? 204 : 404).send();
  }));

  app.get("/v1/memories/:id/relationships", asyncRoute(async (req, res) => {
    const direction = relationshipDirection.default("both").parse(req.query.direction ?? "both");
    const parsed = memoryReadScope(req.query, res, config);
    const scope = { ...parsed, actorUserId: actorUserId(res), canCompanyRead: requestCanCompanyAccess(parsed.actorRole, res, config) };
    res.json({ relationships: await repo.listRelationshipsForMemory(req.params.id, direction, scope) });
  }));

  app.post("/v1/memories/:id/relationships", asyncRoute(async (req, res) => {
    const body = { ...memoryReadScope(req.body, res, config), direction: relationshipDirection.optional().parse(req.body.direction) };
    const scope = { ...body, actorUserId: actorUserId(res), canCompanyRead: requestCanCompanyAccess(body.actorRole, res, config) };
    res.json({ relationships: await repo.listRelationshipsForMemory(req.params.id, body.direction ?? "both", scope) });
  }));

  const inventoryDimensions = ["tenants", "clients", "projects", "users", "owners"] as const;

  function requireFullAccess(res: Response): boolean {
    const auth = res.locals.auth as AuthAccess | undefined;
    const authDisabled = !config.apiKey && (config.projectApiKeys ?? []).length === 0 && (config.userApiKeys ?? []).length === 0;
    if (authDisabled) return true;
    if (res.locals.hasAdminKey === true || auth?.fullAccess === true) return true;
    res.status(403).json({ error: "Inventory endpoints require the admin key or a full-access credential" });
    return false;
  }

  function adminTenant(req: Request, res: Response): string | undefined {
    const container: Record<string, unknown> =
      req.method === "GET" || req.method === "DELETE"
        ? (req.query as Record<string, unknown>)
        : ((req.body ?? {}) as Record<string, unknown>);
    const explicit = typeof container.tenantId === "string" ? container.tenantId.trim() : "";
    if (explicit) return explicit;

    const pinned = (res.locals.auth as AuthAccess | undefined)?.tenantId?.trim();
    if (pinned) return pinned;

    const authDisabled = !config.apiKey && (config.projectApiKeys ?? []).length === 0 && (config.userApiKeys ?? []).length === 0;
    if (authDisabled) return "default";

    res.status(400).json({
      error:
        "tenantId is required for this credential. This key is not pinned to a tenant, and defaulting " +
        "would silently act on the wrong one. Pass tenantId explicitly; " +
        "GET /v1/admin/inventory/tenants lists the tenants that hold rows."
    });
    return undefined;
  }

  app.get("/v1/admin/inventory/:dimension", asyncRoute(async (req, res) => {
    if (!requireFullAccess(res)) return;
    const dimension = req.params.dimension as (typeof inventoryDimensions)[number];
    if (!inventoryDimensions.includes(dimension)) {
      res.status(400).json({ error: `dimension must be one of ${inventoryDimensions.join(", ")}` });
      return;
    }
    const scope = z
      .object({ tenantId: z.string().optional(), projectId: z.string().optional(), clientId: z.string().optional() })
      .parse(req.query);
    if (dimension === "tenants") {
      const auth = res.locals.auth as AuthAccess | undefined;
      if (!scope.tenantId && res.locals.hasAdminKey !== true && auth?.tenantId) scope.tenantId = auth.tenantId;
    } else {
      const tenantId = adminTenant(req, res);
      if (!tenantId) return;
      scope.tenantId = tenantId;
    }
    const rows = await repo.inventory(dimension, scope);
    res.json({ dimension, scope, count: rows.length, rows });
  }));

  const userCredentialSchema = z.object({
    userId: z.string().trim().min(1).max(USER_ID_MAX_LENGTH).regex(USER_ID_PATTERN, "userId must contain a letter or digit and may otherwise use . _ @ -"),
    tenantId: z.string().trim().min(1).optional(),
    role: z.string().trim().min(1).max(32).optional(),
    fullAccess: z.boolean().optional(),
    projectIds: z.array(z.string().trim().min(1)).optional(),
    grants: z.array(z.record(z.string(), z.unknown())).optional()
  });

  function manageableBy(res: Response): (entry: UserApiKeyConfig) => boolean {
    const pinned = (res.locals.auth as AuthAccess | undefined)?.tenantId?.trim().toLowerCase();
    return (entry) => !pinned || entry.tenantId?.trim().toLowerCase() === pinned;
  }

  const EMPTY_ACCESS_REFUSAL =
    "an empty grants or projectIds list grants nothing. Name at least one grant or project, or delete the credential.";

  function credentialAdminAvailable(res: Response): boolean {
    if (credentials.manageable) return true;
    res.status(501).json({
      error: "Credential management is not configured on this deployment; set MEMORY_RUNTIME_SECRET_ID"
    });
    return false;
  }

  function authIsDisabled(): boolean {
    return !config.apiKey && (config.projectApiKeys ?? []).length === 0 && (config.userApiKeys ?? []).length === 0;
  }

  async function callerIsOwner(res: Response, tenantId: string): Promise<boolean> {
    const auth = res.locals.auth as AuthAccess | undefined;
    if (!auth) return authIsDisabled();
    if (auth.kind !== "user" || !auth.userId || !auth.tenantId || auth.tenantId !== tenantId) return false;
    return auth.fullAccess === true;
  }

  async function callerIsOwnerOrAdmin(res: Response, tenantId: string): Promise<boolean> {
    const auth = res.locals.auth as AuthAccess | undefined;
    if (authIsDisabled() || res.locals.hasAdminKey === true || auth?.fullAccess === true) return true;
    return callerIsOwner(res, tenantId);
  }

  function callerIsAdministrator(res: Response): boolean {
    const auth = res.locals.auth as AuthAccess | undefined;
    return authIsDisabled() || res.locals.hasAdminKey === true || auth?.fullAccess === true;
  }

  async function callerIsOwnerOrRoot(res: Response, tenantId: string): Promise<boolean> {
    return res.locals.hasAdminKey === true || (await callerIsOwner(res, tenantId));
  }

  function actorName(res: Response): string {
    return actorUserId(res) ?? (res.locals.hasAdminKey === true ? "root-key" : authIsDisabled() ? "local" : "unknown");
  }

  function scopedTenant(req: Request, res: Response): string | undefined {
    const auth = res.locals.auth as AuthAccess | undefined;
    if (auth?.kind === "project") {
      res.status(403).json({ error: "This route needs a user credential or the admin key" });
      return undefined;
    }
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    const named = [req.query.tenantId, body.tenantId]
      .filter((value): value is string => typeof value === "string" && value.trim() !== "")
      .map((value) => value.trim());
    const pinned = auth?.tenantId?.trim();
    if (pinned) {
      if (named.some((value) => value !== pinned)) {
        res.status(403).json({ error: `This credential is scoped to tenant "${pinned}" and cannot act on another tenant` });
        return undefined;
      }
      return pinned;
    }
    if (named.length > 0) {
      if (new Set(named).size > 1) {
        res.status(400).json({ error: "tenantId differs between the query and the body" });
        return undefined;
      }
      return named[0];
    }
    if (authIsDisabled()) return "default";
    if (auth && auth.fullAccess !== true) {
      res.status(403).json({ error: "This route needs a tenant-pinned credential" });
      return undefined;
    }
    res.status(400).json({
      error: "tenantId is required for this credential. This key is not pinned to a tenant, and defaulting would silently act on the wrong one."
    });
    return undefined;
  }

  const repoNameSchema = z.string().refine((value) => { try { return value.length <= 140 && checkRepoName(value) !== null; } catch { return false; } }, { message: "a repo must be owner/name" }).nullable();

  async function auditAdminAction(
    res: Response,
    action: string,
    target: string,
    actedOnTenant?: string,
    details?: Record<string, unknown>
  ): Promise<void> {
    const auth = res.locals.auth as AuthAccess | undefined;
    try {
      await clients.pool.query(
        `INSERT INTO memory_access_log (tenant_id, user_id, project_id, operation, query, metadata)
         VALUES ($1,$2,'_admin','admin',$3,$4::jsonb)`,
        [
          actedOnTenant ?? auth?.tenantId ?? "default",
          auth?.userId ?? (res.locals.hasAdminKey === true ? "root-key" : "unknown"),
          action,
          JSON.stringify({ action, target, at: new Date().toISOString(), ...(details ? { details } : {}) })
        ]
      );
    } catch (error) {
      console.error(`[audit] failed to record "${action}" on "${target}":`, (error as Error).message);
    }
  }

  function adminChangeAcknowledged(req: Request, entries: UserApiKeyConfig[], userId: string, demoting: boolean): boolean {
    const target = entries.find((entry) => entry.userId === userId);
    if (!target || target.fullAccess !== true) return true;
    if (!demoting) return true;
    const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
    const query = req.query as Record<string, unknown>;
    return body.confirmAdmin === true || query.confirmAdmin === "true";
  }

  app.get("/v1/admin/users", asyncRoute(async (_req, res) => {
    if (!requireFullAccess(res)) return;
    const entries = (await credentials.current()).filter(manageableBy(res));
    const rows: UserCredentialView[] = entries.map(toView);
    res.json({ count: rows.length, manageable: credentials.manageable, store: credentials.status, rows });
  }));

  app.post("/v1/admin/users", asyncRoute(async (req, res) => {
    if (!requireFullAccess(res)) return;
    if (!credentialAdminAvailable(res)) return;
    const body = userCredentialSchema.parse(req.body);
    let grants;
    try {
      grants = body.grants ? parseGrants(body.grants) : undefined;
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
      return;
    }

    const apiKey = generateApiKey();
    const entry: UserApiKeyConfig = {
      userId: body.userId,
      apiKey,
      ...(body.tenantId ? { tenantId: body.tenantId } : {}),
      ...(body.role ? { role: body.role } : {}),
      ...(body.fullAccess === undefined ? {} : { fullAccess: body.fullAccess }),
      ...(body.projectIds ? { projectIds: body.projectIds } : {}),
      ...(grants ? { grants } : {})
    };
    if (entry.fullAccess !== true && grantsNothing(entry)) {
      res.status(400).json({ error: EMPTY_ACCESS_REFUSAL });
      return;
    }

    try {
      await credentials.mutate((entries) => {
        if (entries.some((existing) => existing.userId === body.userId)) {
          throw new Error(`a credential for "${body.userId}" already exists; rotate or delete it first`);
        }
        return [...entries, entry];
      });
    } catch (error) {
      res.status(409).json({ error: (error as Error).message });
      return;
    }
    await auditAdminAction(res, "create", body.userId);
    res.status(201).json({
      ...toView(entry),
      apiKey,
      warning: "This secret is shown once and cannot be retrieved again. Store it in the user's own memory.env."
    });
  }));

  app.post("/v1/admin/users/:userId/rotate", asyncRoute(async (req, res) => {
    if (!requireFullAccess(res)) return;
    if (!credentialAdminAvailable(res)) return;
    const userId = req.params.userId;
    const apiKey = generateApiKey();
    let updated: UserApiKeyConfig | undefined;
    const own = manageableBy(res);
    const named = (entry: UserApiKeyConfig) => entry.userId === userId && own(entry);
    try {
      await credentials.mutate((entries) => {
        const found = entries.find(named);
        if (!found) throw new Error(`no credential for "${userId}"`);
        updated = { ...found, apiKey };
        return entries.map((entry) => (named(entry) ? updated! : entry));
      });
    } catch (error) {
      res.status(404).json({ error: (error as Error).message });
      return;
    }
    await auditAdminAction(res, "rotate", userId);
    res.json({
      ...toView(updated!),
      apiKey,
      warning: "This secret is shown once. The previous secret stops working within the credential TTL."
    });
  }));

  app.patch("/v1/admin/users/:userId", asyncRoute(async (req, res) => {
    if (!requireFullAccess(res)) return;
    if (!credentialAdminAvailable(res)) return;
    const userId = req.params.userId;
    const body = userCredentialSchema.partial().omit({ userId: true }).parse(req.body);
    let grants;
    try {
      grants = body.grants ? parseGrants(body.grants) : undefined;
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
      return;
    }
    let updated: UserApiKeyConfig | undefined;
    const own = manageableBy(res);
    const named = (entry: UserApiKeyConfig) => entry.userId === userId && own(entry);
    try {
      await credentials.mutate((entries) => {
        const found = entries.find(named);
        if (!found) throw new Error(`no credential for "${userId}"`);
        if (body.fullAccess === false && !adminChangeAcknowledged(req, entries.filter(own), userId, true)) {
          throw new Error(
            `"${userId}" holds full access. Re-send with confirmAdmin=true to demote it.`
          );
        }
        updated = {
          ...found,
          ...(body.tenantId ? { tenantId: body.tenantId } : {}),
          ...(body.role ? { role: body.role } : {}),
          ...(body.fullAccess === undefined ? {} : { fullAccess: body.fullAccess }),
          ...(body.projectIds ? { projectIds: body.projectIds } : {}),
          ...(grants ? { grants } : {})
        };
        const emptied = body.grants?.length === 0 || body.projectIds?.length === 0;
        if (emptied && updated.fullAccess !== true && grantsNothing(updated)) throw new Error(EMPTY_ACCESS_REFUSAL);
        return entries.map((entry) => (named(entry) ? updated! : entry));
      });
    } catch (error) {
      const message = (error as Error).message;
      const status = message === EMPTY_ACCESS_REFUSAL ? 400 : /locking the installation out/.test(message) ? 409 : /confirmAdmin/.test(message) ? 428 : 404;
      res.status(status).json({ error: message });
      return;
    }
    await auditAdminAction(res, "update", userId);
    res.json(toView(updated!));
  }));

  app.delete("/v1/admin/users/:userId", asyncRoute(async (req, res) => {
    if (!requireFullAccess(res)) return;
    if (!credentialAdminAvailable(res)) return;
    const userId = req.params.userId;
    const own = manageableBy(res);
    const named = (entry: UserApiKeyConfig) => entry.userId === userId && own(entry);
    try {
      await credentials.mutate((entries) => {
        const found = entries.find(named);
        if (!found) throw new Error(`no credential for "${userId}"`);
        if (!adminChangeAcknowledged(req, entries.filter(own), userId, true)) {
          throw new Error(
            `"${userId}" holds full access. Revoking it cannot be undone through this API, because secrets are never returned. ` +
            "Re-send with confirmAdmin=true if that is intended."
          );
        }
        return entries.filter((entry) => !named(entry));
      });
    } catch (error) {
      const message = (error as Error).message;
      const status = /locking the installation out/.test(message) ? 409 : /confirmAdmin/.test(message) ? 428 : 404;
      res.status(status).json({ error: message });
      return;
    }
    await auditAdminAction(res, "revoke", userId);
    res.status(200).json({
      revoked: userId,
      note: `The key stops working within the credential TTL (${config.credentialTtlMs}ms); no redeploy is required.`
    });
  }));

  app.get("/v1/admin/promotions/candidates", asyncRoute(async (req, res) => {
    if (!requireFullAccess(res)) return;
    const scope = z.object({ tenantId: z.string().optional(), minImportance: z.coerce.number().min(0).max(1).optional() }).parse(req.query);
    const tenantId = adminTenant(req, res);
    if (!tenantId) return;
    const rows = await repo.promotionCandidates({ tenantId, minImportance: scope.minImportance ?? 0.7 });
    res.json({ tenantId, count: rows.length, rows });
  }));

  app.get("/v1/admin/promotions/history", asyncRoute(async (req, res) => {
    if (!requireFullAccess(res)) return;
    z.object({ tenantId: z.string().optional() }).parse(req.query);
    const tenantId = adminTenant(req, res);
    if (!tenantId) return;
    const rows = await repo.promotionHistory({ tenantId });
    res.json({ tenantId, count: rows.length, rows });
  }));

  app.post("/v1/admin/projects/rename", asyncRoute(async (req, res) => {
    if (!requireFullAccess(res)) return;
    const body = z
      .object({
        tenantId: z.string().optional(),
        from: z.string().trim().min(1),
        to: z.string().trim().min(1).regex(/^[a-z0-9._-]+\/[a-z0-9._-]+$/, "to must be lowercase owner/repo"),
        apply: z.boolean().optional()
      })
      .parse(req.body);
    const tenantId = adminTenant(req, res);
    if (!tenantId) return;
    const result = await repo.renameProject({ ...body, tenantId });
    if (body.apply) await auditAdminAction(res, `rename-project:${body.from}`, body.to, tenantId);
    res.json({ tenantId, ...result });
  }));

  app.get("/v1/clients", asyncRoute(async (req, res) => {
    const auth = res.locals.auth as AuthAccess | undefined;
    const hinted = typeof req.query.tenantId === "string" ? req.query.tenantId : auth?.tenantId;
    const editor = hinted ? await mayEditCatalog(req, res, hinted) : false;
    if (!editor && Object.prototype.hasOwnProperty.call(req.query, "stage")) {
      res.status(403).json({ error: "forbidden" });
      return;
    }
    const query = z.object({ tenantId: z.string().optional(), includeArchived: z.coerce.boolean().optional(), stage: z.enum(CLIENT_STAGES).optional() }).parse(req.query);
    const tenantId = query.tenantId ?? auth?.tenantId;
    const rows = await repo.listClients({ tenantId, includeArchived: query.includeArchived, stage: query.stage });
    const clientRows = rows.map((row) => {
      if (editor) return { ...row };
      return { tenant_id: tenantId ?? null, client_id: row.client_id, name: row.name, status: row.status };
    });
    res.json({ tenantId: tenantId ?? null, count: rows.length, clients: clientRows });
  }));

  app.post("/v1/admin/clients", asyncRoute(async (req, res) => {
    if (!requireFullAccess(res)) return;
    const body = z
      .object({
        tenantId: z.string().optional(),
        clientId: z
          .string()
          .trim()
          .min(1)
          .max(63)
          .transform((value) => value.toLowerCase())
          .refine((value) => /^[a-z0-9][a-z0-9-]*$/.test(value), {
            message: "clientId may use letters, digits and hyphens, and must start with a letter or digit"
          }),
        name: z.string().trim().min(1).max(200).optional(),
        notes: z.string().trim().max(2000).optional()
      })
      .parse(req.body);
    const tenantId = adminTenant(req, res);
    if (!tenantId) return;
    const auth = res.locals.auth as AuthAccess | undefined;
    const createdBy = auth?.userId ?? (res.locals.hasAdminKey === true ? "root-key" : "unknown");
    const result = await repo.createClient({ ...body, tenantId, createdBy });
    if (result.created) await auditAdminAction(res, `create-client:${body.clientId}`, tenantId, tenantId);
    res.status(result.created ? 201 : 200).json({ tenantId, ...result });
  }));

  async function clientEditor(req: Request, res: Response): Promise<{ administrator: boolean; tenantId?: string } | undefined> {
    if (callerIsAdministrator(res)) return { administrator: true };
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return undefined;
    if (!(await callerIsOwner(res, tenantId))) {
      res.status(CLIENT_EDIT_REFUSAL.status).json(CLIENT_EDIT_REFUSAL.body);
      return undefined;
    }
    return { administrator: false, tenantId };
  }

  app.post("/v1/admin/clients/:clientId/rename", asyncRoute(async (req, res) => {
    const editor = await clientEditor(req, res);
    if (!editor) return;
    const body = z
      .object({
        tenantId: z.string().optional(),
        to: z.string().trim().min(1).max(63),
        merge: z.boolean().optional(),
        apply: z.boolean().optional()
      })
      .parse(req.body ?? {});
    const tenantId = editor.administrator ? adminTenant(req, res) : editor.tenantId;
    if (!tenantId) return;
    if (!editor.administrator) {
      const auth = res.locals.auth as AuthAccess | undefined;
      const lacking = [req.params.clientId, body.to]
        .map((id) => MemoryRepository.normaliseClientId(id))
        .find((id) => !grantsAllow(auth, { scope: "client", target: id, write: true }));
      if (lacking) {
        res.status(403).json({ error: `This credential has no write grant for client "${lacking}"` });
        return;
      }
    }
    try {
      const result = await repo.renameClient({ ...body, tenantId, from: req.params.clientId, actorUserId: (await catalogActor(req, res, tenantId)).userId });
      if (body.apply) {
        const { merged, memories, events, source } = result as Record<string, unknown>;
        await auditAdminAction(res, `rename-client:${req.params.clientId}`, body.to, tenantId, {
          merge: merged === true, memories, events, source: source ?? null
        });
      }
      res.json({ tenantId, ...result });
    } catch (error) {
      if (error instanceof ClientInUseError) {
        res.status(409).json({ error: error.message });
        return;
      }
      throw error;
    }
  }));

  app.patch("/v1/admin/clients/:clientId", asyncRoute(async (req, res) => {
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    if (!(await mayEditCatalog(req, res, tenantId))) { res.status(403).json(CLIENT_EDIT_REFUSAL.body); return; }
    if (Object.prototype.hasOwnProperty.call(req.body ?? {}, "status")) {
      if (!(await callerIsOwnerOrAdmin(res, tenantId))) throw new CatalogRemovalRefusal();
      res.status(400).json({ error: "Use the archive route to change client status" }); return;
    }
    const body = z
      .object({
        tenantId: z.string().optional(),
        name: z.string().trim().min(1).max(200).optional(),
        notes: z.string().trim().max(2000).optional(),
        kind: z.enum(CLIENT_KINDS).optional(),
        stage: z.enum(CLIENT_STAGES).nullable().optional(),
        domains: clientDomainsSchema.optional(),
        commonRepo: repoNameSchema.optional()
      })
      .refine((value) => value.name !== undefined || value.notes !== undefined || value.kind !== undefined || value.stage !== undefined || value.domains !== undefined || value.commonRepo !== undefined, {
        message: "supply name, notes, kind, stage, domains or commonRepo"
      })
      .parse(req.body ?? {});
    const result = await repo.updateClient({ ...body, tenantId, clientId: req.params.clientId, actor: await catalogActor(req, res, tenantId) });
    const audit = clientPatchAudit(req.params.clientId, body);
    await auditAdminAction(res, audit.action, audit.target, tenantId);
    res.json({ tenantId, ...result });
  }));

  app.post("/v1/admin/clients/:clientId/archive", asyncRoute(async (req, res) => {
    const editor = await clientEditor(req, res);
    if (!editor) return;
    const body = z.object({ tenantId: z.string().optional(), archived: z.boolean().optional() }).parse(req.body ?? {});
    const tenantId = editor.administrator ? adminTenant(req, res) : editor.tenantId;
    if (!tenantId) return;
    const result = await repo.archiveClient({ tenantId, clientId: req.params.clientId, archived: body.archived, actor: await catalogActor(req, res, tenantId) });
    await auditAdminAction(res, `archive-client:${req.params.clientId}`, String(body.archived !== false), tenantId);
    res.json({ tenantId, ...result });
  }));

  app.delete("/v1/admin/clients/:clientId", asyncRoute(async (req, res) => {
    const editor = await clientEditor(req, res);
    if (!editor) return;
    const query = z.object({ tenantId: z.string().optional() }).parse(req.query);
    void query;
    const tenantId = editor.administrator ? adminTenant(req, res) : editor.tenantId;
    if (!tenantId) return;
    try {
      const result = await repo.deleteClient({ tenantId, clientId: req.params.clientId, actorUserId: (await catalogActor(req, res, tenantId)).userId });
      await auditAdminAction(res, `delete-client:${req.params.clientId}`, tenantId, tenantId);
      res.json({ tenantId, ...result });
    } catch (error) {
      if (error instanceof ClientInUseError) {
        res.status(409).json({ error: error.message });
        return;
      }
      throw error;
    }
  }));

  app.post("/v1/admin/clients/backfill", asyncRoute(async (req, res) => {
    if (!requireFullAccess(res)) return;
    const body = z.object({ tenantId: z.string().optional(), apply: z.boolean().optional() }).parse(req.body ?? {});
    const tenantId = adminTenant(req, res);
    if (!tenantId) return;
    const result = await repo.backfillClients({ tenantId, apply: body.apply });
    res.json({ tenantId, ...result });
  }));

  app.post("/v1/admin/clients/assign", asyncRoute(async (req, res) => {
    if (!requireFullAccess(res)) return;
    const body = z
      .object({
        tenantId: z.string().optional(),
        clientId: z.string().trim().min(1).optional(),
        projectIds: z.array(z.string().trim().min(1)).min(1),
        apply: z.boolean().optional(),
        unassign: z.boolean().optional(),
        reassign: z.boolean().optional()
      })
      .parse(req.body);
    const tenantId = adminTenant(req, res);
    if (!tenantId) return;
    if (!body.unassign && !body.clientId) {
      res.status(400).json({ error: "clientId is required unless unassign is true" });
      return;
    }
    const result = await repo.assignClient({ ...body, clientId: body.clientId ?? "", tenantId, setBy: actorName(res) });
    if (body.apply) {
      await auditAdminAction(
        res,
        body.unassign ? "unassign-client" : `assign-client:${body.clientId}`,
        body.projectIds.join(","),
        tenantId
      );
    }
    res.json({ tenantId, ...result });
  }));

  app.get("/v1/me", asyncRoute(async (req, res) => {
    const auth = res.locals.auth as AuthAccess | undefined;
    if (auth?.kind === "project") {
      res.status(403).json({ error: "This route needs a user credential or the admin key" });
      return;
    }
    if (authIsDisabled()) {
      res.json({ userId: "local", tenantId: "default", role: null, fullAccess: true, isOwner: true, kind: "local" });
      return;
    }
    const named = typeof req.query.tenantId === "string" ? req.query.tenantId.trim() : "";
    if (auth?.kind === "admin") {
      res.json({ userId: null, tenantId: named || null, role: null, fullAccess: true, isOwner: true, kind: "admin" });
      return;
    }
    const tenantId = auth?.tenantId?.trim() || named || null;
    const isOwner = tenantId ? await callerIsOwner(res, tenantId) : false;
    res.json({ userId: auth?.userId ?? null, tenantId, role: auth?.role ?? null, fullAccess: auth?.fullAccess === true, isOwner, kind: "user" });
  }));

  app.get("/v1/tags", asyncRoute(async (req, res) => {
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    const query = z.object({
      tenantId: z.string().optional(),
      namespace: z.enum(TAG_NAMESPACES).optional(),
      q: z.string().max(200).optional(),
      includeArchived: z.enum(["true", "false"]).optional()
    }).parse(req.query);
    const tags = await listTags(clients.pool, tenantId, { namespace: query.namespace, q: query.q, includeArchived: query.includeArchived === "true" });
    res.json({ tenantId, tags });
  }));

  app.post("/v1/tags", asyncRoute(async (req, res) => {
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    if (!(await callerIsOwnerOrAdmin(res, tenantId))) {
      res.status(403).json({ error: "Only an owner or an administrator adds tags", code: "owner_only" });
      return;
    }
    const body = z.object({
      tenantId: z.string().optional(),
      namespace: z.enum(MANAGED_NAMESPACES),
      slug: z.string().trim().regex(TAG_SLUG, "slug: lowercase letters, digits, dot, underscore or hyphen, at most 64"),
      label: z.string().trim().min(1).max(200)
    }).parse(req.body);
    const { tag, created } = await createTag(clients.pool, tenantId, { namespace: body.namespace, slug: body.slug, label: body.label }, actorName(res));
    if (!created) {
      res.status(409).json({ error: `Tag ${tag.tag} already exists`, code: "tag_exists", tag });
      return;
    }
    res.status(201).json({ tag });
  }));

  app.patch("/v1/tags/:namespace/:slug", asyncRoute(async (req, res) => {
    const tenantId = scopedTenant(req, res);
    if (!tenantId) return;
    if (!(await callerIsOwnerOrAdmin(res, tenantId))) {
      res.status(403).json({ error: "Only an owner or an administrator archives or restores tags", code: "owner_only" });
      return;
    }
    const namespace = z.enum(MANAGED_NAMESPACES).safeParse(req.params.namespace);
    if (!namespace.success) {
      res.status(400).json({ error: "Only kind, team and topic tags are archived here; client and product tags follow their catalogs" });
      return;
    }
    const body = z.object({ tenantId: z.string().optional(), status: z.enum(["active", "archived"]) }).parse(req.body);
    const tag = await setTagStatus(clients.pool, tenantId, namespace.data, req.params.slug, body.status);
    if (!tag) {
      res.status(404).json({ error: "Tag not found" });
      return;
    }
    res.json({ tag });
  }));

  app.post("/v1/admin/expiry/backfill", asyncRoute(async (req, res) => {
    if (!requireFullAccess(res)) return;
    const body = z
      .object({
        tenantId: z.string().optional(),
        agentIdLike: z.string().optional(),
        olderThanDays: z.number().int().min(0).max(3650).optional(),
        neverRetrievedOnly: z.boolean().optional(),
        ttlDays: z.number().int().min(1).max(3650).optional(),
        clear: z.boolean().optional(),
        apply: z.boolean().optional()
      })
      .parse(req.body);
    const tenantId = adminTenant(req, res);
    if (!tenantId) return;
    const result = await repo.backfillExpiry({ ...body, tenantId });
    if (body.apply) await auditAdminAction(res, `expiry-backfill:${tenantId}`, String(result.updated ?? 0), tenantId);
    res.json({ tenantId, ...result });
  }));

  app.get("/v1/admin/expiry-review", asyncRoute(async (req, res) => {
    if (!requireFullAccess(res)) return;
    const scope = z.object({ tenantId: z.string().optional(), withinDays: z.coerce.number().int().min(1).max(365).optional() }).parse(req.query);
    const tenantId = adminTenant(req, res);
    if (!tenantId) return;
    res.json({ tenantId, ...(await repo.expiryReview({ tenantId, withinDays: scope.withinDays ?? 30 })) });
  }));

  app.get("/v1/admin/client-versions", asyncRoute(async (req, res) => {
    if (!requireFullAccess(res)) return;
    const query = z
      .object({ tenantId: z.string().optional(), sinceDays: z.coerce.number().int().min(1).max(365).optional() })
      .parse(req.query);
    const rows = await repo.clientVersions(query);
    res.json({
      minClientVersion: MIN_CLIENT_VERSION,
      serverVersion: SERVER_VERSION,
      sinceDays: query.sinceDays ?? 14,
      count: rows.length,
      rows: rows.map((row) => {
        const latest = row.latest_version ? String(row.latest_version) : "";
        const fromPlugin = row.from_plugin === true;
        const reported = Boolean(latest);
        const outdated = reported && compareVersions(latest, MIN_CLIENT_VERSION) < 0;
        const silentPlugin = !reported && fromPlugin;
        return {
          ...row,
          latest_version: latest || null,
          reported,
          fromPlugin,
          outdated,
          silentPlugin,
          needsAttention: outdated || silentPlugin
        };
      })
    });
  }));

  app.get("/v1/admin/scope-breakdown", asyncRoute(async (req, res) => {
    if (!requireFullAccess(res)) return;
    const scope = z.object({ tenantId: z.string().optional(), projectId: z.string().optional() }).parse(req.query);
    const tenantId = adminTenant(req, res);
    if (!tenantId) return;
    const rows = await repo.scopeBreakdown({ ...scope, tenantId });
    res.json({ scope: { ...scope, tenantId }, count: rows.length, rows });
  }));

  const answerStats = asyncRoute(async (req, res) => {
    const raw = ((req.method === "POST" ? req.body : req.query) ?? {}) as Record<string, unknown>;
    const named = { ...raw, tenantId: raw.tenantId ?? raw.tenant_id, projectId: raw.projectId ?? raw.project_id };
    const scope = req.method === "POST" ? scopeSchema.parse(named) : scopeSchema.partial().parse(named);
    const auth = res.locals.auth as AuthAccess | undefined;
    const actor = actorUserId(res);
    const personal = scope.projectId?.startsWith("personal/") === true;
    if (personal && scope.projectId !== `personal/${actor}`) {
      res.status(403).json({ error: "Personal memory stats are available only to their owner" });
      return;
    }
    const limited = auth !== undefined && auth.fullAccess !== true;
    if (limited && !scope.projectId) {
      res.status(403).json({ error: "projectId is required for this credential" });
      return;
    }
    if (limited && !personal && !byIdProjectAllowed(auth, scope.projectId)) {
      res.status(403).json({ error: `This credential has no read grant for project "${scope.projectId}"` });
      return;
    }
    res.json(await repo.stats({ ...scope, ...(limited ? { tenantId: scope.tenantId?.trim() || "default" } : {}), actorUserId: actor }));
  });
  app.get("/v1/stats", answerStats);
  app.post("/v1/stats", answerStats);

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof RegistryInputError) {
      res.status(400).json({ error: error.message });
      return;
    }
    if (error instanceof ClientNotRegisteredError || error instanceof PersonalProjectRenameError) {
      res.status(400).json({ error: error.message });
      return;
    }
    const catalog = catalogRefusalOf(error);
    if (catalog) {
      res.status(catalog.status).json(catalog.body);
      return;
    }
    if (error instanceof z.ZodError) {
      res.status(400).json({ error: "Validation failed", issues: error.issues });
      return;
    }
    if (error && typeof error === "object" && "code" in error) {
      const code = (error as { code?: string }).code;
      if (code === "23503") {
        res.status(400).json({ error: "Referenced memory does not exist" });
        return;
      }
      if (code === "22P02") {
        res.status(400).json({ error: "Invalid identifier format" });
        return;
      }
    }
    const mapped = permanentFailureStatus(error);
    if (mapped) {
      res.status(mapped.status).json(mapped.body);
      return;
    }
    const message = error instanceof Error ? error.message : "Unknown error";
    res.status(500).json({ error: message });
  });

  return app;
}
