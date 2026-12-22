import { hourlyLimitFromEnv } from "./hourly-limit";
import { createOpenAIEmbedder, openaiEnvNames, openaiFromEnv, type OpenAIConfig } from "./openai-provider";

export interface EmbeddingConfig {
  model: string;
  region: string;
  embed?: (texts: string[], kind: "query" | "document") => Promise<number[][]>;
}

export const DEFAULT_DECISIONS_MODEL = "gemini-decision-2";

export function decisionsModel(configured?: unknown): string {
  if (typeof configured !== "string" || !configured.trim()) return DEFAULT_DECISIONS_MODEL;
  const name = configured.trim().replace(/^models\//, "").trim();
  if (!name || name.startsWith("models/")) {
    throw new Error('MEMORY_DECISIONS_MODEL must be a model name with at most one leading "models/" prefix');
  }
  return name;
}

export interface RerankConfig {
  enabled: boolean;
  top: number;
  timeoutMs: number;
}

export interface ConsolidationConfig {
  enabled: boolean;
  intervalMs: number;
  batch: number;
  expirySweep: boolean;
  purgeDeletedAfterHours: number;
  purgeIntervalMs: number;
  dedupeIntervalMs: number;
  expiryBackfillIntervalMs: number;
  archiveIntervalMs: number;
  dedupeSimilarity: number;
  dedupeMaxItems: number;
  dedupeMaxPairs: number;
}

export interface DistillConfig {
  provider?: "bedrock" | "openai";
  model: string;
  openai?: OpenAIConfig;
  dailyCalls: number;
  idleMs: number;
  intervalMs: number;
  endpoint?: string;
  runLimitMs?: number;
}

export interface GeminiConfig {
  apiKey?: string;
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 5 * 60_000;

export interface ProjectBackfillConfig {
  legacyProjectId?: string;
  targetProjectId?: string;
}

export interface ProjectApiKeyConfig {
  tenantId?: string;
  projectId: string;
  apiKey: string;
}

export interface GrantConfig {
  scope: "company" | "client" | "project";
  target?: string;
  access: "read" | "write" | "admin";
}

export interface UserApiKeyConfig {
  tenantId?: string;
  userId: string;
  apiKey: string;
  role?: string;
  fullAccess?: boolean;
  projectIds?: string[];
  grants?: GrantConfig[];
}

export function grantsNothing(entry: Pick<UserApiKeyConfig, "grants" | "projectIds">): boolean {
  return (entry.grants !== undefined || entry.projectIds !== undefined) && !entry.grants?.length && !entry.projectIds?.length;
}

export const SCOPE_LEVELS = ["company", "client", "project", "session", "private", "personal"] as const;
export type ScopeLevel = (typeof SCOPE_LEVELS)[number];
export type ScopeNumberConfig = Record<ScopeLevel, number>;

export const DEFAULT_ROW_OWNER = "agent";

export const DEFAULT_COMPANY_READ_ROLES = ["*"];
export const DEFAULT_COMPANY_WRITE_ROLES = ["ceo", "coo", "cto", "admin"];
export const DEFAULT_SCOPE_IMPORTANCE_FLOORS: ScopeNumberConfig = {
  company: 0.85,
  client: 0.7,
  project: 0.55,
  session: 0,
  private: 0,
  personal: 0
};
export const DEFAULT_SCOPE_RANK_BOOST: ScopeNumberConfig = {
  company: 1.15,
  client: 1.08,
  project: 1.0,
  session: 0.9,
  private: 1.0,
  personal: 1.0
};

export interface AppConfig {
  port: number;
  apiKey?: string;
  projectApiKeys: ProjectApiKeyConfig[];
  userApiKeys: UserApiKeyConfig[];
  allowUnauthenticated?: boolean;
  companyReadRoles: string[];
  companyWriteRoles: string[];
  defaultRowOwner: string;
  enforceClientRegistry: boolean;
  runtimeSecretId?: string;
  credentialTtlMs: number;
  scopeImportanceFloors: ScopeNumberConfig;
  scopeRankBoost: ScopeNumberConfig;
  searchRanking?: "rrf" | "linear";
  databaseUrl?: string;
  databaseHost: string;
  databasePort: number;
  databaseName: string;
  databaseUser: string;
  databasePassword: string;
  redisUrl?: string;
  redisHost: string;
  redisPort: number;
  redisPassword?: string;
  embeddingDim: number;
  embedding?: EmbeddingConfig;
  rerank: RerankConfig;
  projectBackfill: ProjectBackfillConfig;
  consolidation: ConsolidationConfig;
  distill: DistillConfig;
  requestTimeoutMs?: number;
  gemini: GeminiConfig;
  decisions?: { model: string; dailyCalls: number; pricePerMtok: number };
  answer?: { model?: string; models?: string[] };
  conversation?: { hourlyCalls: number };
}

function numberFromEnv(name: string, fallback: number): number {
  const value = process.env[name];
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function optional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function nonNegativeIntFromEnv(name: string, fallback: number): number {
  const value = optional(process.env[name]);
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return Number(value);
}

function floatFromEnv(name: string, fallback: number, min = 0, max = 1): number {
  const value = process.env[name];
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be a number between ${min} and ${max}`);
  }
  return parsed;
}

function boolFromEnv(name: string, fallback: boolean): boolean {
  const value = optional(process.env[name])?.toLowerCase();
  if (value === undefined) return fallback;
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  throw new Error(`${name} must be a boolean (true/false)`);
}

function distillProviderFromEnv(): DistillConfig["provider"] {
  const provider = optional(process.env.MEMORY_DISTILL_PROVIDER)?.toLowerCase();
  if (provider === undefined) return undefined;
  if (provider !== "bedrock") throw new Error('MEMORY_DISTILL_PROVIDER must be "bedrock" or unset');
  return provider;
}

function refuseBedrockAndOpenAI(openai: OpenAIConfig | undefined, provider: DistillConfig["provider"]): void {
  if (!openai) return;
  const bedrock: string[] = [];
  const embeddingModel = optional(process.env.MEMORY_EMBEDDING_MODEL);
  if (embeddingModel && embeddingModel !== "off") bedrock.push("MEMORY_EMBEDDING_MODEL");
  if (provider) bedrock.push("MEMORY_DISTILL_PROVIDER");
  if (optional(process.env.MEMORY_DISTILL_MODEL)) bedrock.push("MEMORY_DISTILL_MODEL");
  if (!bedrock.length) return;
  throw new Error(
    `${bedrock.join(", ")} names an Amazon Bedrock model, and the OpenAI-compatible settings ` +
      `(${openaiEnvNames().join(", ")}) name a server; set one or the other, not both`
  );
}

function stringArrayFromEnv(name: string, fallback: string[]): string[] {
  const value = optional(process.env[name]);
  if (!value) return fallback;

  if (value.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error(`${name} must be valid JSON or a comma-separated list`);
    }
    if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string")) {
      throw new Error(`${name} JSON value must be an array of strings`);
    }
    return parsed.map((entry) => entry.trim()).filter(Boolean);
  }

  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function scopedNumberConfigFromEnv(
  jsonName: string,
  individualPrefix: string,
  fallback: ScopeNumberConfig,
  min: number,
  max: number
): ScopeNumberConfig {
  const merged: ScopeNumberConfig = { ...fallback };
  const value = optional(process.env[jsonName]);

  if (value) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error(`${jsonName} must be valid JSON`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`${jsonName} must be a JSON object`);
    }
    const record = parsed as Record<string, unknown>;
    for (const scope of SCOPE_LEVELS) {
      if (record[scope] === undefined) continue;
      const parsedValue = Number(record[scope]);
      if (!Number.isFinite(parsedValue) || parsedValue < min || parsedValue > max) {
        throw new Error(`${jsonName}.${scope} must be a number between ${min} and ${max}`);
      }
      merged[scope] = parsedValue;
    }
  }

  for (const scope of SCOPE_LEVELS) {
    merged[scope] = floatFromEnv(`${individualPrefix}_${scope.toUpperCase()}`, merged[scope], min, max);
  }

  return merged;
}

function parseProjectApiKeys(raw: string | undefined): ProjectApiKeyConfig[] {
  const value = optional(raw);
  if (!value) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("MEMORY_PROJECT_API_KEYS_JSON must be valid JSON");
  }

  if (Array.isArray(parsed)) {
    const keys: ProjectApiKeyConfig[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      const projectId = typeof record.projectId === "string" ? record.projectId : typeof record.project_id === "string" ? record.project_id : "";
      const apiKey =
        typeof record.apiKey === "string"
          ? record.apiKey
          : typeof record.api_key === "string"
            ? record.api_key
            : typeof record.key === "string"
              ? record.key
              : "";
      const tenantId = typeof record.tenantId === "string" ? record.tenantId : typeof record.tenant_id === "string" ? record.tenant_id : undefined;
      if (projectId && apiKey) keys.push(tenantId ? { tenantId, projectId, apiKey } : { projectId, apiKey });
    }
    return keys;
  }

  if (parsed && typeof parsed === "object") {
    const keys: ProjectApiKeyConfig[] = [];
    for (const [scope, apiKey] of Object.entries(parsed as Record<string, unknown>)) {
      const [tenantId, projectId] = scope.includes("/") ? scope.split("/", 2) : ["", scope];
      if (typeof apiKey === "string" && projectId) {
        keys.push(tenantId ? { tenantId, projectId, apiKey } : { projectId, apiKey });
      }
    }
    return keys;
  }

  throw new Error("MEMORY_PROJECT_API_KEYS_JSON must be a JSON object or array");
}

function stringValue(record: Record<string, unknown>, names: string[]): string | undefined {
  for (const name of names) {
    const value = record[name];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function booleanValue(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on", "full", "admin"].includes(normalized)) return true;
  if (["0", "false", "no", "off", "user", "none"].includes(normalized)) return false;
  return undefined;
}

function stringListValue(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.map((entry) => (typeof entry === "string" ? entry.trim() : "")).filter(Boolean);
  if (typeof value === "string") return value.split(",").map((entry) => entry.trim()).filter(Boolean);
  return undefined;
}

const GRANT_SCOPES = new Set(["company", "client", "project"]);
const GRANT_ACCESS = new Set(["read", "write", "admin"]);

export function parseGrants(raw: unknown): GrantConfig[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new Error("grants must be an array");
  const grants: GrantConfig[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("each grant must be an object");
    const record = entry as Record<string, unknown>;
    const scope = String(record.scope ?? "").trim().toLowerCase();
    const access = String(record.access ?? "").trim().toLowerCase();
    const target = stringValue(record, ["target", "targetId", "target_id", "clientId", "client_id", "projectId", "project_id"]);
    if (!GRANT_SCOPES.has(scope)) throw new Error(`grant scope must be one of company, client, project (got "${scope}")`);
    if (!GRANT_ACCESS.has(access)) throw new Error(`grant access must be one of read, write, admin (got "${access}")`);
    if (scope !== "company" && !target) throw new Error(`a ${scope} grant requires a target`);
    grants.push({
      scope: scope as GrantConfig["scope"],
      access: access as GrantConfig["access"],
      ...(target ? { target } : {})
    });
  }
  return grants;
}

export function parseUserApiKeys(raw: string | undefined): UserApiKeyConfig[] {
  const value = optional(raw);
  if (!value) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("MEMORY_USER_API_KEYS_JSON must be valid JSON");
  }

  const fromRecord = (record: Record<string, unknown>, fallbackScope?: string): UserApiKeyConfig | undefined => {
    const [fallbackTenantId, fallbackUserId] = fallbackScope?.includes("/") ? fallbackScope.split("/", 2) : ["", fallbackScope ?? ""];
    const userId = stringValue(record, ["userId", "user_id", "id"]) ?? fallbackUserId?.trim();
    const apiKey = stringValue(record, ["apiKey", "api_key", "key", "secret"]);
    const tenantId = stringValue(record, ["tenantId", "tenant_id"]) ?? fallbackTenantId?.trim();
    if (!userId || !apiKey) return undefined;
    const role = stringValue(record, ["role", "accessRole", "access_role"]);
    const fullAccess = booleanValue(record.fullAccess ?? record.full_access);
    const projectIds = stringListValue(record.projectIds ?? record.project_ids);
    const grants = parseGrants(record.grants);
    return {
      ...(tenantId ? { tenantId } : {}),
      userId,
      apiKey,
      ...(role ? { role } : {}),
      ...(fullAccess === undefined ? {} : { fullAccess }),
      ...(projectIds ? { projectIds } : {}),
      ...(grants ? { grants } : {})
    };
  };

  if (Array.isArray(parsed)) {
    return parsed
      .map((entry) => (entry && typeof entry === "object" && !Array.isArray(entry) ? fromRecord(entry as Record<string, unknown>) : undefined))
      .filter((entry): entry is UserApiKeyConfig => Boolean(entry));
  }

  if (parsed && typeof parsed === "object") {
    const keys: UserApiKeyConfig[] = [];
    for (const [scope, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof entry === "string") {
        const [tenantId, userId] = scope.includes("/") ? scope.split("/", 2) : ["", scope];
        if (userId.trim() && entry.trim()) {
          keys.push({
            ...(tenantId.trim() ? { tenantId: tenantId.trim() } : {}),
            userId: userId.trim(),
            apiKey: entry.trim()
          });
        }
        continue;
      }
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const parsedEntry = fromRecord(entry as Record<string, unknown>, scope);
        if (parsedEntry) keys.push(parsedEntry);
      }
    }
    return keys;
  }

  throw new Error("MEMORY_USER_API_KEYS_JSON must be a JSON object or array");
}

export function normalizeScopeLevel(scopeLevel?: ScopeLevel): ScopeLevel {
  return scopeLevel ?? "project";
}

export function scopeImportanceFloor(config: Partial<Pick<AppConfig, "scopeImportanceFloors">>, scopeLevel: ScopeLevel): number {
  return config.scopeImportanceFloors?.[scopeLevel] ?? DEFAULT_SCOPE_IMPORTANCE_FLOORS[scopeLevel];
}

export function applyScopeImportanceFloor(
  suppliedImportance: number | undefined,
  scopeLevel: ScopeLevel,
  config: Partial<Pick<AppConfig, "scopeImportanceFloors">>
): number {
  return Math.max(suppliedImportance ?? 0.5, scopeImportanceFloor(config, scopeLevel));
}

export function scopeRankBoost(config: Partial<Pick<AppConfig, "scopeRankBoost">>, scopeLevel: ScopeLevel): number {
  return config.scopeRankBoost?.[scopeLevel] ?? DEFAULT_SCOPE_RANK_BOOST[scopeLevel];
}

export const FILE_SECRET_PREFIX = "file:";

export const PLACEHOLDER_SECRET_PREFIX = "replace-with-";

export function startRefusal(config: AppConfig): string | undefined {
  const passwordIn = (url: string) => {
    try { return decodeURIComponent(new URL(url).password); } catch { return undefined; }
  };
  const secrets: Array<[string, Array<string | undefined>]> = [
    ["MEMORY_API_KEY", [config.apiKey]],
    ["MEMORY_USER_API_KEYS_JSON", config.userApiKeys.map((entry) => entry.apiKey)],
    ["MEMORY_PROJECT_API_KEYS_JSON", config.projectApiKeys.map((entry) => entry.apiKey)],
    config.databaseUrl ? ["DATABASE_URL", [passwordIn(config.databaseUrl)]] : ["POSTGRES_PASSWORD or DATABASE_PASSWORD", [config.databasePassword]],
    config.redisUrl ? ["REDIS_URL", [passwordIn(config.redisUrl)]] : ["REDIS_PASSWORD", [config.redisPassword]]
  ];
  const placeholder = secrets.find(([, values]) => values.some((value) => value?.startsWith(PLACEHOLDER_SECRET_PREFIX)));
  if (placeholder) {
    return `${placeholder[0]} holds a placeholder that starts with "${PLACEHOLDER_SECRET_PREFIX}". Generate a real secret.`;
  }
  if (config.userApiKeys.length && config.runtimeSecretId?.trim().startsWith(FILE_SECRET_PREFIX)) {
    return "MEMORY_USER_API_KEYS_JSON (or MEMORY_USER_API_KEYS) cannot be set while MEMORY_RUNTIME_SECRET_ID names a file: the user " +
      "keys live in that file. Remove the setting and create the users through POST /v1/admin/users.";
  }
  if (!config.apiKey && !config.userApiKeys.length && !config.projectApiKeys.length && !config.allowUnauthenticated) {
    return "No API key is configured, so every caller would be trusted. Set MEMORY_API_KEY, MEMORY_USER_API_KEYS_JSON or " +
      "MEMORY_PROJECT_API_KEYS_JSON. For local development only, set MEMORY_ALLOW_UNAUTHENTICATED=true.";
  }
  return undefined;
}

export function getConfig(): AppConfig {
  const databaseUrl = optional(process.env.DATABASE_URL);
  const redisUrl = optional(process.env.REDIS_URL);
  const databasePassword = optional(process.env.POSTGRES_PASSWORD) ?? optional(process.env.DATABASE_PASSWORD);

  if (!databaseUrl && !databasePassword) {
    throw new Error("POSTGRES_PASSWORD or DATABASE_URL is required");
  }

  const embeddingModel = optional(process.env.MEMORY_EMBEDDING_MODEL);
  const openai = openaiFromEnv();
  const distillProvider = distillProviderFromEnv();
  refuseBedrockAndOpenAI(openai, distillProvider);
  const embedding: EmbeddingConfig | undefined = openai?.embeddingModel
    ? { model: openai.embeddingModel, region: "", embed: createOpenAIEmbedder(openai, openai.embeddingModel) }
    : embeddingModel && embeddingModel !== "off"
      ? { model: embeddingModel, region: optional(process.env.AWS_REGION) ?? "ap-south-1" }
      : undefined;

  const gemini: GeminiConfig = {
    apiKey: optional(process.env.GEMINI_API_KEY)
  };

  return {
    port: numberFromEnv("PORT", 8080),
    apiKey: optional(process.env.MEMORY_API_KEY),
    projectApiKeys: parseProjectApiKeys(process.env.MEMORY_PROJECT_API_KEYS_JSON ?? process.env.MEMORY_PROJECT_API_KEYS),
    userApiKeys: parseUserApiKeys(process.env.MEMORY_USER_API_KEYS_JSON ?? process.env.MEMORY_USER_API_KEYS),
    allowUnauthenticated: boolFromEnv("MEMORY_ALLOW_UNAUTHENTICATED", false),
    companyReadRoles: stringArrayFromEnv("MEMORY_COMPANY_READ_ROLES", DEFAULT_COMPANY_READ_ROLES).map((role) => role.toLowerCase()),
    companyWriteRoles: stringArrayFromEnv("MEMORY_COMPANY_WRITE_ROLES", DEFAULT_COMPANY_WRITE_ROLES).map((role) => role.toLowerCase()),
    defaultRowOwner: optional(process.env.MEMORY_DEFAULT_ROW_OWNER) ?? DEFAULT_ROW_OWNER,
    enforceClientRegistry: boolFromEnv("MEMORY_ENFORCE_CLIENT_REGISTRY", false),
    runtimeSecretId: optional(process.env.MEMORY_RUNTIME_SECRET_ID),
    credentialTtlMs: numberFromEnv("MEMORY_CREDENTIAL_TTL_MS", 60_000),
    scopeImportanceFloors: scopedNumberConfigFromEnv(
      "MEMORY_SCOPE_IMPORTANCE_FLOORS",
      "MEMORY_SCOPE_IMPORTANCE_FLOOR",
      DEFAULT_SCOPE_IMPORTANCE_FLOORS,
      0,
      1
    ),
    scopeRankBoost: scopedNumberConfigFromEnv("MEMORY_SCOPE_RANK_BOOST", "MEMORY_SCOPE_RANK_BOOST", DEFAULT_SCOPE_RANK_BOOST, 0, 10),
    searchRanking: optional(process.env.MEMORY_SEARCH_RANKING)?.toLowerCase() === "linear" ? "linear" : "rrf",
    databaseUrl,
    databaseHost: optional(process.env.DATABASE_HOST) ?? optional(process.env.POSTGRES_HOST) ?? "localhost",
    databasePort: numberFromEnv("DATABASE_PORT", numberFromEnv("POSTGRES_PORT", 5432)),
    databaseName: optional(process.env.POSTGRES_DB) ?? optional(process.env.DATABASE_NAME) ?? "agent_memory",
    databaseUser: optional(process.env.POSTGRES_USER) ?? optional(process.env.DATABASE_USER) ?? "agent_memory",
    databasePassword: databasePassword ?? "",
    redisUrl,
    redisHost: optional(process.env.REDIS_HOST) ?? "localhost",
    redisPort: numberFromEnv("REDIS_PORT", 6379),
    redisPassword: optional(process.env.REDIS_PASSWORD),
    embeddingDim: numberFromEnv("MEMORY_EMBEDDING_DIM", 1024),
    embedding,
    rerank: {
      enabled: optional(process.env.MEMORY_RERANK) === "on",
      top: Math.min(Math.max(numberFromEnv("MEMORY_RERANK_TOP", 8), 2), 20),
      timeoutMs: Math.min(Math.max(numberFromEnv("MEMORY_RERANK_TIMEOUT_MS", 900), 100), 5000)
    },
    projectBackfill: {
      legacyProjectId: optional(process.env.MEMORY_LEGACY_PROJECT_ID),
      targetProjectId: optional(process.env.MEMORY_PROJECT_BACKFILL_ID)
    },
    consolidation: {
      enabled: boolFromEnv("MEMORY_CONSOLIDATION_ENABLED", true),
      intervalMs: numberFromEnv("MEMORY_CONSOLIDATION_INTERVAL_MS", 60_000),
      batch: numberFromEnv("MEMORY_CONSOLIDATION_BATCH", 5),
      expirySweep: boolFromEnv("MEMORY_CONSOLIDATION_EXPIRY_SWEEP", true),
      purgeDeletedAfterHours: numberFromEnv("MEMORY_PURGE_DELETED_AFTER_HOURS", 72),
      purgeIntervalMs: numberFromEnv("MEMORY_PURGE_INTERVAL_MS", 3_600_000),
      dedupeIntervalMs: nonNegativeIntFromEnv("MEMORY_DEDUPE_INTERVAL_MS", 86_400_000),
      expiryBackfillIntervalMs: nonNegativeIntFromEnv("MEMORY_EXPIRY_BACKFILL_INTERVAL_MS", 86_400_000),
      archiveIntervalMs: nonNegativeIntFromEnv("MEMORY_ARCHIVE_INTERVAL_MS", 86_400_000),
      dedupeSimilarity: floatFromEnv("MEMORY_DEDUPE_SIMILARITY", 0.95),
      dedupeMaxItems: numberFromEnv("MEMORY_DEDUPE_MAX_ITEMS", 2_000),
      dedupeMaxPairs: numberFromEnv("MEMORY_DEDUPE_MAX_PAIRS", 500)
    },
    distill: {
      provider: openai?.chatModel ? "openai" : distillProvider,
      model: openai?.chatModel ?? optional(process.env.MEMORY_DISTILL_MODEL) ?? "global.anthropic.claude-haiku-5-5",
      ...(openai ? { openai } : {}),
      dailyCalls: numberFromEnv("MEMORY_DISTILL_DAILY_CALLS", 200),
      idleMs: numberFromEnv("MEMORY_DISTILL_IDLE_MS", 1_800_000),
      intervalMs: numberFromEnv("MEMORY_DISTILL_INTERVAL_MS", 300_000),
      endpoint: optional(process.env.MEMORY_DISTILL_ENDPOINT)
    },
    requestTimeoutMs: numberFromEnv("MEMORY_REQUEST_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS),
    gemini,
    decisions: {
      model: decisionsModel(process.env.MEMORY_DECISIONS_MODEL),
      dailyCalls: numberFromEnv("MEMORY_DECISIONS_DAILY_CALLS", 2000),
      pricePerMtok: floatFromEnv("MEMORY_DECISIONS_PRICE_PER_MTOK", 0.10, 0, Number.MAX_SAFE_INTEGER)
    },
    answer: answerFromEnv(),
    conversation: { hourlyCalls: hourlyLimitFromEnv("MEMORY_CONVERSATION_HOURLY_CALLS", 400) }
  };
}

function answerFromEnv(): { model?: string; models?: string[] } | undefined {
  const model = optional(process.env.MEMORY_ANSWER_MODEL);
  const models = (process.env.MEMORY_ANSWER_MODELS ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  if (!model && !models.length) return undefined;
  return { ...(model ? { model } : {}), ...(models.length ? { models } : {}) };
}
