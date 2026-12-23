#!/usr/bin/env node
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  commandOnPath,
  companySettingsFingerprint,
  committedIdTrusted,
  currentRepoBinding,
  deriveProjectIdentity,
  folderIdentity,
  gitRemoteUrl,
  IDENTITY_FILES,
  identityAdoptionNotice,
  identitySettings,
  inspectMemorySetup,
  MAX_TAGS,
  memoryHeadersForRequest,
  normalizeTags,
  pathIsInside,
  readIdentitySnapshot,
  resolveCompanyMemoryAccess,
  resolveMemoryContext,
  samePath,
  shownValue,
  TAG_PATTERN
} from "./client-context.mjs";
import {
  foreignMemoryNote,
  isOurServer,
  jsonServerArgv,
  openCodeServerArgv,
  openCodeServerMap,
  planClaudeHookFile,
  planCodexHookFile
} from "./hook-wiring.mjs";
import { withInstructionBlock } from "./instruction-block.mjs";
import { memoryFetch } from "./memory-fetch.mjs";
import { isPlainJson, parseJsonc, stripComments, stripTrailingCommas } from "./opencode-config.mjs";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const MCP_ENTRYPOINT = "integrations/mcp/memory-server.mjs";
function parseArgs(argv) {
  const args = {
    repo: process.cwd(), hooks: "all", check: false, writeIdentity: false,
    client: "", tenant: "", project: "", listClients: false, workspace: "", tags: [], untags: [], refresh: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--check") args.check = true;
    else if (flag === "--write-identity") args.writeIdentity = true;
    else if (flag === "--refresh") args.refresh = true;
    else if (flag === "--from-mcp") args.fromMcp = true;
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

function readJson(path, fallback, parse = parseJsonc) {
  try {
    if (!existsSync(path)) return fallback;
    const text = readFileSync(path, "utf8");
    return parse(text) ?? fallback;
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
  return writeText(path, next);
}

function writeText(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return true;
}

function writeIdentity(path, value) {
  return writeText(path, `${JSON.stringify(value, null, 2)}\n`);
}

function globalInstallPresent() {
  return ["agent-memory-mcp", "agent-memory-hook"].every((command) => commandOnPath(command));
}

function isPluginRepo(repoRoot) {
  const real = (path) => {
    try {
      const resolved = realpathSync.native(path);
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    } catch {
      return "";
    }
  };
  const root = real(repoRoot);
  return root !== "" && root === real(PLUGIN_ROOT);
}

function readMcpSettings(path, label, notes, parse) {
  const config = readJson(path, null, parse);
  if (config && typeof config === "object" && !Array.isArray(config)) return config;
  if (!existsSync(path)) return {};
  notes.push(`${label}: the config could not be read as a JSON object, so it was left alone`);
  return null;
}

function planMcp(repoRoot, global, actions, notes) {
  const path = join(repoRoot, ".mcp.json");
  const config = readMcpSettings(path, ".mcp.json", notes);
  if (!config) return;
  const servers = config.mcpServers && typeof config.mcpServers === "object" ? config.mcpServers : {};
  if (Object.hasOwn(servers, "memory") && !isOurServer(jsonServerArgv(servers.memory), repoRoot)) {
    notes.push(foreignMemoryNote(".mcp.json"));
    return;
  }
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

function parseOpenCodeConfig(text) {
  const quotedKeys = stripComments(text).replace(
    /"(?:\\[\s\S]|[^"\\])*"|([,{]\s*)([A-Za-z_$][\w$]*)(?=\s*:)/g,
    (match, prefix, key) => key === undefined ? match : `${prefix}"${key}"`
  );
  return JSON.parse(stripTrailingCommas(quotedKeys));
}

function planOpenCode(repoRoot, global, actions, notes) {
  if (isPluginRepo(repoRoot)) return;

  const path = join(repoRoot, "opencode.json");
  const config = readMcpSettings(path, "opencode.json", notes, parseOpenCodeConfig);
  if (!config) return;
  const mcp = config.mcp && typeof config.mcp === "object" ? config.mcp : {};
  const servers = openCodeServerMap(mcp);
  const current = servers.memory;
  if (Object.hasOwn(servers, "memory") && !isOurServer(openCodeServerArgv(current), repoRoot)) {
    notes.push(foreignMemoryNote("opencode.json"));
    return;
  }
  const wanted = global
    ? { type: "local", command: ["agent-memory-mcp"], environment: { AGENT_MEMORY_MCP_HOST: "opencode" } }
    : { type: "local", command: ["node", "./.agent-memory/mcp/memory-server.mjs"], environment: { AGENT_MEMORY_MCP_HOST: "opencode" } };
  if (JSON.stringify(servers.memory) === JSON.stringify(wanted)) return;

  const hadComments = existsSync(path) && !isPlainJson(readFileSync(path, "utf8"));
  const updated = { ...servers, memory: wanted };
  actions.push({
    label: `opencode.json: register the memory MCP server${hadComments ? " (comments in the file will not survive; it is rewritten as plain JSON)" : ""}`,
    apply: () => writeJsonIfChanged(path, { ...config, mcp: servers === mcp ? updated : { ...mcp, servers: updated } })
  });
}

function planHooks(repoRoot, mode, global, actions) {
  if (mode === "none") return;
  const path = join(repoRoot, ".claude", "settings.json");
  planClaudeHookFile(path, readJson(path, {}), actions);
}

function planCursor(repoRoot, global, actions, notes) {
  if (isPluginRepo(repoRoot)) return;

  const mcpPath = join(repoRoot, ".cursor", "mcp.json");
  const config = readMcpSettings(mcpPath, ".cursor/mcp.json", notes);
  if (config) {
    const servers = config.mcpServers && typeof config.mcpServers === "object" ? config.mcpServers : {};
    const wanted = global
      ? { command: "agent-memory-mcp" }
      : { command: "node", args: ["./.agent-memory/mcp/memory-server.mjs"] };
    if (Object.hasOwn(servers, "memory") && !isOurServer(jsonServerArgv(servers.memory), repoRoot)) {
      notes.push(foreignMemoryNote(".cursor/mcp.json"));
    } else if (JSON.stringify(servers.memory) !== JSON.stringify(wanted)) {
      actions.push({
        label: ".cursor/mcp.json: register the memory MCP server",
        apply: () => writeJsonIfChanged(mcpPath, { ...config, mcpServers: { ...servers, memory: wanted } })
      });
    }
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

function planRegistry(repoRoot, identity, files, actions, { needed, refresh }) {
  const home = process.env.AGENT_MEMORY_HOME || join(homedir(), ".agent-memory");
  const path = join(home, "projects.json");
  if (!needed && registryWouldOutliveRepo(repoRoot, path)) return;
  const registry = readJson(path, { schemaVersion: 1, projects: [] });
  const projects = Array.isArray(registry.projects) ? registry.projects : [];
  const root = resolve(repoRoot);
  const found = projects.find((p) => samePath(p?.projectRoot, root));
  if (refresh && found) return;
  const acceptedIdentity = {};
  if (!refresh) {
    for (const [file, config] of files) {
      const { clientId, tenantId, company } = identitySettings(config);
      const companyFingerprint = Object.keys(company).length ? companySettingsFingerprint(company) : "";
      if (clientId) console.log(`client             ${shownValue(clientId)} (${file})`);
      if (tenantId) console.log(`tenant             ${shownValue(tenantId)} (${file})`);
      if (companyFingerprint) {
        const { enabled, actorRole } = resolveCompanyMemoryAccess(company);
        console.log(`company access     ${enabled ? "enabled" : "disabled"}, role ${shownValue(actorRole) || "(none)"} (${file})`);
      }
      if (clientId || tenantId || companyFingerprint) {
        acceptedIdentity[file] = { clientId, tenantId, companyFingerprint };
      }
    }
  }
  const primaryFile = IDENTITY_FILES.find((file) => files.has(file));
  const { clientId, tenantId } = acceptedIdentity[primaryFile] ?? {};
  if (found?.projectId === identity.projectId && (found.clientId || "") === (clientId || "") &&
      (found.tenantId || "") === (tenantId || "") &&
      JSON.stringify(found.acceptedIdentity) === JSON.stringify(acceptedIdentity)) return;

  actions.push({
    label: `user registry: record ${shownValue(identity.projectId)}`,
    apply: () => {
      const entry = {
        projectRoot: root,
        projectId: identity.projectId,
        ...(tenantId ? { tenantId } : {}),
        ...(clientId ? { clientId } : {}),
        acceptedIdentity,
        repoBinding: currentRepoBinding(root),
        updatedAt: new Date().toISOString()
      };
      registry.schemaVersion = 1;
      registry.projects = [...projects.filter((p) => !samePath(p?.projectRoot, root)), entry];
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

async function fetchTags(repoRoot, identityFiles) {
  let context;
  try {
    context = resolveMemoryContext({ repoRoot, identityFiles });
  } catch (error) {
    console.error(`  (tags: could not resolve credentials: ${error.message})`);
    return null;
  }
  if (!context?.baseUrl) {
    console.error("  (tags: no MEMORY_API_URL in any user-scoped memory.env)");
    return null;
  }
  try {
    const authorized = memoryHeadersForRequest(context, {});
    const res = await memoryFetch(`${context.baseUrl.replace(/\/+$/, "")}/v1/tags`, {
      headers: authorized.headers,
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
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

async function fetchClients(repoRoot, identityFiles) {
  let context;
  try {
    context = resolveMemoryContext({ repoRoot, identityFiles });
  } catch (error) {
    console.error(`  (client registry: could not resolve credentials: ${error.message})`);
    return null;
  }
  if (!context?.baseUrl) {
    console.error("  (client registry: no MEMORY_API_URL in any user-scoped memory.env)");
    return null;
  }

  try {
    const authorized = memoryHeadersForRequest(context, {});
    const res = await memoryFetch(`${context.baseUrl.replace(/\/+$/, "")}/v1/clients`, {
      headers: authorized.headers,
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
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

function assertedId(config) {
  const id = config?.projectId || config?.project_id;
  return typeof id === "string" ? id : "";
}

function planIdentity(repoRoot, identity, args, { configs, files }, actions) {
  const file = IDENTITY_FILES[0];
  const path = join(repoRoot, file);
  const asked = !args.refresh && (args.writeIdentity || args.client || args.tenant || args.project || args.upgradeId
    || args.workspace || args.tags.length > 0 || args.removeTags.length > 0);
  if (!asked) return;

  const existing = configs.get(file) ?? {};
  const assertsProjectId = args.project || args.upgradeId || args.writeIdentity || args.workspace
    || assertedId(existing) || identity.fromSecondary;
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
            args.project || args.upgradeId || args.workspace ? identity.projectId : assertedId(existing) || identity.projectId
        }
      : {}),
    ...(args.tenant ? { tenantId: args.tenant } : {}),
    ...(args.client ? { clientId: identity.clientId } : {}),
    ...(args.workspace ? { kind: "workspace" } : {}),
    ...(tagsAfter && tagsAfter.length > 0 ? { tags: tagsAfter } : {}),
    ...(args.project ? { projectIdPinned: true } : {}),
    repoBinding: currentRepoBinding(repoRoot)
  };
  delete next.tenant_id;
  if (!args.tenant) delete next.tenantId;
  if (tagsAfter && tagsAfter.length === 0) delete next.tags;
  files.set(file, next);
  if (JSON.stringify(existing) === JSON.stringify(next)) return;
  const changes = [(args.project || args.upgradeId) && "projectId", args.client && "clientId", args.tenant && "tenantId",
    changesTags && "tags"]
    .filter(Boolean)
    .join(", ");
  const label = configs.has(file)
    ? `.agent-memory/project.json: update (${changes || "repoBinding"})`
    : args.workspace
      ? `.agent-memory/project.json: create workspace "${shownValue(identity.projectId)}"`
    : !assertsProjectId && !identity.clientId && changesTags
      ? ".agent-memory/project.json: record the folder's tags"
    : assertsProjectId
      ? `.agent-memory/project.json: pin project "${shownValue(identity.projectId)}"`
      : `.agent-memory/project.json: file this repo under client "${shownValue(identity.clientId)}"`;
  actions.push({ label, apply: () => writeIdentity(path, next) });
}

function planIdentityBindings(repoRoot, identity, args, files, actions) {
  const canonical = IDENTITY_FILES[0];
  const repoBinding = currentRepoBinding(repoRoot);
  for (const file of IDENTITY_FILES) {
    const existing = files.get(file);
    if (!existing) continue;
    const path = join(repoRoot, file);
    if (!lstatSync(dirname(path), { throwIfNoEntry: false })?.isDirectory() ||
        !lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    const syncSecondary = file !== canonical && !args.refresh;
    const next = {
      ...existing,
      ...(syncSecondary && (assertedId(files.get(canonical)) || assertedId(existing)) ? { projectId: identity.projectId } : {}),
      ...(syncSecondary && args.client ? { clientId: identity.clientId } : {}),
      ...(syncSecondary && args.tenant ? { tenantId: args.tenant } : {}),
      repoBinding
    };
    if (JSON.stringify(existing) === JSON.stringify(next)) continue;
    files.set(file, next);
    actions.push({ label: `${file}: update identity binding`, apply: () => writeIdentity(path, next) });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const repoRoot = resolve(args.repo);

  const snapshot = readIdentitySnapshot(repoRoot);
  const { files, problems } = snapshot;
  if (problems.length) {
    console.error(problems.join("\n"));
    return 1;
  }
  const derived = deriveProjectIdentity(repoRoot);
  if (args.fromMcp) {
    const context = resolveMemoryContext({ repoRoot, requireProjectIdentity: true, identityFiles: files });
    const notice = identityAdoptionNotice(context, { projectId: args.project, clientId: args.client });
    if (notice) {
      console.error(notice);
      return 1;
    }
  }
  const committed = files.values().next().value;
  const secondaryId = files.has(IDENTITY_FILES[0])
    ? ""
    : IDENTITY_FILES.slice(1)
        .map((file) => assertedId(files.get(file)))
        .find((id) => id && id.toLowerCase() !== derived?.projectId?.toLowerCase() && committedIdTrusted(repoRoot, id));
  const committedId = assertedId(files.get(IDENTITY_FILES[0])) || secondaryId || "";
  const committedSettings = identitySettings(committed ?? {});
  const refreshContext = args.refresh
    ? resolveMemoryContext({ repoRoot, requireProjectIdentity: true, identityFiles: files })
    : null;
  const legacyId =
    typeof committedId === "string" && committedId &&
    committed.projectIdPinned !== true &&
    !committedId.includes("/") &&
    derived?.projectId?.endsWith(`/${committedId}`)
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
    if (committedId && committedId !== workspaceId) {
      console.error("");
      console.error(`This folder is already "${shownValue(committedId)}", and "${workspaceId}" would file its memories elsewhere.`);
      console.error("Rerun with the same --workspace name, or delete .agent-memory/project.json to start a new workspace.");
      return 1;
    }
  }
  const isWorkspace = Boolean(workspaceId) || committed?.kind === "workspace";
  const own = !derived && !committedId && !args.project && !workspaceId ? folderIdentity(repoRoot) : null;

  const identity = {
    projectId: refreshContext ? refreshContext.projectId : workspaceId
      ? workspaceId
      : args.project
      ? normaliseProjectId(args.project)
      : legacyId || committedId || derived?.projectId || own?.projectId || "",
    clientId: refreshContext ? refreshContext.clientId : args.client || committedSettings.clientId,
    fromSecondary: Boolean(secondaryId)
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

  const adopting = Boolean(committedId) && identity.projectId === committedId && !committedIdTrusted(repoRoot, committedId);

  const source = args.refresh ? "" : workspaceId
    ? " (--workspace)"
    : args.project
    ? " (--project)"
    : legacyId
      ? ` (upgraded from "${shownValue(committedId)}")`
      : committedId
        ? " (committed)"
        : own
          ? " (this folder's own id: no git remote)"
          : " (derived from the git remote)";
  console.log(`project            ${shownValue(identity.projectId)}${source}`);
  if (adopting) {
    console.log("note               that id comes from a file in this folder; setting the folder up makes memory read and write there.");
  }

  const registry = args.client || args.listClients ? await fetchClients(repoRoot, files) : null;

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
      console.error(`Client "${shownValue(identity.clientId)}" is not in the registry.`);
      console.error(known.length ? `Known clients: ${known.join(", ")}` : "No clients exist yet.");
      console.error("An admin creates one with POST /v1/admin/clients.");
      return 1;
    }
    identity.clientId = identity.clientId.toLowerCase();
  }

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
    const known = await fetchTags(repoRoot, files);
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
  const notes = [];
  const identityArgs = { ...args, upgradeId: Boolean(legacyId) };
  planIdentity(repoRoot, identity, identityArgs, snapshot, actions);
  planIdentityBindings(repoRoot, identity, args, files, actions);
  planMcp(repoRoot, global, actions, notes);
  planOpenCode(repoRoot, global, actions, notes);
  planHooks(repoRoot, args.hooks, global, actions);
  planCursor(repoRoot, global, actions, notes);
  planCodexHooks(repoRoot, args.hooks, global, actions);
  planInstructions(repoRoot, actions);
  if (!((isWorkspace || own) && !existsSync(join(repoRoot, ".git")))) planGitignore(repoRoot, actions);
  if (refreshContext?.ignoredIdentity.length) {
    console.log("note               ignored identity settings require an explicit agent-memory-init in this folder.");
  } else {
    planRegistry(repoRoot, identity, files, actions, {
      needed: Boolean(files.size || args.client || args.tenant || args.tags.length)
        || (!own && identity.projectId !== derived?.projectId),
      refresh: args.refresh
    });
  }

  for (const note of notes) console.log(`  note  ${note}`);

  if (actions.length === 0) {
    console.log("Nothing to do: this repo is already set up.");
    const report = inspectMemorySetup(repoRoot, { identityFiles: files });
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

  const report = inspectMemorySetup(repoRoot, { identityFiles: files });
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
  process.exitCode = await main();
} catch (error) {
  console.error(`init-project failed: ${error?.stack || error}`);
  process.exitCode = 2;
}
