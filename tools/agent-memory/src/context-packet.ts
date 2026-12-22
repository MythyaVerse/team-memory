import type { MemoryType, ReadLevel } from "./repository";

export const CONTEXT_PACKET_INTENTS = [
  "session_start",
  "planning",
  "implementation",
  "review",
  "codify",
  "handoff",
  "generic"
] as const;

export type ContextPacketIntent = (typeof CONTEXT_PACKET_INTENTS)[number];

export interface ContextPacketRequest {
  tenantId?: string;
  userId?: string;
  projectId?: string;
  readLevel?: ReadLevel;
  query?: string;
  sessionId?: string;
  contextIntent?: ContextPacketIntent;
  contextBudgetChars?: number;
  limit?: number;
  maxItems?: number;
  maxItemChars?: number;
  mode?: string;
  intent?: string;
  params?: Record<string, unknown>;
}

export interface ContextPacketItem {
  id?: string;
  memoryType: MemoryType | "structured" | "unknown";
  scopeLevel?: string;
  projectId?: string;
  summary?: string;
  content?: string;
  source?: string;
  importance?: number;
  confidence?: number;
  status?: string;
  effectiveDate?: string;
  createdAt?: string;
  score?: number;
  factors?: Record<string, number | string>;
}

export interface ContextPacketGroup {
  count: number;
  items: ContextPacketItem[];
}

export interface ContextPacket {
  packetVersion: 1;
  kind: "bounded_context_packet";
  contextIntent: ContextPacketIntent;
  query: string | null;
  scope: {
    tenantId?: string;
    projectId?: string;
    readLevel: ReadLevel;
  };
  routing: {
    recallMode: string | null;
    structuredIntent: string | null;
    reason: string | null;
    nextActions: string[];
  };
  budget: {
    requestedChars: number;
    usedChars: number;
    maxItems: number;
    maxItemChars: number;
    truncated: boolean;
    omittedItems: number;
  };
  workingMemory: unknown | null;
  groups: Record<string, ContextPacketGroup>;
  audit: {
    generatedAt: string;
    source: "agent-memory";
    resultCount: number;
    params?: Record<string, unknown>;
    filter?: Record<string, unknown> | null;
  };
}

const DEFAULT_BUDGET_CHARS = 6_000;
const DEFAULT_MAX_ITEMS = 12;
const DEFAULT_MAX_ITEM_CHARS = 800;

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function trimToBudget(value: string | undefined, maxChars: number): string | undefined {
  if (!value) return undefined;
  if (value.length <= maxChars) return value;
  if (maxChars <= 20) return value.slice(0, Math.max(0, maxChars));
  return `${value.slice(0, maxChars - 13).trimEnd()} [truncated]`;
}

function itemCharCost(item: ContextPacketItem): number {
  return [
    item.id,
    item.memoryType,
    item.scopeLevel,
    item.projectId,
    item.summary,
    item.content,
    item.source,
    item.status,
    item.effectiveDate,
    item.createdAt
  ]
    .filter(Boolean)
    .join("\n").length;
}

function rowMemoryType(row: Record<string, unknown>, fallback: ContextPacketItem["memoryType"]): ContextPacketItem["memoryType"] {
  const raw = row.memory_type ?? row.memoryType;
  if (raw === "episodic" || raw === "semantic" || raw === "procedural") return raw;
  return fallback;
}

function rowScopeLevel(row: Record<string, unknown>): string | undefined {
  return asString(row.scope_level ?? row.scopeLevel);
}

function rowProjectId(row: Record<string, unknown>): string | undefined {
  return asString(row.project_id ?? row.projectId);
}

function rowScore(row: Record<string, unknown>): number | undefined {
  return asNumber(row.rrf_score) ?? asNumber(row.score) ?? asNumber(row.vector_score) ?? asNumber(row.text_score);
}

function rowFactors(row: Record<string, unknown>): Record<string, number | string> | undefined {
  const factors: Record<string, number | string> = {};
  for (const [key, value] of Object.entries({
    rrfBaseScore: row.rrf_base_score,
    recencyFactor: row.recency_factor,
    sourceTierFactor: row.source_tier_factor,
    scopeFactor: row.scope_factor,
    salienceFactor: row.salience_factor,
    ageOrigin: row.age_origin
  })) {
    if (typeof value === "number" && Number.isFinite(value)) factors[key] = value;
    if (typeof value === "string" && value.trim()) factors[key] = value;
  }
  return Object.keys(factors).length ? factors : undefined;
}

function toPacketItem(row: Record<string, unknown>, fallbackType: ContextPacketItem["memoryType"], maxContentChars: number): ContextPacketItem {
  return {
    id: asString(row.id),
    memoryType: rowMemoryType(row, fallbackType),
    scopeLevel: rowScopeLevel(row),
    projectId: rowProjectId(row),
    summary: trimToBudget(asString(row.summary), Math.min(240, maxContentChars)),
    content: trimToBudget(
      asString(row.content) ?? asString(row.action) ?? asString(row.outcome) ?? asString(row.context),
      maxContentChars
    ),
    source: asString(row.source),
    importance: asNumber(row.importance),
    confidence: asNumber(row.confidence),
    status: asString(row.status),
    effectiveDate: asString(row.effective_date ?? row.effectiveDate ?? row.event_time),
    createdAt: asString(row.created_at ?? row.createdAt),
    score: rowScore(row),
    factors: rowFactors(row)
  };
}

function nextActionsFor(intent: ContextPacketIntent): string[] {
  switch (intent) {
    case "session_start":
      return [
        "Choose the workflow before loading more context.",
        "Use a narrower memory_context_packet query when the user selects a concrete task.",
        "Treat memory as advisory; verify against current repo evidence before editing."
      ];
    case "planning":
      return [
        "Convert the objective into a small checklist with verifiable pass conditions.",
        "Use structured memory queries for exact status, owner, scope, or supersession questions.",
        "Do not write new memory until a durable decision, blocker, or verified outcome exists."
      ];
    case "implementation":
      return [
        "Apply current repo evidence over recalled memory when they conflict.",
        "Keep changes scoped to the objective and preserve unrelated worktree state.",
        "Capture only durable learnings after verification."
      ];
    case "review":
      return [
        "Review against explicit criteria and evidence, not the implementer's narrative.",
        "Check for stale or superseded memories if recalled guidance conflicts with source.",
        "Record durable QA outcomes with source evidence."
      ];
    case "codify":
      return [
        "Promote only stable cross-project rules to company scope.",
        "Prefer source-backed procedural or semantic memories over broad summaries.",
        "Link superseded or derived memories when a new rule replaces older guidance."
      ];
    case "handoff":
      return [
        "Summarize objective, changed files, evidence, blockers, and next action.",
        "Write durable memory only for decisions, blockers, QA/deployment outcomes, or reusable workflow facts.",
        "Avoid raw logs, secrets, and transient chatter."
      ];
    default:
      return [
        "Use this packet as bounded advisory context.",
        "Verify drift-prone facts against current source or live systems.",
        "Narrow the query if the packet is too broad."
      ];
  }
}

function rowsFromRecall(recall: Record<string, unknown>): { rows: Record<string, unknown>[]; fallbackType: ContextPacketItem["memoryType"] } {
  const memories = recall.memories ?? recall.results;
  if (Array.isArray(memories)) return { rows: memories.filter((row): row is Record<string, unknown> => Boolean(row && typeof row === "object" && !Array.isArray(row))), fallbackType: "unknown" };
  if (Array.isArray(recall.rows)) return { rows: recall.rows.filter((row): row is Record<string, unknown> => Boolean(row && typeof row === "object" && !Array.isArray(row))), fallbackType: "structured" };
  return { rows: [], fallbackType: "unknown" };
}

export function buildContextPacket(input: {
  request: ContextPacketRequest;
  recall: Record<string, unknown>;
  generatedAt?: string;
}): ContextPacket {
  const contextIntent = input.request.contextIntent ?? "generic";
  const requestedChars = clampInt(input.request.contextBudgetChars, DEFAULT_BUDGET_CHARS, 500, 30_000);
  const maxItems = clampInt(input.request.maxItems ?? input.request.limit, DEFAULT_MAX_ITEMS, 1, 50);
  const maxItemChars = clampInt(input.request.maxItemChars, DEFAULT_MAX_ITEM_CHARS, 120, 4_000);
  const { rows, fallbackType } = rowsFromRecall(input.recall);
  const groups: Record<string, ContextPacketGroup> = {};
  let usedChars = 0;
  let truncated = false;
  let selected = 0;

  for (const row of rows) {
    if (selected >= maxItems || usedChars >= requestedChars) {
      truncated = true;
      break;
    }
    const remaining = requestedChars - usedChars;
    const item = toPacketItem(row, fallbackType, Math.min(maxItemChars, remaining));
    const cost = itemCharCost(item);
    if (cost <= 0) continue;
    if (cost > remaining && selected > 0) {
      truncated = true;
      break;
    }
    usedChars += Math.min(cost, remaining);
    selected++;
    const key = item.memoryType;
    groups[key] ??= { count: 0, items: [] };
    groups[key].items.push(item);
    groups[key].count++;
  }

  const mode = asString(input.recall.mode);
  const structuredIntent = asString(input.recall.intent);
  const routing = input.recall.routing && typeof input.recall.routing === "object" && !Array.isArray(input.recall.routing)
    ? input.recall.routing as Record<string, unknown>
    : {};
  const params = input.recall.params && typeof input.recall.params === "object" && !Array.isArray(input.recall.params)
    ? input.recall.params as Record<string, unknown>
    : input.request.params;
  const filter = input.recall.filter && typeof input.recall.filter === "object" && !Array.isArray(input.recall.filter)
    ? input.recall.filter as Record<string, unknown>
    : null;

  return {
    packetVersion: 1,
    kind: "bounded_context_packet",
    contextIntent,
    query: input.request.query?.trim() || null,
    scope: {
      tenantId: input.request.tenantId,
      projectId: input.request.projectId,
      readLevel: input.request.readLevel ?? "project"
    },
    routing: {
      recallMode: mode ?? null,
      structuredIntent: structuredIntent ?? null,
      reason: asString(routing.reason) ?? null,
      nextActions: nextActionsFor(contextIntent)
    },
    budget: {
      requestedChars,
      usedChars,
      maxItems,
      maxItemChars,
      truncated,
      omittedItems: Math.max(0, rows.length - selected)
    },
    workingMemory: input.recall.workingMemory ?? null,
    groups,
    audit: {
      generatedAt: input.generatedAt ?? new Date().toISOString(),
      source: "agent-memory",
      resultCount: rows.length,
      params,
      filter
    }
  };
}
