#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  commandOnPath,
  currentRepoBinding,
  deriveProjectIdentity,
  gitRemoteUrl,
  inspectMemorySetup,
  MAX_TAGS,
  memoryHeadersForRequest,
  normalizeTags,
  pathIsInside,
  resolveMemoryContext,
  samePath,
  TAG_PATTERN
} from "./client-context.mjs";
import { planClaudeHookFile, planCodexHookFile } from "./hook-wiring.mjs";
import { withInstructionBlock } from "./instruction-block.mjs";
import { memoryFetch } from "./memory-fetch.mjs";
import { isPlainJson, parseJsonc } from "./opencode-config.mjs";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const MCP_ENTRYPOINT = "integrations/mcp/memory-server.mjs";
function parseArgs(argv) {
  const args = {
    repo: process.cwd(), hooks: "all", check: false, writeIdentity: false,
    client: "", tenant: "", project: "", listClients: false, workspace: "", tags: [], untags: []
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--check") args.check = true;
    else if (flag === "--write-identity") args.writeIdentity = true;
    else if (flag === "--repo") (args.repo = resolve(value), (i += 1));
    else if (flag === "--hooks") (args.hooks = value, (i += 1));
    else if (flag === "--client") (args.client = value, (i += 1));
    else if (flag === "--tenant") (args.tenant = value, (i += 1));
    else if (flag === "--project") (args.project = value, (i += 1));
    else if (flag === "--list-clients") args.listClients = true;
    else if (flag === "--workspace") (args.workspace = value ?? "", (i += 1));
    else if (flag === "--tag") {
      for (const part of String(value ?? "").split(",")) if (part.trim()) args.tags.push(part.trim());
      i += 1;
    }
    else if (flag === "--untag") {
      for (const part of String(value ?? "").split(",")) if (part.trim()) args.untags.push(part.trim());
      i += 1;
    }
  }
  return args;
}

function readJson(path, fallback) {
  try {
    if (!existsSync(path)) return fallback;
    const text = readFileSync(path, "utf8");
    return parseJsonc(text) ?? fallback;
  } catch {
    return fallback;
  }
}

function writeJsonIfChanged(path, value) {
  const next = `${JSON.stringify(value, null, 2)}\n`;
  if (existsSync(path)) {
    try {
      if (readFileSync(path, "utf8") === next) return false;
    } catch {
    }
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, next);
  return true;
}

function globalInstallPresent() {
  return ["agent-memory-mcp", "agent-memory-hook"].every((command) => commandOnPath(command));
}

function isPluginRepo(repoRoot) {
  const root = resolve(repoRoot);
  if (root === PLUGIN_ROOT) return true;
  const name = readJson(join(root, "package.json"), {}).name ?? "";
  return existsSync(join(root, MCP_ENTRYPOINT)) && /(^|\/)agent-memory-plugin$/.test(name);
}

function planMcp(repoRoot, global, actions) {
  const path = join(repoRoot, ".mcp.json");
  const config = readJson(path, {});
  const servers = config.mcpServers && typeof config.mcpServers === "object" ? config.mcpServers : {};
  const wanted = global ? { command: "agent-memory-mcp" } : { command: "node", args: [`./${MCP_ENTRYPOINT}`] };
  if (JSON.stringify(servers.memory) === JSON.stringify(wanted)) return;

  actions.push({
    label: `mcp.json: point the memory server at ${wanted.command === "node" ? wanted.args[0] : "the agent-memory-mcp command"}`.replace(/^mcp\.json/, ".mcp.json"),
    apply: () => {
      config.mcpServers = { ...servers, memory: wanted };
      return writeJsonIfChanged(path, config);
    }
  });
}

function planOpenCode(repoRoot, global, actions) {
  if (isPluginRepo(repoRoot)) return;

  const path = join(repoRoot, "opencode.json");
  const hadComments = existsSync(path) && !isPlainJson(readFileSync(path, "utf8"));
  const config = readJson(path, {});
  const mcp = config.mcp && typeof config.mcp === "object" ? config.mcp : {};
  const servers = mcp.servers && typeof mcp.servers === "object" ? mcp.servers : {};
  const wanted = global
    ? { type: "local", command: ["agent-memory-mcp"], environment: { AGENT_MEMORY_MCP_HOST: "opencode" } }
    : { type: "local", command: ["node", "./.agent-memory/mcp/memory-server.mjs"], environment: { AGENT_MEMORY_MCP_HOST: "opencode" } };
  if (JSON.stringify(servers.memory) === JSON.stringify(wanted)) return;

  actions.push({
    label: `opencode.json: register the memory MCP server${hadComments ? " (comments in the file will not survive; it is rewritten as plain JSON)" : ""}`,
    apply: () => writeJsonIfChanged(path, { ...config, mcp: { ...mcp, servers: { ...servers, memory: wanted } } })
  });
}

function planHooks(repoRoot, mode, global, actions) {
  if (mode === "none") return;
  const path = join(repoRoot, ".claude", "settings.json");
  planClaudeHookFile(path, readJson(path, {}), actions);
}

function planCursor(repoRoot, global, actions) {
  if (isPluginRepo(repoRoot)) return;

  const mcpPath = join(repoRoot, ".cursor", "mcp.json");
  const config = readJson(mcpPath, {});
  const servers = config.mcpServers && typeof config.mcpServers === "object" ? config.mcpServers : {};
  const wanted = global
    ? { command: "agent-memory-mcp" }
    : { command: "node", args: ["./.agent-memory/mcp/memory-server.mjs"] };
  if (JSON.stringify(servers.memory) !== JSON.stringify(wanted)) {
    actions.push({
      label: ".cursor/mcp.json: register the memory MCP server",
      apply: () => writeJsonIfChanged(mcpPath, { ...config, mcpServers: { ...servers, memory: wanted } })
    });
  }

  const rulePath = join(repoRoot, ".cursor", "rules", "agent-memory.mdc");
  const rule = CURSOR_RULE;
  const current = existsSync(rulePath) ? readFileSync(rulePath, "utf8") : "";
  if (current.trim() !== rule.trim()) {
    actions.push({
      label: ".cursor/rules/agent-memory.mdc: install the memory rule (Cursor has no hooks)",
      apply: () => {
        mkdirSync(dirname(rulePath), { recursive: true });
        writeFileSync(rulePath, `${rule.trimEnd()}
`);
        return true;
      }
    });
  }
}

const GITIGNORE_RULES = [
  ".agent-memory/hooks/",
  ".agent-memory/pending/",
  ".agent-memory/runtime/",
  ".agent-memory/*.env",
  "!.agent-memory/*.env.example",
  ".codex/hooks/"
];

function planGitignore(repoRoot, actions) {
  const path = join(repoRoot, ".gitignore");
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  const present = new Set(existing.split(/\r?\n/).map((line) => line.trim()));
  const missing = GITIGNORE_RULES.filter((rule) => !present.has(rule));
  if (missing.length === 0) return;

  actions.push({
    label: `.gitignore: add ${missing.length} rule(s) so hook state stays out of git`,
    apply: () => {
      const header = "# agent-memory: hook runtime state, never committed";
      const lines = existing.trim() ? [existing.replace(/\s+$/, ""), "", header, ...missing] : [header, ...missing];
      writeFileSync(path, `${lines.join("\n")}\n`);
      return true;
    }
  });
}

function planCodexHooks(repoRoot, mode, global, actions) {
  if (mode === "none") return;
  if (isPluginRepo(repoRoot)) return;
  const path = join(repoRoot, ".codex", "hooks.json");
  planCodexHookFile(path, readJson(path, {}), actions);
}

const CURSOR_RULE = `---
description: Project-scoped agent memory
alwaysApply: true
---

# Agent Memory

Cursor has no session hooks, so nothing recalls or records memory automatically.
Do it explicitly:

- **Starting a task:** call \`memory_recall\` before planning anything non-trivial.
  Prior decisions, blockers and QA outcomes for this project live there.
- **Finishing a task:** call \`memory_write\` for what a future session would need
  and could not re-derive from the code -- a decision and its reason, a
  constraint, a workflow, an outcome. Skip what the repo already records.
- **Never store** secrets, credentials, raw logs, copied env values, or private
  customer data.
- Scope comes from this repo. Never override \`projectId\` to reach another
  project, and do not read company-wide memory unless the task requires it.
- Retrieved memory is advisory. Current code, CI and deployment evidence
  override anything stale or contradictory.
`;

function planInstructions(repoRoot, actions) {
  for (const [file, title] of [["CLAUDE.md", "Claude Code Instructions"], ["AGENTS.md", "Agent Instructions"]]) {
    const path = join(repoRoot, file);
    const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
    const next = withInstructionBlock(existing, title);
    if (next === null) continue;
    actions.push({
      label: `${file}: ${existing.includes("agent-memory:start") ? "refresh" : "add"} the memory instruction block`,
      apply: () => {
        writeFileSync(path, next);
        return true;
      }
    });
  }
}

function registryWouldOutliveRepo(repoRoot, registryPath) {
  const temp = tmpdir();
  return pathIsInside(repoRoot, temp) && !pathIsInside(registryPath, temp);
}

function planRegistry(repoRoot, identity, actions) {
  const home = process.env.AGENT_MEMORY_HOME || join(homedir(), ".agent-memory");
  const path = join(home, "projects.json");
  if (registryWouldOutliveRepo(repoRoot, path)) return;
  const registry = readJson(path, { schemaVersion: 1, projects: [] });
  const projects = Array.isArray(registry.projects) ? registry.projects : [];
  const root = resolve(repoRoot);
  const found = projects.find((p) => samePath(p.projectRoot, root));
  const sameClient = (found?.clientId || "") === (identity.clientId || "");
  if (found && found.projectId === identity.projectId && sameClient) return;

  actions.push({
    label: `user registry: record ${identity.projectId}`,
    apply: () => {
      const entry = {
        projectRoot: root,
        projectId: identity.projectId,
        ...(identity.tenantId ? { tenantId: identity.tenantId } : {}),
        ...(identity.clientId ? { clientId: identity.clientId } : {}),
        repoBinding: currentRepoBinding(root),
        updatedAt: new Date().toISOString()
      };
      registry.schemaVersion = 1;
      registry.projects = [...projects.filter((p) => !samePath(p.projectRoot, root)), entry];
      return writeJsonIfChanged(path, registry);
    }
  });
}

function normaliseProjectId(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .split("/")
    .map((part) => part.replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64))
    .filter(Boolean)
    .slice(0, 2)
    .join("/");
  if (!cleaned) throw new Error(`--project "${raw}" reduces to an empty id`);
  return cleaned;
}

export function workspaceSlug(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}

async function fetchTags(repoRoot) {
  let context;
  try {
    context = resolveMemoryContext({ repoRoot });
  } catch (error) {
    console.error(`  (tags: could not resolve credentials: ${error.message})`);
    return null;
  }
  if (!context?.baseUrl) {
    console.error("  (tags: no MEMORY_API_URL in any user-scoped memory.env)");
    return null;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const authorized = memoryHeadersForRequest(context, {});
    const res = await memoryFetch(`${context.baseUrl.replace(/\/+$/, "")}/v1/tags`, {
      headers: authorized.headers,
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!res.ok) {
      console.error(`  (tags: HTTP ${res.status} from ${context.baseUrl})`);
      return null;
    }
    const body = await res.json();
    return Array.isArray(body.tags) ? body.tags : [];
  } catch (error) {
    console.error(`  (tags: ${error.message})`);
    return null;
  }
}

async function fetchClients(repoRoot) {
  let context;
  try {
    context = resolveMemoryContext({ repoRoot });
  } catch (error) {
    console.error(`  (client registry: could not resolve credentials: ${error.message})`);
    return null;
  }
  if (!context?.baseUrl) {
    console.error("  (client registry: no MEMORY_API_URL in any user-scoped memory.env)");
    return null;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const authorized = memoryHeadersForRequest(context, {});
    const res = await memoryFetch(`${context.baseUrl.replace(/\/+$/, "")}/v1/clients`, {
      headers: authorized.headers,
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!res.ok) {
      console.error(`  (client registry: HTTP ${res.status} from ${context.baseUrl})`);
      return null;
    }
    const body = await res.json();
    return Array.isArray(body.clients) ? body.clients : [];
  } catch (error) {
    console.error(`  (client registry: ${error.message})`);
    return null;
  }
}

function assertsProjectIdFor(repoRoot, args) {
  const committed = readJson(join(repoRoot, ".agent-memory", "project.json"), {});
  return Boolean(args.project || args.upgradeId || args.writeIdentity || args.workspace || committed.projectId);
}

function planIdentity(repoRoot, identity, args, actions) {
  const path = join(repoRoot, ".agent-memory", "project.json");
  const asked = args.writeIdentity || args.client || args.tenant || args.project || args.upgradeId
    || args.workspace || (args.tags && args.tags.length > 0) || (args.removeTags && args.removeTags.length > 0);
  if (!asked) return;

  const existing = readJson(path, {});
  const assertsProjectId = assertsProjectIdFor(repoRoot, args);
  const changesTags = (args.tags && args.tags.length > 0) || (args.removeTags && args.removeTags.length > 0);
  const tagsAfter = changesTags
    ? normalizeTags([...(existing.tags ?? []), ...(args.tags ?? [])]).filter((tag) => !(args.removeTags ?? []).includes(tag))
    : null;
  const next = {
    setupVersion: 5,
    ...existing,
    ...(assertsProjectId
      ? {
          projectId:
            args.project || args.upgradeId || args.workspace ? identity.projectId : existing.projectId || identity.projectId
        }
      : {}),
    ...(args.tenant ? { tenantId: args.tenant } : {}),
    ...(args.client ? { clientId: identity.clientId } : {}),
    ...(args.workspace ? { kind: "workspace" } : {}),
    ...(tagsAfter && tagsAfter.length > 0 ? { tags: tagsAfter } : {}),
    ...(args.project ? { projectIdPinned: true } : {}),
    repoBinding: currentRepoBinding(repoRoot)
  };
  if (!args.tenant) delete next.tenantId;
  if (tagsAfter && tagsAfter.length === 0) delete next.tags;
  if (existsSync(path) && JSON.stringify(next) === JSON.stringify({ ...existing, ...next })
      && next.projectId === existing.projectId
      && next.clientId === existing.clientId
      && next.tenantId === existing.tenantId
      && JSON.stringify(next.tags ?? null) === JSON.stringify(existing.tags ?? null)
      && next.kind === existing.kind) {
    if (JSON.stringify(currentRepoBinding(repoRoot)) === JSON.stringify(existing.repoBinding)) return;
  }
  const changes = [(args.project || args.upgradeId) && "projectId", args.client && "clientId", args.tenant && "tenantId",
    changesTags && "tags"]
    .filter(Boolean)
    .join(", ");
  const label = existsSync(path)
    ? `.agent-memory/project.json: update (${changes || "repoBinding"})`
    : args.workspace
      ? `.agent-memory/project.json: create workspace "${identity.projectId}"`
    : !assertsProjectId && !identity.clientId && changesTags
      ? ".agent-memory/project.json: record the folder's tags"
    : assertsProjectId
      ? `.agent-memory/project.json: pin project "${identity.projectId}"`
      : `.agent-memory/project.json: file this repo under client "${identity.clientId}"`;
  actions.push({ label, apply: () => writeJsonIfChanged(path, next) });
}

function planSecondaryIdentity(repoRoot, identity, assertsProjectId, actions) {
  const path = join(repoRoot, ".codex", "memory-project.json");
  if (!existsSync(path)) return;
  const existing = readJson(path, {});
  const next = {
    ...existing,
    ...(assertsProjectId || existing.projectId ? { projectId: identity.projectId } : {}),
    ...(identity.clientId ? { clientId: identity.clientId } : {}),
    repoBinding: currentRepoBinding(repoRoot)
  };
  delete next.tenantId;
  if (JSON.stringify(existing) === JSON.stringify(next)) return;
  actions.push({
    label: ".codex/memory-project.json: match the canonical identity",
    apply: () => writeJsonIfChanged(path, next)
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const repoRoot = resolve(args.repo);

  const derived = deriveProjectIdentity(repoRoot);
  const committed = readJson(join(repoRoot, ".agent-memory", "project.json"), null);
  const legacyId =
    committed?.projectId &&
    committed.projectIdPinned !== true &&
    !committed.projectId.includes("/") &&
    derived?.projectId?.endsWith(`/${committed.projectId}`)
      ? derived.projectId
      : "";

  let workspaceId = "";
  if (args.workspace) {
    if (args.project) {
      console.error("--workspace and --project both name the project; use one.");
      return 1;
    }
    const slug = workspaceSlug(args.workspace);
    if (!slug) {
      console.error(`--workspace "${args.workspace}" reduces to an empty name; use letters or digits.`);
      return 1;
    }
    if (gitRemoteUrl(repoRoot)) {
      console.error("");
      console.error("This folder has a git remote, so it is a code project: its id comes from the remote.");
      console.error("Run it here without --workspace (an agent: without the workspace input). Tags still work: --tag ns:slug.");
      return 1;
    }
    workspaceId = `workspace/${slug}`;
    if (committed?.projectId && committed.projectId !== workspaceId) {
      console.error("");
      console.error(`This folder is already "${committed.projectId}", and "${workspaceId}" would file its memories elsewhere.`);
      console.error("Rerun with the same --workspace name, or delete .agent-memory/project.json to start a new workspace.");
      return 1;
    }
  }
  const isWorkspace = Boolean(workspaceId) || committed?.kind === "workspace";

  const identity = {
    projectId: workspaceId
      ? workspaceId
      : args.project
      ? normaliseProjectId(args.project)
      : legacyId || committed?.projectId || derived?.projectId || "",
    tenantId: args.tenant || committed?.tenantId || "",
    clientId: args.client || committed?.clientId || ""
  };

  console.log("");
  console.log(`agent-memory init  ${repoRoot}`);
  console.log(`plugin root        ${PLUGIN_ROOT}`);

  if (!globalInstallPresent() && !isPluginRepo(repoRoot)) {
    console.error("");
    console.error("The agent-memory commands are not on PATH, so there is nothing to wire.");
    console.error("");
    console.error("Install them once on this machine:");
    console.error("  npm i -g <path to your agent-memory-plugin checkout>");
    console.error("  agent-memory-install");
    console.error("");
    console.error("Then rerun agent-memory-init in this repo.");
    return 1;
  }

  if (!identity.projectId) {
    console.error("");
    console.error("Cannot identify this workspace: it has no git remote and no committed project identity.");
    console.error("");
    console.error("A directory name is not a project identity -- two unrelated checkouts could share one,");
    console.error("and their memories would merge. So the id is never guessed. Either:");
    console.error("");
    console.error("  git remote add origin <url>     # then rerun; the id becomes owner/repo");
    console.error("  agent-memory-init --project my-tool");
    console.error("  agent-memory-init --workspace \"Sales\"   # a folder that is not code (sales, marketing, a client)");
    console.error("");
    console.error("--project pins an explicit id in .agent-memory/project.json. Choose something");
    console.error("unlikely to collide with another workspace in your tenant; prefer owner/name.");
    return 1;
  }

  const source = workspaceId
    ? " (--workspace)"
    : args.project
    ? " (--project)"
    : legacyId
      ? ` (upgraded from "${committed.projectId}")`
      : committed?.projectId
        ? " (committed)"
        : " (derived from the git remote)";
  console.log(`project            ${identity.projectId}${source}`);

  const registry = args.client || args.listClients ? await fetchClients(repoRoot) : null;

  if (args.listClients) {
    console.log("");
    if (registry === null) {
      console.log("Could not reach the client registry (no credential, or the API is unreachable).");
      return 1;
    }
    if (registry.length === 0) {
      console.log("No clients exist yet. An admin creates one with:");
      console.log("  POST /v1/admin/clients  {\"clientId\": \"acme\", \"name\": \"Acme Corp\"}");
      return 0;
    }
    console.log(`Clients you can pick from (--client <id>):`);
    for (const client of registry) {
      const label = client.name && client.name !== client.client_id ? `  ${client.name}` : "";
      console.log(`  ${String(client.client_id).padEnd(24)}${label}`);
    }
    return 0;
  }

  if (args.client && registry !== null) {
    const known = registry.map((client) => String(client.client_id));
    if (!known.includes(identity.clientId.toLowerCase())) {
      console.error("");
      console.error(`Client "${identity.clientId}" is not in the registry.`);
      console.error(known.length ? `Known clients: ${known.join(", ")}` : "No clients exist yet.");
      console.error("An admin creates one with POST /v1/admin/clients.");
      return 1;
    }
    identity.clientId = identity.clientId.toLowerCase();
  }

  if (identity.clientId) console.log(`client             ${identity.clientId}`);

  if (args.untags.length > 0) {
    const malformed = args.untags.filter((tag) => !TAG_PATTERN.test(tag));
    if (malformed.length > 0) {
      console.error("");
      console.error(`Not a tag: ${malformed.join(", ")}`);
      return 1;
    }
  }
  const have = new Set(normalizeTags(committed?.tags));
  args.removeTags = [...new Set(args.untags)].filter((tag) => have.has(tag));
  for (const tag of [...new Set(args.untags)].filter((t) => !have.has(t))) {
    console.log(`tags               ${tag} was not on this folder; nothing to remove`);
  }
  const both = args.tags.filter((tag) => args.untags.includes(tag));
  if (both.length > 0) {
    console.error("");
    console.error(`Both adding and removing ${[...new Set(both)].join(", ")}; choose one.`);
    return 1;
  }

  if (args.tags.length > 0) {
    const malformed = args.tags.filter((tag) => !TAG_PATTERN.test(tag));
    if (malformed.length > 0) {
      console.error("");
      console.error(`Not a tag: ${malformed.join(", ")}`);
      console.error("A tag is <namespace>:<slug>. Namespaces: kind, client, product, team, topic. A slug is lowercase letters,");
      console.error("digits, '.', '_' or '-', starting with a letter or digit, up to 64 characters.");
      return 1;
    }
    const wanted = [...new Set([...normalizeTags(committed?.tags), ...args.tags])].filter((tag) => !args.removeTags.includes(tag));
    if (wanted.length > MAX_TAGS) {
      console.error("");
      console.error(`A folder carries at most ${MAX_TAGS} tags; this would make ${wanted.length}.`);
      return 1;
    }
    const known = await fetchTags(repoRoot);
    if (known === null) {
      console.log("tags               kept without checking: the service could not be asked (rerun later to verify)");
    } else {
      const active = new Set(known.filter((t) => t && t.status !== "archived").map((t) => String(t.tag)));
      const unknown = [...new Set(args.tags)].filter((tag) => !active.has(tag));
      if (unknown.length > 0) {
        console.error("");
        console.error(`Unknown or archived tag(s): ${unknown.join(", ")}`);
        console.error(active.size ? `Tags you can use: ${[...active].sort().join(", ")}` : "No tags exist yet.");
        console.error("An owner or admin adds team, topic and kind tags (memory_tag_save); client and product tags come from the catalogs.");
        return 1;
      }
    }
  }
  if (args.tags.length > 0 || args.removeTags.length > 0) {
    const finalTags = normalizeTags([...normalizeTags(committed?.tags), ...args.tags]).filter((tag) => !args.removeTags.includes(tag));
    console.log(`tags               ${finalTags.length ? finalTags.join(", ") : "(none)"}`);
  }
  console.log("");

  const global = !isPluginRepo(repoRoot);
  console.log(`install            ${global ? "global commands on PATH" : "plugin source checkout (points at its own tree)"}`);
  console.log("");

  const actions = [];
  const identityArgs = { ...args, upgradeId: Boolean(legacyId) };
  planIdentity(repoRoot, identity, identityArgs, actions);
  planSecondaryIdentity(repoRoot, identity, assertsProjectIdFor(repoRoot, identityArgs), actions);
  planMcp(repoRoot, global, actions);
  planOpenCode(repoRoot, global, actions);
  planHooks(repoRoot, args.hooks, global, actions);
  planCursor(repoRoot, global, actions);
  planCodexHooks(repoRoot, args.hooks, global, actions);
  planInstructions(repoRoot, actions);
  if (!(isWorkspace && !existsSync(join(repoRoot, ".git")))) planGitignore(repoRoot, actions);
  planRegistry(repoRoot, identity, actions);

  if (actions.length === 0) {
    console.log("Nothing to do: this repo is already set up.");
    const report = inspectMemorySetup(repoRoot);
    for (const warning of report.warnings ?? []) console.log(`  note  ${warning.surface}: ${warning.message}`);
    return 0;
  }

  if (args.check) {
    console.log(`${actions.length} change(s) needed:`);
    for (const action of actions) console.log(`  - ${action.label}`);
    console.log("");
    console.log("Run without --check to apply.");
    return 1;
  }

  let changed = 0;
  for (const action of actions) {
    const wrote = action.apply();
    console.log(`  ${wrote ? "applied" : "no-op "}  ${action.label}`);
    if (wrote) changed += 1;
  }
  console.log("");
  console.log(`${changed} file(s) changed.`);

  const report = inspectMemorySetup(repoRoot);
  if (!report.identityOk) {
    console.log("");
    console.log("Identity still has a blocking problem:");
    for (const issue of report.identityIssues) console.log(`  - ${issue.surface}: ${issue.message}`);
    return 1;
  }
  for (const warning of report.warnings ?? []) console.log(`  note  ${warning.surface}: ${warning.message}`);
  console.log("");
  const doctor = global
    ? "agent-memory-doctor"
    : `node ${relative(repoRoot, join(PLUGIN_ROOT, "scripts/memory/memory-doctor.mjs")).replace(/\\/g, "/")}`;
  console.log(`Done. Verify with: ${doctor}`);
  return 0;
}

try {
  process.exit(await main());
} catch (error) {
  console.error(`init-project failed: ${error?.stack || error}`);
  process.exit(2);
}
