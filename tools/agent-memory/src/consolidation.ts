import { z } from "zod";

export const MEMORY_TYPES = ["episodic", "semantic", "procedural"] as const;
export type ConsolidationMemoryType = (typeof MEMORY_TYPES)[number];

export const CONSOLIDATION_JOB_TYPES = ["all", "expire", "dedupe"] as const;
export type ConsolidationJobType = (typeof CONSOLIDATION_JOB_TYPES)[number];

const requestSchema = z
  .object({
    type: z.enum(CONSOLIDATION_JOB_TYPES).default("all"),
    tenantId: z.string().min(1).optional(),
    userId: z.string().min(1).optional(),
    projectId: z.string().min(1).refine(
      (id) => !id.startsWith("personal/"),
      "The personal/ project namespace is reserved for personal memories and cannot be consolidated"
    ).optional(),
    memoryType: z.enum(MEMORY_TYPES).optional(),
    similarity: z.number().min(0).max(1).optional(),
    maxItems: z.number().int().min(1).max(20_000).optional(),
    dryRun: z.boolean().optional()
  })
  .passthrough();

export type ConsolidationRequest = z.infer<typeof requestSchema>;

export function parseConsolidationRequest(raw: unknown): ConsolidationRequest {
  if (raw === undefined || raw === null) return requestSchema.parse({});
  return requestSchema.parse(raw);
}

export interface DedupeCandidate {
  id: string;
  projectId: string;
  scopeLevel?: string;
  userId?: string;
  clientId?: string | null;
  content: string;
  importance: number;
  confidence: number;
  createdAt: string;
}

export function normalizeContent(content: string): string {
  return content.replace(/\s+/g, " ").trim().toLowerCase();
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function compareCandidates(a: DedupeCandidate, b: DedupeCandidate): number {
  if (a.importance !== b.importance) return a.importance - b.importance;
  if (a.confidence !== b.confidence) return a.confidence - b.confidence;
  const at = Date.parse(a.createdAt);
  const bt = Date.parse(b.createdAt);
  if (Number.isFinite(at) && Number.isFinite(bt) && at !== bt) return at - bt;
  if (a.id !== b.id) return a.id > b.id ? 1 : -1;
  return 0;
}

export function chooseWinner(items: DedupeCandidate[]): DedupeCandidate {
  if (!items.length) throw new Error("chooseWinner requires at least one candidate");
  return items.reduce((best, item) => (compareCandidates(item, best) > 0 ? item : best));
}

export interface DuplicateLink {
  loserId: string;
  winnerId: string;
  similarity: number;
  strategy: "content" | "semantic";
}

function dedupeKey(item: DedupeCandidate, key: string): string {
  const scopeLevel = item.scopeLevel ?? "project";
  const owner = scopeLevel === "private" || scopeLevel === "personal" ? item.userId ?? null : null;
  const client = scopeLevel === "client" ? item.clientId ?? null : null;
  return JSON.stringify([item.projectId, scopeLevel, owner, client, key]);
}

export function planContentDuplicates(items: DedupeCandidate[]): DuplicateLink[] {
  const groups = new Map<string, DedupeCandidate[]>();
  for (const item of items) {
    const key = normalizeContent(item.content);
    if (!key) continue;
    const scopedKey = dedupeKey(item, key);
    const list = groups.get(scopedKey);
    if (list) list.push(item);
    else groups.set(scopedKey, [item]);
  }

  const links: DuplicateLink[] = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const winner = chooseWinner(group);
    for (const item of group) {
      if (item.id === winner.id) continue;
      links.push({ loserId: item.id, winnerId: winner.id, similarity: 1, strategy: "content" });
    }
  }
  return links;
}

export interface SupersedeAction {
  loserId: string;
  survivorId: string;
  similarity: number;
  strategy: "content" | "semantic";
}

function isBetterLink(candidate: DuplicateLink, current: DuplicateLink): boolean {
  if (candidate.similarity !== current.similarity) return candidate.similarity > current.similarity;
  if (candidate.strategy !== current.strategy) return candidate.strategy === "content";
  return candidate.winnerId < current.winnerId;
}

export function planSupersessions(links: DuplicateLink[]): SupersedeAction[] {
  const best = new Map<string, DuplicateLink>();
  for (const link of links) {
    if (link.loserId === link.winnerId) continue;
    const current = best.get(link.loserId);
    if (!current || isBetterLink(link, current)) best.set(link.loserId, link);
  }

  const resolveSurvivor = (loserId: string): string | null => {
    const seen = new Set<string>([loserId]);
    let link = best.get(loserId);
    if (!link) return null;
    let survivor = link.winnerId;
    while (best.has(survivor) && !seen.has(survivor)) {
      seen.add(survivor);
      survivor = best.get(survivor)!.winnerId;
    }
    return survivor;
  };

  const actions: SupersedeAction[] = [];
  for (const [loserId, link] of best) {
    const survivorId = resolveSurvivor(loserId);
    if (!survivorId || survivorId === loserId) continue;
    actions.push({ loserId, survivorId, similarity: clamp01(link.similarity), strategy: link.strategy });
  }
  return actions;
}
