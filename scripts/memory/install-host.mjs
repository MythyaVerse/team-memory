#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { planClaudeHookFile, planCodexHookFile, readHookSettings, userHookPaths } from "./hook-wiring.mjs";
import { findOpencodeConfig, parseJsonc } from "./opencode-config.mjs";
import { pluginVersion, resolveMemoryContext } from "./client-context.mjs";
import { memoryFetch } from "./memory-fetch.mjs";

const check = process.argv.includes("--check");
const force = process.argv.includes("--all");
const noHooks = process.argv.includes("--no-hooks");
const HOME = homedir();
const STAMP = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

const COMMAND = "agent-memory-mcp";

const CODEX_BLOCK = [
  "[mcp_servers.memory]",
  `command = "${COMMAND}"`,
  'env = { AGENT_MEMORY_MCP_HOST = "codex" }'
];

const actions = [];
const notes = [];
let hooksWired = 0;
let hooksSkipped = 0;

function readJson(path) {
  try {
    return parseJsonc(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function backup(path) {
  if (!existsSync(path)) return;
  const target = `${path}.bak-${STAMP}`;
  if (!existsSync(target)) copyFileSync(path, target);
}

function planJsonHost(label, path, { createIfMissing }) {
  const exists = existsSync(path);
  if (!exists && !createIfMissing) {
    notes.push(`${label}: not installed on this machine (no ${path})`);
    return;
  }

  const config = exists ? readJson(path) : {};
  if (config === null) {
    notes.push(`${label}: ${path} is not valid JSON, so it was left alone`);
    return;
  }

  const servers = config.mcpServers && typeof config.mcpServers === "object" ? config.mcpServers : {};
  const current = servers.memory;
  if (current && current.command === COMMAND && !current.args?.length) {
    notes.push(`${label}: already registered`);
    return;
  }

  actions.push({
    label: `${label}: register the memory MCP server (${path})`,
    apply: () => {
      backup(path);
      mkdirSync(dirname(path), { recursive: true });
      const next = { ...config, mcpServers: { ...servers, memory: { command: COMMAND } } };
      writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
    }
  });
}

function planOpencode() {
  const existing = findOpencodeConfig({ home: HOME });
  const configDir = join(HOME, ".config", "opencode");
  const path = existing ? existing.path : join(configDir, "opencode.json");

  if (!existing && !force && !existsSync(configDir)) {
    notes.push(`OpenCode: not installed on this machine (no ${configDir})`);
    return;
  }

  const config = existsSync(path) ? readJson(path) : {};
  if (config === null) {
    notes.push(`OpenCode: ${path} is not valid JSON or JSONC, so it was left alone`);
    return;
  }

  const mcp = config.mcp && typeof config.mcp === "object" ? config.mcp : {};
  const servers = mcp.servers && typeof mcp.servers === "object" ? mcp.servers : {};
  const current = servers.memory;
  const wanted = { type: "local", command: [COMMAND], environment: { AGENT_MEMORY_MCP_HOST: "opencode" } };
  if (current && JSON.stringify(current) === JSON.stringify(wanted)) {
    notes.push("OpenCode: already registered");
    return;
  }

  actions.push({
    label: `OpenCode: register the memory MCP server (${path})`,
    apply: () => {
      backup(path);
      mkdirSync(dirname(path), { recursive: true });
      const next = { ...config, mcp: { ...mcp, servers: { ...servers, memory: wanted } } };
      writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`);
      return true;
    }
  });
}

function planCodex() {
  const dir = join(HOME, ".codex");
  const path = join(dir, "config.toml");

  if (!existsSync(path)) {
    if (!existsSync(dir) && !force) {
      notes.push(`Codex: not installed on this machine (no ${dir})`);
      return;
    }
    actions.push({
      label: `Codex: register the memory MCP server (creating ${path})`,
      apply: () => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(path, `${CODEX_BLOCK.join("\n")}\n`);
      }
    });
    return;
  }

  const raw = readFileSync(path, "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  let inEnvTable = false;
  let removedEnvTable = false;
  const lines = raw.split(/\r?\n/).filter((line) => {
    if (line.trimStart().startsWith("[")) {
      inEnvTable = /^\[mcp_servers\.memory\.env\]\s*(?:#.*)?$/.test(line.trim());
    }
    if (inEnvTable) removedEnvTable = true;
    return !inEnvTable;
  });

  const block = CODEX_BLOCK;

  const start = lines.findIndex((line) => line.trim() === "[mcp_servers.memory]");
  if (start !== -1) {
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i += 1) {
      if (lines[i].trimStart().startsWith("[")) {
        end = i;
        break;
      }
    }
    const currentBlock = lines.slice(start, end).map((l) => l.trim()).filter(Boolean);
    if (!removedEnvTable && currentBlock.join("|") === block.join("|")) {
      notes.push("Codex: already registered");
      return;
    }
    const pointsAtCheckout = currentBlock.some((l) => /args\s*=/.test(l));
    actions.push({
      label: pointsAtCheckout
        ? `Codex: repoint the memory server at the ${COMMAND} command (it names a checkout path, which breaks on the next install)`
        : "Codex: refresh the memory server registration",
      apply: () => {
        backup(path);
        const tail = lines.slice(end);
        const spaced = tail.length > 0 && tail[0].trim() !== "" ? ["", ...tail] : tail;
        writeFileSync(path, [...lines.slice(0, start), ...block, ...spaced].join(eol));
      }
    });
    return;
  }

  actions.push({
    label: `Codex: register the memory MCP server (${path})`,
    apply: () => {
      backup(path);
      const spacer = raw.endsWith("\n") || raw.endsWith("\r\n") ? "" : eol;
      writeFileSync(path, lines.join(eol) + spacer + eol + block.join(eol) + eol);
    }
  });
}

function planHooks(label, path, plan) {
  const planned = [];
  try {
    plan(path, readHookSettings(path), planned);
  } catch (error) {
    hooksSkipped += 1;
    notes.push(`${label} hooks: ${path} was left alone: ${error.message}`);
    return;
  }
  hooksWired += 1;
  if (planned.length === 0) notes.push(`${label} hooks: already wired (${path})`);
  for (const action of planned) {
    actions.push({
      label: `${label} ${action.label} (${path})`,
      apply: () => {
        backup(path);
        return action.apply();
      }
    });
  }
}

function planUserHooks() {
  if (noHooks) return;
  const paths = userHookPaths();
  if (force || existsSync(dirname(paths.claude))) planHooks("Claude Code", paths.claude, planClaudeHookFile);
  if (force || process.env.CODEX_HOME || existsSync(join(HOME, ".codex"))) planHooks("Codex", paths.codex, planCodexHookFile);
}

console.log("");
console.log("agent-memory host install");
console.log(`  command  ${COMMAND} (resolved from PATH, so it survives plugin updates)`);
console.log("");

planJsonHost("Claude Code", join(HOME, ".claude.json"), { createIfMissing: true });
planJsonHost("Cursor", join(HOME, ".cursor", "mcp.json"), { createIfMissing: force || existsSync(join(HOME, ".cursor")) });
planOpencode();
planCodex();
planUserHooks();

for (const note of notes) console.log(`  ${note}`);

try {
  const context = resolveMemoryContext({ repoRoot: process.cwd(), requireProjectIdentity: true });
  let personal = "not checked (no key configured)";
  if (context.apiKey) {
    personal = "not checked (no URL configured)";
    if (context.baseUrl) {
      const res = await memoryFetch(`${context.baseUrl}/v1/me`, {
        headers: { "X-Memory-Api-Key": context.apiKey, "X-Memory-Client-Version": pluginVersion() },
        signal: AbortSignal.timeout(8000)
      });
      personal = `not checked (HTTP ${res.status})`;
      if (res.status === 403) personal = "unavailable (this key names no person)";
      if (res.ok) {
        const person = await res.json();
        personal = typeof person?.userId === "string" && person.userId.trim()
          ? `ready for ${typeof person.displayName === "string" && person.displayName.trim() || person.userId}`
          : "unavailable (this key names no person)";
      }
    }
  }
  console.log(`  personal memory: ${personal}`);
} catch {
  console.log("  personal memory: not checked (could not verify with the service)");
}

if (actions.length === 0) {
  console.log("");
  console.log("Every host on this machine is already registered.");
  console.log("Memory tools are available in any repo with a git remote -- no per-repo setup needed.");
  process.exit(hooksSkipped && !hooksWired ? 1 : 0);
}

if (check) {
  console.log("");
  console.log(`${actions.length} change(s) needed:`);
  for (const action of actions) console.log(`  - ${action.label}`);
  console.log("");
  console.log("Run agent-memory-install to apply.");
  process.exit(1);
}

console.log("");
for (const action of actions) {
  action.apply();
  console.log(`  applied  ${action.label}`);
}

console.log("");
console.log("Done. Restart any running agent session to pick up the new server.");
console.log("");
console.log("Memory tools now work in any repo with a git remote, with no per-repo setup:");
console.log("the project id comes from the remote and the tenant from your API key.");
console.log("");
console.log(noHooks
  ? "Lifecycle hooks were not installed (--no-hooks): automatic recall and capture need agent-memory-init in a repo."
  : "Claude Code and Codex now recall and capture automatically in every repo that has a memory project.");
process.exitCode = hooksSkipped && !hooksWired ? 1 : 0;
