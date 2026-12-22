import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Pool } from "pg";
import { extractAnchors } from "./anchors";
import type { MemoryRepository } from "./repository";

export const FETCH_LIMIT = 15;
export const SHOW_LIMIT = 5;
export const CASE_TIMEOUT_MS = 10_000;
export const RUN_BUDGET_MS = 5 * 60_000;
const ERROR_MAX = 300;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface EvalCase { id: string; project: string; query: string; expect: string[]; why: string }
export interface CaseRanks { rank: number | null; rank15: number | null }
export interface EvalScores { hit1: number; hit5: number; mrr: number; hit15: number }

export interface EvalRun {
  tenantId: string;
  cases: number;
  scores: EvalScores | null;
  missingExpected: number;
  durationMs: number;
  error: string | null;
}

export async function migrateRecallEval(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS memory_recall_eval_runs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      ran_at timestamptz NOT NULL DEFAULT now(),
      cases int NOT NULL DEFAULT 0,
      hit1 numeric(5,4),
      hit5 numeric(5,4),
      mrr numeric(5,4),
      hit15 numeric(5,4),
      missing_expected int NOT NULL DEFAULT 0,
      duration_ms int NOT NULL DEFAULT 0,
      error text CHECK (char_length(error) <= ${ERROR_MAX})
    );
    CREATE INDEX IF NOT EXISTS memory_recall_eval_runs_tenant_ran_idx
      ON memory_recall_eval_runs (tenant_id, ran_at DESC);
  `);
}

export function recallEvalOptionsFromEnv(env: Record<string, string | undefined> = process.env): { tenantId: string; casesPath: string } | undefined {
  const tenantId = env.MEMORY_RECALL_EVAL_TENANT?.trim().toLowerCase();
  if (!tenantId) return undefined;
  const named = env.MEMORY_RECALL_EVAL_CASES?.trim();
  return { tenantId, casesPath: named ? resolve(named) : join(__dirname, "..", "eval", "cases.json") };
}

export function parseEvalCases(text: string): EvalCase[] {
  const cases: unknown = JSON.parse(text);
  if (!Array.isArray(cases) || cases.length === 0) throw new Error("the cases file must hold a non-empty array of cases");
  const seen = new Set<string>();
  cases.forEach((entry: Record<string, unknown> | null, index) => {
    const label = `case ${index + 1}`;
    for (const field of ["id", "project", "query", "why"]) {
      const value = entry?.[field];
      if (typeof value !== "string" || !value.trim()) throw new Error(`${label}: ${field} must be a non-empty string`);
    }
    const expected = entry?.expect;
    if (!Array.isArray(expected) || expected.length === 0 || expected.some((id) => typeof id !== "string" || !id)) {
      throw new Error(`${label}: expect must list at least one memory id`);
    }
    if (seen.has(entry?.id as string)) throw new Error(`${label}: duplicate id`);
    seen.add(entry?.id as string);
  });
  return cases as EvalCase[];
}

export function isNoiseMemory(memory: Record<string, unknown> | null | undefined): boolean {
  return /stop-hook-fallback$/.test(String(memory?.agent_id ?? "")) || String(memory?.summary ?? "").startsWith("Compact checkpoint");
}

export function rankCase(memories: ReadonlyArray<Record<string, unknown>>, expected: readonly string[]): CaseRanks {
  const returned = memories.filter(Boolean).slice(0, FETCH_LIMIT);
  const kept = returned.filter((memory) => !isNoiseMemory(memory)).slice(0, SHOW_LIMIT);
  const rankIn = (rows: ReadonlyArray<Record<string, unknown>>): number | null => {
    const index = rows.findIndex((memory) => expected.includes(String(memory.id)));
    return index < 0 ? null : index + 1;
  };
  return { rank: rankIn(kept), rank15: rankIn(returned) };
}

const round = (value: number): number => Math.round(value * 10_000) / 10_000;

export function scoreCases(rows: readonly CaseRanks[]): EvalScores {
  const share = (count: number): number => round(count / rows.length);
  return {
    hit1: share(rows.filter((row) => row.rank === 1).length),
    hit5: share(rows.filter((row) => row.rank !== null).length),
    mrr: round(rows.reduce((sum, row) => sum + (row.rank ? 1 / row.rank : 0), 0) / rows.length),
    hit15: share(rows.filter((row) => row.rank15 !== null).length)
  };
}

async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("case timed out")), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function runRecallEval(
  repo: Pick<MemoryRepository, "recall" | "pool">,
  options: { tenantId: string; casesPath: string; budgetMs?: number }
): Promise<EvalRun> {
  const started = Date.now();
  const deadline = started + (options.budgetMs ?? RUN_BUDGET_MS);
  let cases: EvalCase[] = [];
  const failed = (error: unknown): EvalRun => ({
    tenantId: options.tenantId, cases: cases.length, scores: null, missingExpected: 0, durationMs: Date.now() - started,
    error: (error instanceof Error ? error.message : String(error)).slice(0, ERROR_MAX) || "recall test failed"
  });
  try {
    cases = parseEvalCases(readFileSync(options.casesPath, "utf8"));
    const ranks: CaseRanks[] = [];
    let answered = 0;
    for (const [index, c] of cases.entries()) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`time limit reached after ${index} of ${cases.length} cases`);
      try {
        const anchors = extractAnchors(c.query);
        const answer = await within(repo.recall({
          tenantId: options.tenantId,
          projectId: c.project,
          readLevel: "project",
          memoryTypes: ["procedural", "semantic", "episodic"],
          mode: "hybrid",
          boostWeight: 0.2,
          excludeNoise: true,
          noTouch: true,
          noAccessLog: true,
          limit: FETCH_LIMIT,
          query: `${c.query}\n${c.project.split("/").pop()}`,
          ...(anchors.length ? { anchors } : {})
        }), Math.min(CASE_TIMEOUT_MS, left));
        ranks.push(rankCase(Array.isArray(answer.memories) ? (answer.memories as Array<Record<string, unknown>>) : [], c.expect));
        answered++;
      } catch {
        ranks.push({ rank: null, rank15: null });
      }
    }
    if (answered === 0) throw new Error(`every one of the ${cases.length} cases failed, so the recall test could not run`);
    return {
      tenantId: options.tenantId, cases: cases.length, scores: scoreCases(ranks),
      missingExpected: await countMissingExpected(repo.pool, options.tenantId, cases), durationMs: Date.now() - started, error: null
    };
  } catch (error) {
    return failed(error);
  }
}

async function countMissingExpected(pool: Pool, tenantId: string, cases: readonly EvalCase[]): Promise<number> {
  const expected = [...new Set(cases.flatMap((c) => c.expect.map((id) => id.toLowerCase())))];
  const usable = expected.filter((id) => UUID.test(id));
  if (!usable.length) return expected.length;
  const present = await pool.query(
    "SELECT id FROM memory_items WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND status = 'active' AND deleted_at IS NULL",
    [tenantId, usable]
  );
  return expected.length - present.rows.length;
}

export async function storeRecallEvalRun(pool: Pool, run: EvalRun, at: Date): Promise<void> {
  await pool.query(
    `INSERT INTO memory_recall_eval_runs (tenant_id, ran_at, cases, hit1, hit5, mrr, hit15, missing_expected, duration_ms, error)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [run.tenantId, at, run.cases, run.scores?.hit1 ?? null, run.scores?.hit5 ?? null, run.scores?.mrr ?? null, run.scores?.hit15 ?? null,
      run.missingExpected, Math.min(2_147_483_647, run.durationMs), run.error]
  );
}
