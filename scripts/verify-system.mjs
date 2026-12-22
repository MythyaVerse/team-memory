#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { memoryHeadersForRequest, requireMemoryContext, resolveMemoryContext } from "./memory/client-context.mjs";
import { redactSecrets } from "./memory/memory-errors.mjs";
import { memoryFetch } from "./memory/memory-fetch.mjs";
import { parseJsonc } from "./memory/opencode-config.mjs";

const keep = process.argv.includes("--keep");
const context = resolveMemoryContext({ repoRoot: process.cwd() });
const repoRoot = context.repoRoot || process.cwd();

try {
  requireMemoryContext(context);
} catch (error) {
  console.error(`memory is not usable in this repo: ${error?.message || error}`);
  console.error("This check writes to the real API, so it needs a working credential and identity.");
  process.exit(2);
}

const base = context.baseUrl.replace(/\/+$/, "");
const scope = { projectId: context.projectId };
if (context.tenantId) scope.tenantId = context.tenantId;
if (context.clientId) scope.clientId = context.clientId;

const MARK = `verify-system-${Date.now()}`;
const written = [];
const results = [];

function record(ok, name, detail) {
  results.push({ ok, name, detail });
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name.padEnd(46)} ${detail}`);
}

function redacted(text) {
  return redactSecrets(text, [context.apiKey, context.projectApiKey, context.adminApiKey]);
}

async function api(path, body, method = "POST") {
  const { headers, body: authed } = memoryHeadersForRequest(context, { ...scope, ...body });
  const res = await memoryFetch(`${base}${path}`, { method, headers, body: JSON.stringify(authed) });
  const text = await res.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = redacted(text).slice(0, 300);
  }
  return { status: res.status, body: parsed };
}

const WRITE_PROBES = [
  {
    name: "stop hook: automatic capture",
    path: "/v1/memories",
    body: {
      agentId: "claude-stop-hook-fallback",
      memoryType: "episodic",
      content: `${MARK} automatic end-of-turn capture probe`,
      summary: `${MARK} stop hook probe`,
      source: "claude-stop-hook-fallback",
      importance: 0.3,
      confidence: 0.4,
      confidenceRationale:
        "Automatic end-of-turn capture, not a reviewed judgement: it records verbatim how the turn " +
        "ended plus the git state at that moment.",
      metadata: { capturedBy: "claude-stop-hook-fallback", autoCaptured: true, probe: MARK }
    }
  },
  {
    name: "pre-compact hook: checkpoint",
    path: "/v1/memories",
    body: {
      agentId: "claude-pre-compact-hook",
      memoryType: "episodic",
      content: `${MARK} compact checkpoint probe`,
      summary: `${MARK} compact checkpoint`,
      source: "claude-pre-compact-hook",
      importance: 0.66,
      confidence: 0.58,
      confidenceRationale:
        "Checkpoint written automatically before compaction, from the conversation state at that moment.",
      metadata: { probe: MARK }
    }
  },
  {
    name: "pre-compact hook: curated block",
    path: "/v1/memories",
    body: {
      agentId: "claude-pre-compact-hook",
      memoryType: "semantic",
      content: `${MARK} curated block probe`,
      summary: `${MARK} curated block`,
      source: "pre-compact-curated-block",
      importance: 0.55,
      confidence: 0.65,
      confidenceRationale: "Proposed by the agent in a pre-compact curated block and accepted as written.",
      metadata: { probe: MARK }
    }
  },
  {
    name: "codex stop hook: automatic capture",
    path: "/v1/memories",
    body: {
      agentId: "stop-hook-fallback",
      memoryType: "episodic",
      content: `${MARK} codex automatic capture probe`,
      summary: `${MARK} codex stop probe`,
      source: "stop-hook-fallback",
      importance: 0.3,
      confidence: 0.4,
      confidenceRationale:
        "Automatic end-of-turn capture, not a reviewed judgement: it records verbatim how the turn ended.",
      metadata: { probe: MARK }
    }
  },
  {
    name: "pre-compact hook: raw history",
    path: "/v1/raw-history",
    body: {
      sessionId: MARK,
      source: "claude-pre-compact-hook",
      content: `${MARK} raw history probe`,
      summary: `${MARK} raw history`,
      metadata: { probe: MARK }
    },
    noCleanup: true
  }
];

console.log("");
console.log(`verify-system   ${base}`);
console.log(`project         ${context.projectId}`);
console.log(`marker          ${MARK}`);
console.log("");
console.log("WRITE PATHS  (a read-only health check cannot detect a write-only fault)");

for (const probe of WRITE_PROBES) {
  try {
    const res = await api(probe.path, probe.body);
    const ok = res.status === 200 || res.status === 201;
    const detail = ok
      ? `${res.status}${res.body?.id ? ` id=${String(res.body.id).slice(0, 8)}` : ""}`
      : redacted(`${res.status} ${JSON.stringify(res.body)}`).slice(0, 150);
    record(ok, probe.name, detail);
    if (ok && res.body?.id && !probe.noCleanup) written.push(res.body.id);
  } catch (error) {
    record(false, probe.name, String(error?.message || error));
  }
}

console.log("");
console.log("READ PATHS");
for (const [name, path, body] of [
  ["recall (session-start hook)", "/v1/recall", { readLevel: "project", memoryTypes: ["procedural", "semantic"], limit: 5 }],
  ["search", "/v1/search", { readLevel: "project", limit: 5, query: MARK }],
  ["stats", "/v1/stats", {}]
]) {
  try {
    const res = await api(path, body);
    record(res.status === 200, name, String(res.status));
  } catch (error) {
    record(false, name, String(error?.message || error));
  }
}

console.log("");
console.log("PER-HOST WIRING");

const settingsPath = join(repoRoot, ".claude", "settings.json");
if (existsSync(settingsPath)) {
  try {
    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    const ours = /agent-memory-hook\b|[\\/]hooks[\\/](session-start|pre-compact|post-compact|user-prompt-submit|stop)\.mjs/;
    const wired = ["SessionStart", "PreCompact", "PostCompact", "UserPromptSubmit", "Stop"].filter((event) =>
      (settings.hooks?.[event] ?? []).some((g) => (g?.hooks ?? []).some((h) => ours.test(String(h?.command ?? ""))))
    );
    record(wired.length === 5, "claude: lifecycle hooks", wired.length ? wired.join(", ") : "none wired");
  } catch (error) {
    record(false, "claude: lifecycle hooks", `settings.json unreadable: ${error.message}`);
  }
} else {
  record(false, "claude: lifecycle hooks", "no .claude/settings.json");
}

const isPluginRepo = existsSync(join(repoRoot, "integrations", "mcp", "memory-server.mjs"));

for (const [host, relative] of [["claude", ".mcp.json"], ["cursor", join(".cursor", "mcp.json")]]) {
  const path = join(repoRoot, relative);
  if (!existsSync(path)) {
    if (host === "cursor") {
      record(true, `${host}: mcp config`, isPluginRepo ? "n/a in the plugin repo" : "not set up (only needed if Cursor is used)");
      continue;
    }
    record(false, `${host}: mcp config`, `no ${relative}`);
    continue;
  }
  try {
    const config = JSON.parse(readFileSync(path, "utf8"));
    const server = config.mcpServers?.memory;
    const ok = server?.command === "agent-memory-mcp" ||
      (server?.args ?? []).some((a) => String(a).replace(/\\/g, "/").includes("mcp/memory-server.mjs"));
    record(ok, `${host}: mcp config`, ok ? `memory server wired (${server?.command})` : "memory server missing or unrecognised");
  } catch (error) {
    record(false, `${host}: mcp config`, `unreadable: ${error.message}`);
  }
}

{
  const path = join(repoRoot, "opencode.json");
  if (!existsSync(path)) {
    record(true, "opencode: mcp config", isPluginRepo ? "n/a in the plugin repo" : "not set up (only needed if OpenCode is used)");
  } else {
    const config = parseJsonc(readFileSync(path, "utf8"));
    if (!config) {
      record(false, "opencode: mcp config", "unreadable as JSON or JSONC");
    } else {
      const server = config.mcp?.servers?.memory;
      const command = Array.isArray(server?.command) ? server.command.join(" ") : "";
      const ok = server?.type === "local" &&
        (command.includes("agent-memory-mcp") || command.replace(/\\/g, "/").includes("mcp/memory-server.mjs"));
      record(ok, "opencode: mcp config", ok ? `memory server wired (${command})` : "memory server missing or unrecognised");
    }
  }
}

const rulePath = join(repoRoot, ".cursor", "rules", "agent-memory.mdc");
if (existsSync(join(repoRoot, ".cursor"))) {
  const rule = existsSync(rulePath) ? readFileSync(rulePath, "utf8") : "";
  record(rule.includes("alwaysApply: true"), "cursor: always-applied memory rule",
    rule ? (rule.includes("alwaysApply: true") ? "present" : "present but not alwaysApply") : "missing");
}

const codexIdentity = join(repoRoot, ".codex", "memory-project.json");
if (existsSync(codexIdentity)) {
  try {
    const codex = JSON.parse(readFileSync(codexIdentity, "utf8"));
    const ok = codex.projectId === context.projectId;
    record(ok, "codex: identity matches canonical", ok ? codex.projectId : `${codex.projectId} != ${context.projectId}`);
  } catch (error) {
    record(false, "codex: identity matches canonical", `unreadable: ${error.message}`);
  }
}

const captureDirs = [
  join(repoRoot, ".agent-memory", "runtime", "captures"),
  join(repoRoot, "docs", "agent-harness", "memory", "captures")
].filter((d) => existsSync(d));

if (captureDirs.length > 0) {
  const { readdirSync } = await import("node:fs");
  const files = captureDirs.flatMap((d) =>
    readdirSync(d)
      .filter((f) => f.endsWith(".md"))
      .map((f) => ({ dir: d, name: f }))
  );
  const replayable = files.filter(({ dir, name }) => {
    try {
      const payload = JSON.parse(readFileSync(join(dir, name), "utf8"));
      return Boolean(payload?.memoryType && payload?.content);
    } catch {
      return false;
    }
  });
  const diagnostics = files.length - replayable.length;
  record(replayable.length === 0, "no writes stranded by rejection",
    replayable.length === 0
      ? files.length === 0
        ? "none"
        : `none replayable (${diagnostics} error record(s) kept for reference)`
      : `${replayable.length} lost write(s) -- recover with scripts/memory/replay-captures.mjs --apply`);
}

if (!keep && written.length > 0) {
  console.log("");
  let removed = 0;
  for (const id of written) {
    const { headers } = memoryHeadersForRequest(context, scope);
    const query = `?tenantId=${encodeURIComponent(context.tenantId ?? "")}&projectId=${encodeURIComponent(context.projectId)}`;
    const res = await memoryFetch(`${base}/v1/memories/${id}${query}`, { method: "DELETE", headers });
    if (res.status === 204) removed += 1;
  }
  console.log(`cleaned up ${removed}/${written.length} probe memories`);
}

const failed = results.filter((r) => !r.ok);
console.log("");
if (failed.length === 0) {
  console.log(`verdict: all ${results.length} checks passed.`);
  process.exit(0);
}
console.log(`verdict: ${failed.length} of ${results.length} FAILED:`);
for (const f of failed) console.log(`  - ${f.name}: ${f.detail}`);
process.exit(1);
