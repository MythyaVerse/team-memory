#!/usr/bin/env node
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { requireMemoryContext, resolveMemoryContext } from "./client-context.mjs";
import { MEMORY_FAILURE, classifyMemoryFailure, httpError, machineNotApprovedSentence } from "./memory-errors.mjs";
import { memoryFetch } from "./memory-fetch.mjs";

const REPO_ROOT = process.cwd() || resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const context = requireMemoryContext(resolveMemoryContext({ repoRoot: REPO_ROOT, requireProjectIdentity: true }));
const BASE = context.baseUrl;
const TENANT = context.tenantId;
const PROJECT = context.projectId;
const USER = context.userId;

async function api(method, path, body) {
  const headers = { "Content-Type": "application/json" };
  if (context.apiKey) headers["X-Memory-Api-Key"] = context.apiKey;
  const res = await memoryFetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw httpError(res.status, text, { redact: [context.apiKey] });
  return text ? JSON.parse(text) : null;
}

function scope() {
  return { tenantId: TENANT, userId: USER, projectId: PROJECT };
}

function printMemories(list) {
  if (!Array.isArray(list) || !list.length) return console.log("(none)");
  for (const m of list) {
    const imp = typeof m.importance === "number" ? m.importance.toFixed(2) : "?";
    const score = typeof m.score === "number" ? ` score=${m.score.toFixed(3)}` : "";
    console.log(`\n- [${m.memory_type}|imp ${imp}${score}] ${m.summary || ""}`);
    console.log(`  id=${m.id}`);
    if (m.content) console.log(`  ${m.content.slice(0, 300)}`);
    if (m.source) console.log(`  source: ${m.source}`);
  }
}

const [cmd, ...rest] = process.argv.slice(2);
const arg = rest.join(" ").trim();

try {
  switch (cmd) {
    case "stats":
      console.log(JSON.stringify(await api("POST", "/v1/stats", scope()), null, 2));
      break;
    case "recall": {
      const r = await api("POST", "/v1/recall", { ...scope(), query: arg || undefined, limit: 10 });
      console.log(`recall for: ${arg || "(no query - by importance)"}`);
      printMemories(r.memories);
      break;
    }
    case "context": {
      const r = await api("POST", "/v1/context-packet", {
        ...scope(),
        query: arg || undefined,
        contextIntent: arg ? "planning" : "session_start",
        limit: 12
      });
      console.log(JSON.stringify(r, null, 2));
      break;
    }
    case "search": {
      const r = await api("POST", "/v1/search", { ...scope(), query: arg || undefined, limit: 10 });
      printMemories(r.results);
      break;
    }
    case "list": {
      const limit = Number(arg) || 20;
      const r = await api("POST", "/v1/search", { ...scope(), limit });
      printMemories(r.results);
      break;
    }
    case "get":
      console.log(JSON.stringify(await api("POST", `/v1/memories/${encodeURIComponent(arg)}/get`, scope()), null, 2));
      break;
    case "related": {
      const r = await api("POST", `/v1/memories/${encodeURIComponent(arg)}/relationships`, scope());
      console.log(JSON.stringify(r.relationships, null, 2));
      break;
    }
    default:
      console.log("commands: stats | recall <q> | context <q> | search <q> | list [N] | get <id> | related <id>");
  }
} catch (error) {
  const failure = classifyMemoryFailure(error);
  console.error(`error: ${failure.kind === MEMORY_FAILURE.MACHINE_NOT_APPROVED ? machineNotApprovedSentence(failure.machineStatus) : error.message}`);
  process.exitCode = 1;
}
