#!/usr/bin/env node
import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir, tmpdir } from "node:os";
import {
  commandOnPath,
  currentRepoBinding,
  defaultRegistryPath,
  describeIgnoredIdentity,
  inspectMemorySetup,
  parseEnvFile,
  pathIsInside,
  requireMemoryContext,
  resolveMemoryContext,
  pluginVersion,
  samePath,
  userMemoryEnvPaths
} from "./client-context.mjs";
import { compareVersions } from "./version-compare.mjs";
import {
  CODEX_HOOK_EVENT_NAMES,
  HOOK_EVENT_NAMES,
  isOurServer,
  jsonServerArgv,
  nodeServerArg,
  openCodeServerArgv,
  openCodeServerMap,
  readCodexMemory,
  readHookSettings,
  userHookPaths
} from "./hook-wiring.mjs";
import { findOpencodeConfig, parseJsonc } from "./opencode-config.mjs";
import { MEMORY_FAILURE, classifyMemoryFailure, httpError } from "./memory-errors.mjs";
import { memoryFetch } from "./memory-fetch.mjs";
import { pendingWriteStatus } from "./offline-queue.mjs";

const args = new Set(process.argv.slice(2));
const asJson = args.has("--json");
const skipNetwork = args.has("--no-network");
const autoFix = args.has("--fix");
const pruneRegistry = args.has("--prune-registry");
const repoRoot = process.env.AGENT_MEMORY_HOOK_REPO_ROOT || process.env.CLAUDE_PROJECT_DIR || process.cwd();

const OK = "ok";
const WARN = "warn";
const FAIL = "fail";

const checks = [];
function record(status, name, detail, fix = "") {
  checks.push({ status, name, detail, fix });
}

function legacyQueueFileCount(root) {
  try {
    const metadata = join(root, ".agent-memory");
    if (!lstatSync(metadata).isDirectory()) return 0;
    const pending = join(metadata, "pending");
    if (!lstatSync(pending).isDirectory()) return 0;
    return readdirSync(pending, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith(".json")).length;
  } catch {
    return 0;
  }
}

function describeSecret(value) {
  if (!value) return "absent";
  return `present (${String(value).length} chars)`;
}

function bindingText(binding) {
  if (!binding || typeof binding !== "object") return "(none)";
  if (binding.type === "git-remote") return `git-remote ${String(binding.remoteHash || "").slice(0, 26)}...`;
  if (binding.type === "directory") return `directory "${binding.rootName}"`;
  return JSON.stringify(binding);
}

function pruneUserRegistry() {
  const path = defaultRegistryPath();
  if (!path || !existsSync(path)) {
    console.log(`no user registry at ${path || "(no home)"}; nothing to prune`);
    return 0;
  }
  let registry;
  try {
    registry = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    console.error(`could not read ${path}: ${error.message}`);
    return 2;
  }
  const projects = Array.isArray(registry.projects) ? registry.projects : [];
  const newestFirst = [...projects].sort((a, b) =>
    String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""))
  );

  const kept = [];
  const dropped = [];
  for (const entry of newestFirst) {
    const root = String(entry.projectRoot || "");

    if (root && kept.some((k) => samePath(k.projectRoot, root))) {
      dropped.push({ entry, why: "duplicate of a newer entry for the same directory" });
      continue;
    }
    if (!root || !existsSync(root)) {
      dropped.push({ entry, why: "path no longer exists" });
      continue;
    }
    if (pathIsInside(root, tmpdir()) && !pathIsInside(path, tmpdir())) {
      dropped.push({ entry, why: "temporary directory; no longer recorded in a durable registry" });
      continue;
    }
    kept.push(entry);
  }

  if (dropped.length === 0) {
    console.log(`user registry: ${projects.length} entr(ies), nothing to prune`);
    return 0;
  }
  for (const { entry, why } of dropped) {
    console.log(`  drop  ${String(entry.projectId || "(no id)").padEnd(32)} ${why}`);
    console.log(`        ${entry.projectRoot || "(no path)"}`);
  }
  const order = new Map(projects.map((entry, index) => [entry, index]));
  kept.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
  registry.schemaVersion = 1;
  registry.projects = kept;
  writeFileSync(path, `${JSON.stringify(registry, null, 2)}
`, "utf8");
  console.log("");
  console.log(`pruned ${dropped.length} of ${projects.length} entr(ies); ${kept.length} remain in ${path}`);
  return 0;
}

async function repair() {
  const { spawnSync } = await import("node:child_process");
  const script = join(dirname(fileURLToPath(import.meta.url)), "init-project.mjs");
  console.log("repairing memory wiring and repository bindings...");
  const result = spawnSync(process.execPath, [script, "--repo", repoRoot, "--refresh"], { encoding: "utf8" });
  const interesting = /applied|no-op|changed|Nothing to do|Cannot identify|Not refreshed/;
  for (const line of String(result.stdout || "").split(/\r?\n/)) {
    if (interesting.test(line)) console.log(`  ${line.trim()}`);
  }
  if (result.status !== 0 && String(result.stderr || "").trim()) console.error(String(result.stderr).trim());
  console.log("");
}

function registrationProblem(argv) {
  const [program] = argv;
  const script = nodeServerArg(argv);
  if (isAbsolute(program) && !existsSync(program)) return `names a program that no longer exists: ${program}`;
  if (script && isAbsolute(script) && !existsSync(script)) return `names a server file that no longer exists: ${script}`;
  const byName = !isAbsolute(program) || !script || !isAbsolute(script);
  return process.platform === "win32" && byName
    ? "starts the server by name, so a program of that name in the opened folder would run instead"
    : "";
}

function checkUserRegistrations() {
  const home = homedir();
  const claudeDirs = [home, process.env.CLAUDE_CONFIG_DIR].filter(Boolean);
  const hosts = [
    ...[...new Set(claudeDirs.map((dir) => join(dir, ".claude.json")))].map((path) => ({
      host: "claude", path, argv: (text) => jsonServerArgv(parseJsonc(text)?.mcpServers?.memory)
    })),
    { host: "cursor", path: join(home, ".cursor", "mcp.json"), argv: (text) => jsonServerArgv(parseJsonc(text)?.mcpServers?.memory) },
    {
      host: "opencode",
      path: findOpencodeConfig({ home })?.path,
      argv: (text) => openCodeServerArgv(openCodeServerMap(parseJsonc(text)?.mcp).memory)
    },
    { host: "codex", path: join(process.env.CODEX_HOME || join(home, ".codex"), "config.toml"), argv: (text) => readCodexMemory(text).argv }
  ];

  for (const { host, path, argv: read } of hosts) {
    if (!path || !existsSync(path)) continue;
    let argv = [];
    try {
      argv = read(readFileSync(path, "utf8"));
    } catch (error) {
      record(WARN, `${host} server registration`, `${path} cannot be read (${error?.code ?? "error"})`);
      continue;
    }
    if (!argv.length || !isOurServer(argv)) continue;
    const problem = registrationProblem(argv);
    record(problem ? WARN : OK, `${host} server registration`, `${path}: ${problem || "registered"}`,
      problem ? "run agent-memory-install" : "");
  }
}

function checkCodexHookOverride() {
  if (process.platform !== "win32") return;
  const path = userHookPaths().codex;
  let ours;
  try {
    ours = Object.values(readHookSettings(path).hooks ?? {})
      .flatMap((groups) => (Array.isArray(groups) ? groups : []))
      .flatMap((group) => group?.hooks ?? [])
      .filter((hook) => /^agent-memory-hook\s/.test(String(hook?.command ?? "")));
  } catch {
    return;
  }
  if (!ours.length) return;

  let problem = "";
  for (const hook of ours) {
    const line = hook.commandWindows ?? hook.command_windows;
    if (!line) {
      problem = "a hook starts by name, so a program of that name in the opened folder would run instead";
      break;
    }
    const gone = [...String(line).matchAll(/'((?:[^']|'')*)'/g)]
      .map((match) => match[1].replaceAll("''", "'"))
      .find((file) => isAbsolute(file) && !existsSync(file));
    if (gone) {
      problem = `a hook names a file that no longer exists: ${gone}`;
      break;
    }
  }
  record(problem ? WARN : OK, "codex hook commands (user level)", `${path}: ${problem || "start by absolute path"}`,
    problem ? "run agent-memory-install" : "");
}

async function main() {
  if (autoFix) await repair();
  const context = resolveMemoryContext({ repoRoot, requireProjectIdentity: true });
  const report = inspectMemorySetup(repoRoot);
  const current = currentRepoBinding(repoRoot);

  const envPaths = userMemoryEnvPaths();
  const presentEnvPaths = envPaths.filter((p) => existsSync(p));
  if (presentEnvPaths.length === 0) {
    record(FAIL, "env files", `none of ${envPaths.length} candidate paths exist`,
      "create ~/.agent-memory/memory.env with MEMORY_API_URL and MEMORY_API_KEY");
  } else {
    const parsed = presentEnvPaths.map((path) => ({ path, env: parseEnvFile(path) }));
    const lines = parsed.map(({ path, env }) => `${path} [${Object.keys(env).join(", ") || "empty"}]`);
    const winnerFor = (key) => {
      for (let i = parsed.length - 1; i >= 0; i -= 1) {
        if (parsed[i].env[key]) return parsed[i];
      }
      return null;
    };
    const shadowed = [];
    for (const key of ["MEMORY_API_URL", "MEMORY_API_KEY"]) {
      const winner = winnerFor(key);
      if (!winner) continue;
      for (const candidate of parsed) {
        if (candidate === winner) continue;
        if (candidate.env[key] && candidate.env[key] !== winner.env[key]) {
          shadowed.push({ key, loser: candidate.path, winner: winner.path });
        }
      }
    }
    const last = presentEnvPaths[presentEnvPaths.length - 1];
    if (shadowed.length > 0) {
      const detail = shadowed
        .map((s) => `${s.key}: ${s.winner} wins, ${s.loser} holds a different value`)
        .join("\n    ");
      record(WARN, "env files", `${lines.join("\n    ")}\n    ${detail}`,
        "the shadowed value is stale and nothing reads it -- delete that line (or the file) rather " +
        "than keeping two copies of a credential in step");
    } else {
      record(OK, "env files", lines.join("\n    "),
        presentEnvPaths.length > 1
          ? `${presentEnvPaths.length} files are live and agree; ${last} is the one that wins, so the ` +
            "others are redundant copies of a credential and are safer deleted"
          : "");
    }
  }

  {
    const registryPath = defaultRegistryPath();
    if (registryPath && existsSync(registryPath)) {
      let entries = [];
      try {
        const parsedRegistry = JSON.parse(readFileSync(registryPath, "utf8"));
        entries = Array.isArray(parsedRegistry.projects) ? parsedRegistry.projects : [];
      } catch {
        entries = [];
      }
      const dead = entries.filter((e) => !e.projectRoot || !existsSync(String(e.projectRoot)));
      const seen = [];
      const duplicates = entries.filter((e) => {
        const root = String(e.projectRoot || "");
        if (!root) return false;
        if (seen.some((other) => samePath(other, root))) return true;
        seen.push(root);
        return false;
      });
      if (dead.length > 0 || duplicates.length > 0) {
        const parts = [];
        if (dead.length > 0) parts.push(`${dead.length} point at paths that no longer exist`);
        if (duplicates.length > 0) parts.push(`${duplicates.length} name a directory already listed`);
        record(OK, "user registry", `${entries.length} entr(ies); ${parts.join(", ")}`,
          "this is an index, not an authority -- it grants no access and cannot redirect a write. " +
          "Clear it with: agent-memory-doctor --prune-registry");
      }
    }
  }

  if (context.repoRoot) {
    record(OK, "project root",
      `${context.repoRoot} (from ${context.repoRootSource || "cwd"})  cwd=${repoRoot}`,
      context.repoRootInvalidOverride
        ? `AGENT_MEMORY_REPO_ROOT was set to ${context.repoRootInvalidOverride} and ignored: it is not a project directory`
        : "");
  }
  if (context.folderProject) {
    record(OK, "identity", `${context.projectId} (this folder's own id: no git remote and no identity file that names one)`);
  } else if (context.projectIdentityPath && !context.projectIdentityDerived) {
    record(OK, "identity", `${context.projectId} (pinned in ${context.projectIdentityPath})`);
  } else if (context.projectId && context.projectIdentityPath) {
    record(OK, "identity",
      `${context.projectId} (derived from the git remote; the committed file records the client, not an id, so identity follows the remote)`);
  } else if (context.projectId) {
    record(OK, "identity", `${context.projectId} (derived from the git remote; no committed file needed)`,
      "commit one only to pin an id that must not follow the remote, or to record a client: agent-memory-init --client <id>");
  } else {
    record(FAIL, "identity", "no git remote and no committed identity, so this workspace cannot be named",
      "add a git remote, or run: agent-memory-init --project owner/name");
  }

  for (const entry of context.ignoredIdentity) {
    record(WARN, "ignored identity", describeIgnoredIdentity(entry),
      "if you trust this folder, run agent-memory-init in it");
  }

  record(OK, "resolved scope",
    `tenant=${context.tenantId || "(none)"}  project=${context.projectId || "(none)"}  user=${context.userId || "(none)"}`);

  {
    const missing = ["agent-memory-mcp", "agent-memory-hook"].filter((command) => !commandOnPath(command));
    record(
      missing.length === 0 ? OK : FAIL,
      "plugin commands",
      missing.length === 0 ? "agent-memory-mcp and agent-memory-hook are on PATH" : `not on PATH: ${missing.join(", ")}`,
      missing.length === 0 ? "" : "install them once on this machine: npm i -g <path to your agent-memory-plugin checkout> && agent-memory-install"
    );
  }

  const recorded = report.primaryIdentity?.repoBinding;
  const bindingMatches = report.identityOk;
  record(bindingMatches ? OK : FAIL, "repo binding",
    `recorded ${bindingText(recorded)}\n    current  ${bindingText(current)}`,
    bindingMatches ? "" : "run agent-memory-doctor --fix to refresh the binding for this repo");

  record(context.projectInitialized ? OK : FAIL, "projectInitialized",
    context.projectInitialized
      ? "true -- memory read/write tools are exposed"
      : `false -- MCP runs in setup-only mode and hooks fail: ${context.projectDisabledReason}`,
    context.projectInitialized ? "" : "fix the identity problems above; install warnings alone never disable memory");

  for (const issue of report.identityIssues || []) {
    record(FAIL, `identity: ${issue.surface}`, issue.message, "rerun project setup");
  }
  for (const warning of report.warnings || []) {
    record(WARN, `install: ${warning.surface}`, warning.message,
      "cosmetic -- reported for hygiene, does not disable memory");
  }

  record(context.baseUrl ? OK : FAIL, "MEMORY_API_URL", context.baseUrl || "not set",
    context.baseUrl ? "" : "set MEMORY_API_URL in your user-scoped memory.env");

  const keyKind = context.projectApiKey ? "project-scoped" : context.adminApiKey ? "user or root (MEMORY_API_KEY)" : "none";
  record(context.apiKey ? OK : WARN, "credential",
    `kind=${keyKind}  ${describeSecret(context.apiKey)}`,
    context.apiKey ? "" : "no API key found; the API will answer 401 unless it runs with auth disabled");

  record(context.companyMemoryAccess?.enabled ? WARN : OK, "company memory access",
    context.companyMemoryAccess?.enabled
      ? `enabled for this repo (actorRole=${context.companyMemoryAccess.actorRole || "(none configured)"})`
      : "not enabled for this repo (default, and correct for most repos)");

  const retired = [
    {
      name: "MEMORY_DEFAULT_USER_ID",
      why: "overrides the row owner and the audit actor, so writes and audit entries are attributed to it instead of to your credential",
      fix: "delete the line from your memory.env"
    },
    {
      name: "MEMORY_TENANT_ID",
      why: "the tenant comes from your API key; a value here can only disagree with it, and a stale one silently writes to a tenant nobody reads",
      fix: "delete the line from your memory.env"
    }
  ];
  const stale = [];
  for (const setting of retired) {
    for (const path of presentEnvPaths) {
      const value = parseEnvFile(path)[setting.name];
      if (value) stale.push({ ...setting, path, value });
    }
  }
  if (stale.length === 0) {
    record(OK, "retired settings", "none present");
  } else {
    for (const entry of stale) {
      record(WARN, `retired setting: ${entry.name}`,
        `${entry.name}=${entry.value} in ${entry.path}
    ${entry.why}`,
        entry.fix);
    }
  }

  record(
    OK,
    "client engagement",
    context.clientId
      ? context.clientId
      : "(none) -- nothing written here is filed under a client",
    context.clientId
      ? ""
      : "to file it: agent-memory-init --list-clients, then agent-memory-init --client <id>. " +
        "Internal work usually has its own client id too. Filing is what makes knowledge " +
        "spanning all of that client's repositories reachable from each of them -- and it only " +
        "applies to rows written AFTER it, so existing rows stay where they are."
  );

  let contextUsable = true;
  try {
    requireMemoryContext(context);
    record(OK, "client precondition", "requireMemoryContext passed");
  } catch (error) {
    contextUsable = false;
    const failure = classifyMemoryFailure(error);
    record(FAIL, "client precondition", `${failure.kind}: ${failure.message}`, failure.hint);
  }

  record(OK, "plugin version", `client ${pluginVersion()}`);

  if (skipNetwork) {
    record(WARN, "personal memory", "skipped (--no-network)");
  } else if (!context.apiKey) {
    record(WARN, "personal memory", "not checked (no key configured)");
  } else if (!context.baseUrl) {
    record(WARN, "personal memory", "not checked (no URL configured)");
  } else {
    try {
      const res = await memoryFetch(`${context.baseUrl}/v1/me`, {
        headers: { "X-Memory-Api-Key": context.apiKey, "X-Memory-Client-Version": pluginVersion() },
        signal: AbortSignal.timeout(8000)
      });
      if (res.ok) {
        const person = await res.json();
        const named = typeof person?.userId === "string" && person.userId.trim();
        record(named ? OK : WARN, "personal memory", named
          ? `ready for ${typeof person.displayName === "string" && person.displayName.trim() || person.userId}`
          : "unavailable (this key names no person)");
      } else {
        await res.body?.cancel().catch(() => {});
        record(WARN, "personal memory", res.status === 403
          ? "unavailable (this key names no person)"
          : `not checked (HTTP ${res.status})`);
      }
    } catch {
      record(WARN, "personal memory", "not checked (could not verify with the service)");
    }
  }

  if (skipNetwork) {
    record(WARN, "api reachability", "skipped (--no-network)");
  } else if (!context.baseUrl) {
    record(FAIL, "api reachability", "cannot probe: MEMORY_API_URL is not set");
  } else {
    const started = Date.now();
    try {
      const res = await memoryFetch(`${context.baseUrl}/health`, {
        headers: { "X-Memory-Client-Version": pluginVersion() },
        signal: AbortSignal.timeout(8000)
      });
      const ms = Date.now() - started;
      record(res.ok ? OK : FAIL, "api reachability", `GET /health -> ${res.status} in ${ms}ms`,
        res.ok ? "" : "the API is up but unhealthy; check the service logs");

      const mine = pluginVersion();
      let theirs = res.headers.get("x-memory-server-version") || "";
      let minimum = "";
      try {
        const body = await res.json();
        theirs = body.version || theirs;
        minimum = body.minClientVersion || "";
      } catch {
      }
      const behind = minimum && compareVersions(mine, minimum) < 0;
      const existing = checks.findIndex((c) => c.name === "plugin version");
      const detail = `client ${mine}${theirs ? `, server ${theirs}` : ""}${minimum ? `, minimum ${minimum}` : ""}`;
      const entry = {
        status: behind ? WARN : OK,
        name: "plugin version",
        detail,
        fix: behind ? "reinstall: npm i -g <path to your agent-memory-plugin checkout>" : ""
      };
      if (existing >= 0) checks[existing] = entry;
      else checks.push(entry);
    } catch (error) {
      const failure = classifyMemoryFailure(error);
      record(FAIL, "api reachability", `GET /health failed after ${Date.now() - started}ms (${failure.kind}: ${failure.message})`, failure.hint);
    }

    if (contextUsable && context.apiKey) {
      try {
        const url = new URL(`${context.baseUrl}/v1/stats`);
        url.searchParams.set("tenantId", context.tenantId);
        if (context.projectId) url.searchParams.set("projectId", context.projectId);
        const res = await memoryFetch(url, {
          headers: { "X-Memory-Api-Key": context.apiKey },
          signal: AbortSignal.timeout(8000)
        });
        if (res.ok) {
          const stats = await res.json().catch(() => ({}));
          record(OK, "credential accepted", `GET /v1/stats -> 200; ${stats.active_memories ?? "?"} active memories visible in this scope`);
        } else {
          const failure = classifyMemoryFailure(httpError(res.status, await res.text().catch(() => "")));
          if (failure.kind === MEMORY_FAILURE.MACHINE_NOT_APPROVED) {
            record(OK, "credential accepted", `GET /v1/stats -> ${res.status}; the key was recognised`);
            record(FAIL, "machine approval", `${failure.hint} (status: ${failure.machineStatus})`,
              failure.machineStatus === "denied"
                ? "ask an owner to review this machine; until then memory reads and writes are refused (writes are kept in your agent-memory home)"
                : "ask an owner to approve this machine; writes made meanwhile are kept in your agent-memory home and replay after approval");
          } else {
            record(FAIL, "credential accepted", `GET /v1/stats -> ${res.status}`, failure.hint);
          }
        }
      } catch (error) {
        const failure = classifyMemoryFailure(error);
        record(WARN, "credential accepted", `could not verify (${failure.kind}: ${failure.message})`, failure.hint);
      }
    }
  }

  const queueRoot = context.repoRoot || repoRoot;
  const pending = pendingWriteStatus(queueRoot);
  record(pending.count > 0 ? WARN : OK, "pending write queue",
    pending.count > 0
      ? `${pending.count} write(s) waiting in your agent-memory home (oldest ${pending.oldestQueuedAt})`
      : "empty",
    pending.count > 0 ? "they replay automatically on the next successful write once the cause is fixed" : "");
  const legacyCount = legacyQueueFileCount(queueRoot);
  if (legacyCount > 0) {
    record(WARN, "repository queue files", `${legacyCount} file(s) in .agent-memory/pending were not sent`);
  }

  const HOOK_HOSTS = [
    { label: "claude hooks", path: join(repoRoot, ".claude", "settings.json"), host: "Claude Code" },
    { label: "codex hooks", path: join(repoRoot, ".codex", "hooks.json"), host: "Codex" }
  ];

  const HOOK_FILES = ["session-start", "pre-compact", "post-compact", "stop", "user-prompt-submit", "pre-tool-use", "subagent-start"];
  const isOurCommand = (command) => {
    if (command.includes("agent-memory-hook")) return true;
    const normalised = command.split("\\").join("/");
    return HOOK_FILES.some((name) => normalised.includes(`hooks/${name}.mjs`));
  };

  const wiredEvents = (path) =>
    Object.entries(readHookSettings(path).hooks || {})
      .filter(([, groups]) =>
        (Array.isArray(groups) ? groups : []).some((group) =>
          (group?.hooks ?? []).some((hook) => isOurCommand(String(hook?.command ?? "")))
        )
      )
      .map(([event]) => event);

  for (const { label, path, host } of HOOK_HOSTS) {
    const userPath = userHookPaths()[host === "Codex" ? "codex" : "claude"];
    let userWired = [];
    try {
      userWired = wiredEvents(userPath);
    } catch (error) {
      record(WARN, `${label} (user level)`, `${userPath} unreadable: ${error.message}`);
    }
    if (userWired.length) {
      const complete = (host === "Codex" ? CODEX_HOOK_EVENT_NAMES : HOOK_EVENT_NAMES).every((event) => userWired.includes(event));
      record(complete ? OK : WARN, `${label} (user level)`, `wired in ${userPath}: ${userWired.join(", ")}`,
        complete ? "" : "run agent-memory-install to wire every event");
      if (complete) continue;
    }
    if (!existsSync(path)) {
      record(WARN, label, `no ${path.slice(repoRoot.length + 1).split("\\").join("/")} in this repo`,
        `hook-driven capture and recall are off for ${host}; the MCP tools still work. ` +
        "Run agent-memory-init to wire them, or leave them off deliberately");
      continue;
    }
    try {
      const wired = wiredEvents(path);
      record(wired.length ? OK : WARN, label,
        wired.length ? `wired: ${wired.join(", ")}` : "no agent-memory hooks in this file",
        wired.length ? "" : "rerun agent-memory-init to install hooks, or leave off deliberately");
    } catch (error) {
      record(WARN, label, `unreadable: ${error.message}`);
    }
  }

  {
    const localPath = join(repoRoot, "opencode.json");
    const local = existsSync(localPath) ? parseJsonc(readFileSync(localPath, "utf8")) : null;
    const wired = Boolean(local?.mcp?.servers?.memory);

    if (wired) {
      record(OK, "opencode project config",
        "mcp.servers.memory is configured in opencode.json");
    } else if (!existsSync(localPath)) {
      record(WARN, "opencode project config",
        "no opencode.json in this repo",
        "open the repo in OpenCode and run agent-memory-init, or ignore if OpenCode is not used here");
    } else {
      record(WARN, "opencode project config",
        "opencode.json has no mcp.servers.memory entry",
        "run agent-memory-init to add it");
    }

    const globalCandidate = findOpencodeConfig({ home: process.env.HOME || process.env.USERPROFILE || "" });
    if (globalCandidate) {
      const global = parseJsonc(readFileSync(globalCandidate.path, "utf8"));
      const globalWired = Boolean(global?.mcp?.servers?.memory);
      record(globalWired ? OK : WARN, "opencode user config",
        globalWired
          ? `memory server registered in ${globalCandidate.path}`
          : `${globalCandidate.path} has no mcp.servers.memory entry (tools are then only available in repos that configure it)`,
        globalWired ? "" : "run agent-memory-install to register it for every repo");
    }
  }

  checkUserRegistrations();
  checkCodexHookOverride();

  const isPluginSource = existsSync(join(repoRoot, "integrations", "mcp", "memory-server.mjs"));
  const shimDirs = isPluginSource
    ? []
    : [
        join(repoRoot, ".agent-memory", "hooks"),
        join(repoRoot, ".agent-memory", "mcp"),
        join(repoRoot, ".codex", "hooks")
      ];
  const configText = [
    join(repoRoot, ".claude", "settings.json"),
    join(repoRoot, ".codex", "hooks.json"),
    join(repoRoot, ".mcp.json"),
    join(repoRoot, ".cursor", "mcp.json"),
    join(repoRoot, "opencode.json")
  ]
    .filter((file) => existsSync(file))
    .map((file) => {
      try {
        return readFileSync(file, "utf8");
      } catch {
        return "";
      }
    })
    .join(" ")
    .split("\\")
    .join("/");

  const orphaned = [];
  for (const dir of shimDirs) {
    if (!existsSync(dir)) continue;
    let names = [];
    try {
      names = readdirSync(dir).filter((name) => name.endsWith(".mjs"));
    } catch {
      continue;
    }

    const dirRelative = dir.slice(repoRoot.length + 1).split("\\").join("/");
    const referenced = names.filter((name) => configText.includes(`${dirRelative}/${name}`));

    const imported = new Set();
    for (const name of referenced) {
      let source = "";
      try {
        source = readFileSync(join(dir, name), "utf8");
      } catch {
        continue;
      }
      for (const match of source.matchAll(/from\s*["']\.\/([^"']+\.mjs)["']/g)) {
        imported.add(match[1]);
      }
    }

    for (const name of names) {
      if (referenced.includes(name) || imported.has(name)) continue;
      orphaned.push(`${dirRelative}/${name}`);
    }
  }

  if (orphaned.length > 0) {
    record(WARN, "orphaned shim files",
      `${orphaned.length} file(s) no config references: ${orphaned.slice(0, 6).join(", ")}${orphaned.length > 6 ? ", ..." : ""}`,
      "left over from a pre-global install. Nothing runs them, so this never breaks memory -- " +
      "but they are stale copies of code that has changed since. Safe to delete.");
  } else {
    record(OK, "orphaned shim files", isPluginSource ? "n/a in the plugin source" : "none");
  }

  return { context, report, pending };
}

function output(result) {
  const failed = checks.filter((c) => c.status === FAIL);
  const warned = checks.filter((c) => c.status === WARN);

  if (asJson) {
    process.stdout.write(JSON.stringify({
      healthy: failed.length === 0,
      repoRoot,
      tenantId: result.context.tenantId,
      projectId: result.context.projectId,
      userId: result.context.userId,
      projectInitialized: result.context.projectInitialized,
      failures: failed.length,
      warnings: warned.length,
      checks
    }, null, 2) + "\n");
    return failed.length === 0 ? 0 : 1;
  }

  const mark = { [OK]: "  ok  ", [WARN]: " warn ", [FAIL]: " FAIL " };
  console.log("");
  console.log("agent-memory doctor");
  console.log(`repo: ${repoRoot}`);
  console.log("");
  for (const check of checks) {
    console.log(`[${mark[check.status]}] ${check.name}`);
    console.log(`    ${check.detail}`);
    if (check.fix) console.log(`    -> ${check.fix}`);
  }
  console.log("");
  if (failed.length === 0 && warned.length === 0) {
    console.log("verdict: healthy. Memory reads and writes should work.");
  } else if (failed.length === 0) {
    console.log(`verdict: working, with ${warned.length} warning(s). Warnings never disable memory.`);
  } else {
    console.log(`verdict: ${failed.length} blocking problem(s). Memory is not fully working:`);
    for (const check of failed) console.log(`  - ${check.name}: ${check.detail.split("\n")[0]}`);
  }
  console.log("");
  return failed.length === 0 ? 0 : 1;
}

if (process.argv.includes("--version") || process.argv.includes("-v")) {
  console.log(pluginVersion());
} else if (pruneRegistry) {
  process.exitCode = pruneUserRegistry();
} else {
  try {
    process.exitCode = output(await main());
  } catch (error) {
    console.error(`memory doctor failed to run: ${error?.stack || error}`);
    process.exitCode = 2;
  }
}
