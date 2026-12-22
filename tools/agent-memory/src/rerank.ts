import { decisionsModel, type AppConfig } from "./config";
import { redactSecrets } from "./distill";

const DECISIONS_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";
const NOTE_CHARS = 1000;
const QUESTION_CHARS = 2000;

type Row = Record<string, unknown>;

function noteText(row: Row): string {
  const date = String(row.effective_date ?? row.created_at ?? "").slice(0, 10);
  const text = redactSecrets(`${row.summary ?? ""}\n${row.content ?? ""}`).slice(0, NOTE_CHARS);
  return `Note (${date}): ${text}`;
}

export function rerankEnabled(config: AppConfig): boolean {
  return Boolean(config.rerank?.enabled && config.gemini?.apiKey);
}

export async function decideAnswers(
  question: string,
  rows: Row[],
  config: AppConfig,
  fetchImpl: typeof fetch = fetch
): Promise<number[] | undefined> {
  const apiKey = config.gemini?.apiKey;
  if (!apiKey || rows.length === 0) return undefined;
  const questions: Record<string, unknown> = {};
  rows.forEach((row, i) => {
    questions[`m${i}`] = {
      type: "noul",
      instructions: `Does this team memory note answer the question, or hold the fact the question asks for?\n\n${noteText(row)}`
    };
  });
  try {
    const response = await fetchImpl(DECISIONS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({ model: decisionsModel(config.decisions?.model), input: `Question: ${redactSecrets(question).slice(0, QUESTION_CHARS)}`, questions }),
      signal: AbortSignal.timeout(config.rerank.timeoutMs)
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { answers?: Record<string, { noul?: unknown }> };
    const out: number[] = [];
    for (let i = 0; i < rows.length; i++) {
      const p = body.answers?.[`m${i}`]?.noul;
      if (typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 1) return undefined;
      out.push(p);
    }
    return out;
  } catch {
    return undefined;
  }
}

const SENDABLE_SCOPES = new Set(["project", "session", "company"]);

function sendable(row: Row): boolean {
  const client = row.client_id;
  return SENDABLE_SCOPES.has(String(row.scope_level ?? "")) && (client === null || client === undefined || client === "");
}

export async function rerankRows<T extends Row>(question: string, rows: T[], config: AppConfig, fetchImpl: typeof fetch = fetch): Promise<T[]> {
  if (!rerankEnabled(config) || rows.length < 2 || !question.trim()) return rows;
  const head = rows.slice(0, config.rerank.top);
  const slots = head.map((row, i) => i).filter((i) => sendable(head[i]));
  if (slots.length < 2) return rows;
  const p = await decideAnswers(question, slots.map((i) => head[i]), config, fetchImpl);
  if (!p || p.length !== slots.length) return rows;
  const ordered = slots
    .map((slot, k) => ({ row: { ...head[slot], rerank_p: p[k] } as T, p: p[k], k }))
    .sort((a, b) => b.p - a.p || a.k - b.k)
    .map((x) => x.row);
  const out = [...rows];
  slots.forEach((slot, k) => { out[slot] = ordered[k]; });
  return out;
}
