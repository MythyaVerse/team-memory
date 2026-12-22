import type { Request, Response } from "express";
import type { Pool } from "pg";
import { redactSecrets } from "./distill";

const SOURCES = ["session_start", "prompt", "compact", "mcp", "assistant", "synapse", "api"];
const UNAUTHENTICATED = "_unauthenticated";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Route = "search" | "recall" | "context_packet";

export function qualitySource(header: string | undefined, synapseVersion: string | undefined, assistant = false): string {
  return assistant ? "assistant" : header && SOURCES.includes(header) ? header : synapseVersion ? "synapse" : "api";
}

export async function migrateRecallQuality(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS memory_recall_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id text NOT NULL,
      user_id text,
      project_id text,
      client_id text,
      client_version text,
      machine_id text,
      source text NOT NULL CHECK (source IN ('session_start','prompt','compact','mcp','assistant','synapse','api')),
      route text NOT NULL CHECK (route IN ('search','recall','context_packet')),
      outcome text NOT NULL CHECK (outcome IN ('ok','empty','error','timeout','refused')),
      http_status int,
      error_kind text CHECK (length(error_kind) <= 80),
      latency_ms int NOT NULL,
      result_count int NOT NULL DEFAULT 0,
      result_ids uuid[] NOT NULL DEFAULT '{}',
      top_score float8,
      mode text,
      query text,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS memory_recall_events_tenant_created_idx
      ON memory_recall_events (tenant_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS memory_recall_events_project_created_idx
      ON memory_recall_events (tenant_id, project_id, created_at DESC);
  `);
}

let writeFailureLogged = false;
function writeFailed(): void {
  if (writeFailureLogged) return;
  writeFailureLogged = true;
  console.error("Failed to record recall quality event");
}

type Metadata = {
  body: unknown;
  userId?: string;
  clientVersion?: string;
  synapseVersion?: string;
  machineId: string | null;
};
const text = (value: unknown): string | null => typeof value === "string" ? value : null;
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? value as Record<string, unknown> : {};

export function startRecallQuality(pool: Pool, req: Request, res: Response, route: Route,
  metadata: () => Metadata, assistant = false) {
  const started = performance.now();
  let finished = false;
  const socket = req.socket;
  const finish = (status: number, payload?: unknown, timeout = false): void => {
    if (finished) return;
    finished = true;
    req.off("aborted", disconnected);
    socket.off("close", disconnected);
    res.off("close", disconnected);
    try {
      const meta = metadata();
      const auth = res.locals.auth as { tenantId?: unknown } | undefined;
      const accepted = auth !== undefined;
      const body = accepted ? object(meta.body) : {};
      const answer = object(payload);
      const successful = !timeout && status >= 200 && status < 300;
      const groups = object(answer.groups);
      const results = !successful ? [] : route === "context_packet"
        ? Object.values(groups).flatMap((group) => Array.isArray(object(group).items) ? object(group).items as unknown[] : [])
        : Array.isArray(answer.results) ? answer.results : Array.isArray(answer.memories) ? answer.memories : [];
      const ids = results.map((item) => object(item).id).filter((id): id is string => typeof id === "string" && UUID.test(id));
      const outcome = timeout ? "timeout" : successful ? (results.length ? "ok" : "empty")
        : status >= 400 && status < 500 ? "refused" : "error";
      const source = qualitySource(req.header("X-Memory-Source"), meta.synapseVersion, assistant);
      const score = route !== "context_packet" ? object(results[0]).rrf_score ?? object(results[0]).score : undefined;
      const query = text(body.query);
      void pool.query(`INSERT INTO memory_recall_events
        (tenant_id, user_id, project_id, client_id, client_version, machine_id, source, route, outcome,
         http_status, error_kind, latency_ms, result_count, result_ids, top_score, mode, query)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`, [
        accepted
          ? text(auth.tenantId)?.trim().toLowerCase() || (text(body.tenantId) ?? text(body.tenant_id))?.trim().toLowerCase() || "default"
          : text(res.locals.recognizedTenant)?.trim().toLowerCase() || UNAUTHENTICATED,
        accepted ? meta.userId ?? null : null, text(body.projectId), text(body.clientId), meta.clientVersion ?? null, meta.machineId,
        source, route, outcome, timeout ? null : status, outcome === "error" ? `HTTP_${status}` : null,
        Math.min(2147483647, Math.max(0, Math.round(performance.now() - started))), results.length, ids,
        typeof score === "number" && Number.isFinite(score) ? score : null,
        text(answer.mode) ?? text(object(answer.routing).recallMode) ?? text(body.mode),
        query === null ? null : redactSecrets(query).slice(0, 500)
      ]).catch(writeFailed);
    } catch {
      writeFailed();
    }
  };
  const disconnected = (): void => { if (!res.writableFinished) finish(res.statusCode, undefined, true); };
  req.once("aborted", disconnected);
  socket.once("close", disconnected);
  res.once("close", disconnected);
  return { finish };
}

export function watchRecallQuality(pool: Pool, req: Request, res: Response, metadata: () => Metadata): void {
  if (req.method !== "POST") return;
  const path = req.path.toLowerCase().replace(/\/$/, "");
  const route = ({ "/v1/search": "search", "/v1/recall": "recall", "/v1/context-packet": "context_packet" } as const)[path as "/v1/search"];
  if (!route) return;
  const recorder = startRecallQuality(pool, req, res, route, metadata);
  let payload: unknown;
  const json = res.json;
  res.json = function (value) { payload = value; return json.call(this, value); };
  res.once("finish", () => recorder.finish(res.statusCode, payload));
}
