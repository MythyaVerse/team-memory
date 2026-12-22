import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { memoryConfigError } from "./memory-errors.mjs";

process.env.NoDefaultCurrentDirectoryInExePath = "1";

const MAX_REPO_FILE_BYTES = 2 * 1024 * 1024;

const USER_ONLY_SETTINGS = new Set(["MEMORY_API_URL"]);

function readRepoFile(path) {
  try {
    const stat = statSync(path);
    return stat.isFile() && stat.size <= MAX_REPO_FILE_BYTES ? readFileSync(path, "utf8") : undefined;
  } catch {
    return undefined;
  }
}

export function parseEnvFile(path) {
  const out = {};
  const text = path ? readRepoFile(path) : undefined;
  if (text === undefined) return out;
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[match[1]] = value;
  }
  return out;
}

function readJson(path) {
  try {
    const text = readRepoFile(path);
    if (text === undefined) return {};
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function samePath(a, b) {
  if (!a || !b) return false;
  return resolve(String(a)).toLowerCase() === resolve(String(b)).toLowerCase();
}

function realFolder(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(String(path));
  }
}

function isHomeFolder(dir) {
  const home = homedir();
  return Boolean(dir && home) && samePath(realFolder(dir), realFolder(home));
}

export function commandOnPath(command, { env = process.env, platform = process.platform } = {}) {
  const pathValue = env.PATH || env.Path || env.path || "";
  if (!pathValue) return false;
  const extensions =
    platform === "win32"
      ? String(env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .map((ext) => ext.trim().toLowerCase())
          .filter(Boolean)
      : [""];
  for (const dir of String(pathValue).split(platform === "win32" ? ";" : ":")) {
    const entry = dir.trim().replace(/^"|"$/g, "");
    if (!entry) continue;
    for (const ext of extensions) {
      try {
        if (existsSync(join(entry, command + ext))) return true;
      } catch {
      }
    }
  }
  return false;
}

export function pathIsInside(path, parent) {
  if (!path || !parent) return false;
  const child = resolve(String(path)).toLowerCase();
  const root = resolve(String(parent)).toLowerCase();
  return child === root || child.startsWith(root.endsWith(sep) ? root : root + sep);
}

export function userMemoryEnvPaths() {
  const paths = [];
  const add = (path) => {
    if (path) paths.push(resolve(path));
  };
  const home = homedir();
  if (home) add(join(home, ".codex", "memory.env"));
  if (process.env.CODEX_HOME) add(join(process.env.CODEX_HOME, "memory.env"));
  if (process.env.CODEX_MEMORY_ENV) add(process.env.CODEX_MEMORY_ENV);
  if (home) add(join(home, ".claude", "memory.env"));
  if (process.env.CLAUDE_HOME) add(join(process.env.CLAUDE_HOME, "memory.env"));
  if (process.env.CLAUDE_MEMORY_ENV) add(process.env.CLAUDE_MEMORY_ENV);
  if (home) add(join(home, ".agent-memory", "memory.env"));
  if (process.env.AGENT_MEMORY_HOME) add(join(process.env.AGENT_MEMORY_HOME, "memory.env"));
  if (process.env.AGENT_MEMORY_ENV) add(process.env.AGENT_MEMORY_ENV);
  return [...new Set(paths)];
}

function hasProjectMarker(dir) {
  return (
    existsSync(join(dir, ".git")) ||
    existsSync(join(dir, ".agent-memory", "project.json")) ||
    existsSync(join(dir, ".codex", "memory-project.json")) ||
    existsSync(join(dir, ".codex", "memory.json"))
  );
}

function findRepoRoot(start = process.cwd()) {
  let dir = resolve(start);
  while (true) {
    if (isHomeFolder(dir)) return resolve(start);
    if (hasProjectMarker(dir)) return dir;
    const parent = dirname(dir);
    if (parent === dir) return resolve(start);
    dir = parent;
  }
}

export function isProjectRoot(dir) {
  if (!dir) return false;
  try {
    return existsSync(dir) && hasProjectMarker(dir);
  } catch {
    return false;
  }
}

export function resolveRepoRoot({ start = process.cwd(), env = process.env } = {}) {
  const override = String(env.AGENT_MEMORY_REPO_ROOT || "").trim();
  if (override) {
    const expanded = override.startsWith("~") ? join(homedir(), override.slice(1)) : override;
    const absolute = resolve(expanded);
    if (isProjectRoot(absolute)) return { root: absolute, source: "AGENT_MEMORY_REPO_ROOT" };
    return { root: findRepoRoot(start), source: "cwd-fallback-after-invalid-override", invalidOverride: absolute };
  }
  return { root: findRepoRoot(start), source: "cwd" };
}

function gitRemoteSlug(repoRoot) {
  return gitRemoteSlugFromUrl(gitRemoteUrl(repoRoot));
}

function gitRemoteSlugFromUrl(remote) {
  if (!remote) return undefined;
  const normalized = normalizeGitRemoteUrl(remote);
  const match = normalized.match(/([^/:]+)\/([^/]+)$/);
  if (!match) return undefined;
  const owner = sanitizeIdSegment(match[1]);
  const repo = sanitizeIdSegment(match[2]);
  if (!owner || !repo) return undefined;
  return `${owner}/${repo}`;
}

function sanitizeIdSegment(value) {
  return String(value || "")
    .trim()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

const GIT_REDIRECTS = new RegExp("^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE"
  + "|CONFIG|CONFIG_GLOBAL|CONFIG_SYSTEM|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\\d+|CONFIG_VALUE_\\d+"
  + "|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM)$", "i");

function gitEnv() {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!GIT_REDIRECTS.test(name)) env[name] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  if (homedir()) env.GIT_CEILING_DIRECTORIES = realFolder(homedir());
  return env;
}

export function gitRemoteUrl(repoRoot) {
  try {
    return execFileSync("git", ["-C", repoRoot, "config", "--local", "--get", "remote.origin.url"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
      windowsHide: true,
      env: gitEnv()
    }).trim();
  } catch {
    return undefined;
  }
}

function normalizeGitRemoteUrl(remote) {
  const value = String(remote || "").trim().replace(/\\/g, "/");
  const ssh = value.match(/^git@([^:]+):(.+)$/i);
  let normalized = ssh ? `ssh://${ssh[1]}/${ssh[2]}` : value;
  const scheme = normalized.match(/^([a-z][a-z0-9+.-]*:\/\/)(.*)$/i);
  if (scheme) {
    const rest = scheme[2];
    const slash = rest.indexOf("/");
    const authority = slash < 0 ? rest : rest.slice(0, slash);
    const path = slash < 0 ? "" : rest.slice(slash);
    const host = authority.slice(authority.lastIndexOf("@") + 1).replace(/:\d{1,5}$/, "");
    normalized = `${scheme[1]}${host}${path}`;
  } else {
    const at = normalized.lastIndexOf("@");
    if (at >= 0) normalized = normalized.slice(at + 1);
  }
  return normalized.replace(/\.git$/i, "").toLowerCase();
}

function sha256(value) {
  return `sha256:${createHash("sha256").update(value, "utf8").digest("hex")}`;
}

export function currentRepoBinding(repoRoot) {
  const remote = gitRemoteUrl(repoRoot);
  if (remote) {
    return { type: "git-remote", remoteHash: sha256(gitRemoteSlugFromUrl(remote) || normalizeGitRemoteUrl(remote)) };
  }
  return { type: "directory", rootName: basename(repoRoot).toLowerCase() };
}

function bindingSummary(binding) {
  if (!binding || typeof binding !== "object") return "(missing)";
  if (binding.type === "git-remote") return `git-remote:${binding.remoteHash || "(missing remoteHash)"}`;
  if (binding.type === "directory") return `directory:${binding.rootName || "(missing rootName)"}`;
  return `${binding.type || "(unknown)"}:${JSON.stringify(binding)}`;
}

export const TAG_PATTERN = /^(kind|client|product|team|topic):[a-z0-9][a-z0-9._-]{0,63}$/;
export const MAX_TAGS = 20;

export function normalizeTags(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const tag = entry.trim();
    if (TAG_PATTERN.test(tag) && !out.includes(tag)) out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

export function withFolderTags(body, folderTags) {
  if (!body || typeof body !== "object" || !Array.isArray(folderTags) || folderTags.length === 0) return body;
  const own = Array.isArray(body.tags) ? body.tags.filter((t) => typeof t === "string" && t.trim()).map((t) => t.trim()) : [];
  return { ...body, tags: [...new Set([...own, ...folderTags])].slice(0, MAX_TAGS) };
}

function normalizeIdentity(config = {}) {
  return {
    tenantId: config.tenantId || config.tenant_id || "",
    projectId: config.projectId || config.project_id || "",
    clientId: config.clientId || config.client_id || "",
    tags: normalizeTags(config.tags),
    repoBinding: config.repoBinding || config.repo_binding || null,
    companyMemoryAccess: config.companyMemoryAccess || config.company_memory_access || null
  };
}

function relativeSetupPath(repoRoot, path) {
  return String(path || "").replace(resolve(repoRoot), "").replace(/^[\\/]/, "") || path;
}

function disagrees(a, b) {
  return Boolean(a) && Boolean(b) && a !== b;
}

function repoRemoteHashes(repoRoot) {
  const remote = gitRemoteUrl(repoRoot);
  if (!remote) return new Set();
  const normalized = normalizeGitRemoteUrl(remote);
  const hashes = new Set([sha256(normalized)]);
  const slug = gitRemoteSlugFromUrl(remote);
  if (!slug) return hashes;
  hashes.add(sha256(slug));
  const host = normalized.match(/^[a-z][a-z0-9+.-]*:\/\/([^/:]+)/)?.[1]
    || normalized.match(/^(?:[^/@]+@)?([^/:]+):[^/]/)?.[1];
  const hosts = new Set([host, host?.replace(/(\.[^-]+)-.*$/, "$1"), "github.com", "gitlab.com", "bitbucket.org"]);
  for (const name of hosts) {
    if (!name) continue;
    for (const scheme of ["https", "ssh"]) hashes.add(sha256(`${scheme}://${name}/${slug}`));
  }
  return hashes;
}

function sameBinding(a, b, repoRoot) {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (a.type !== b.type) return false;
  if (a.type === "git-remote") {
    if (a.remoteHash === b.remoteHash) return true;
    const hashes = repoRemoteHashes(repoRoot);
    return hashes.has(a.remoteHash) && hashes.has(b.remoteHash);
  }
  if (a.type === "directory") return String(a.rootName || "").toLowerCase() === String(b.rootName || "").toLowerCase();
  return JSON.stringify(a) === JSON.stringify(b);
}

export function validateRepoBinding(project, repoRoot, currentOverride) {
  const binding = project.repoBinding || project.repo_binding;
  if (!binding || typeof binding !== "object") {
    return { ok: false, reason: "project identity is missing repoBinding; refresh it with agent-memory-doctor --fix" };
  }

  const current = currentOverride || currentRepoBinding(repoRoot);
  if (binding.type === "git-remote") {
    if (current.type !== "git-remote") {
      return { ok: false, reason: "project identity is bound to a git remote, but this repo has no origin remote; refresh project binding if this directory is the intended project" };
    }
    if (!sameBinding(binding, current, repoRoot)) {
      return { ok: false, reason: "project identity repo binding does not match this repo's git remote; refresh it with agent-memory-doctor --fix" };
    }
    return { ok: true, reason: "" };
  }

  if (binding.type === "directory") {
    if (current.type === "git-remote") {
      return {
        ok: false,
        reason:
          "project identity uses a directory binding, but this workspace now has a git remote; refresh it with agent-memory-doctor --fix so the binding records the git remote"
      };
    }
    if (binding.rootName !== current.rootName) {
      return { ok: false, reason: "project identity directory binding does not match this workspace; refresh it with agent-memory-doctor --fix" };
    }
    return { ok: true, reason: "" };
  }

  return { ok: false, reason: `unsupported project identity binding type: ${binding.type}; refresh it with agent-memory-doctor --fix` };
}

function identityPaths(repoRoot) {
  return [
    join(repoRoot, ".agent-memory", "project.json"),
    join(repoRoot, ".codex", "memory-project.json"),
    join(repoRoot, ".codex", "memory.json")
  ];
}

function readProjectIdentities(repoRoot) {
  if (isHomeFolder(repoRoot)) return [];
  return identityPaths(repoRoot)
    .filter((path) => existsSync(path))
    .map((path) => ({ path, config: readJson(path), identity: normalizeIdentity(readJson(path)) }))
    .filter((entry) => entry.identity.projectId || entry.identity.clientId || entry.identity.tags.length > 0);
}

function readProjectIdentity(repoRoot) {
  const identities = readProjectIdentities(repoRoot);
  return identities[0] ? { config: identities[0].config, path: identities[0].path } : { config: {}, path: "" };
}

function readInstructionBlockStatus(repoRoot, fileName) {
  const path = join(repoRoot, fileName);
  const text = readRepoFile(path);
  if (text === undefined) return { path, present: false, hasMemoryBlock: false, explicitRefs: [] };
  const hasMemoryBlock = /agent-memory|memory-project-setup|Use project-scoped memory|memory_\*/i.test(text);
  const explicitRefs = [];
  for (const match of text.matchAll(/\b(tenantId|tenant_id|projectId|project_id)\b\s*[:=]\s*["'`]?([A-Za-z0-9_.:/-]+)/g)) {
    explicitRefs.push({
      key: match[1].toLowerCase().includes("tenant") ? "tenantId" : "projectId",
      value: match[2]
    });
  }
  return { path, present: true, hasMemoryBlock, explicitRefs };
}

function inspectMcpConfig(repoRoot) {
  const path = join(repoRoot, ".mcp.json");
  if (!existsSync(path)) {
    return { path, present: false, hasMemoryServer: false, memoryCommand: "", memoryArgs: [] };
  }
  const config = readJson(path);
  const servers = config.mcpServers && typeof config.mcpServers === "object" ? config.mcpServers : {};
  const memory = servers.memory && typeof servers.memory === "object" ? servers.memory : null;
  const args = Array.isArray(memory?.args) ? memory.args.map(String) : [];
  return {
    path,
    present: true,
    hasMemoryServer: Boolean(memory),
    memoryCommand: typeof memory?.command === "string" ? memory.command : "",
    memoryArgs: args
  };
}

export function defaultRegistryPath() {
  const home = homedir();
  const root = process.env.AGENT_MEMORY_HOME || (home ? join(home, ".agent-memory") : "");
  return root ? join(root, "projects.json") : "";
}

function registryEntryForRoot(repoRoot, registryPath) {
  if (!registryPath || !existsSync(registryPath)) return { registryPath, registryPresent: false, entry: null };
  const registry = readJson(registryPath);
  const projects = Array.isArray(registry.projects) ? registry.projects : [];
  const normalizedRoot = resolve(repoRoot);
  const entry = projects.find((candidate) => {
    const projectRoot = typeof candidate?.projectRoot === "string" ? candidate.projectRoot : "";
    return projectRoot && samePath(projectRoot, normalizedRoot);
  });
  return { registryPath, registryPresent: true, entry: entry || null };
}

export function deriveProjectIdentity(repoRoot) {
  const root = findRepoRoot(repoRoot);
  if (isHomeFolder(root)) return null;
  const projectId = gitRemoteSlug(root);
  if (!projectId) return null;
  return {
    derived: true,
    tenantId: "",
    projectId,
    clientId: "",
    repoBinding: currentRepoBinding(root),
    companyMemoryAccess: null
  };
}

export function inspectMemorySetup(repoRoot, options = {}) {
  const root = findRepoRoot(repoRoot);
  const current = currentRepoBinding(root);
  const identities = readProjectIdentities(root);
  const primary = identities.find((entry) => /[\\\/]\.agent-memory[\\\/]project\.json$/i.test(entry.path)) || identities[0] || null;
  const issues = [];
  const warnings = [];
  const derived = primary ? null : deriveProjectIdentity(root);

  if (!primary) {
    if (derived) {
    } else {
      issues.push({
        kind: "identity",
        severity: "error",
        surface: ".agent-memory/project.json",
        message: "project identity is missing and cannot be derived: this workspace has no git remote and no usable directory name"
      });
    }
  }

  if (primary) {
    const validation = validateRepoBinding(primary.config, root, current);
    if (!validation.ok) {
      issues.push({ kind: "identity", severity: "error", surface: relativeSetupPath(root, primary.path), message: validation.reason });
    }

    for (const entry of identities) {
      if (entry === primary) continue;
      if (disagrees(entry.identity.tenantId, primary.identity.tenantId)
          || disagrees(entry.identity.projectId, primary.identity.projectId)) {
        issues.push({
          kind: "identity",
          severity: "error",
          surface: relativeSetupPath(root, entry.path),
          message: `identity mismatch: expected ${primary.identity.tenantId}/${primary.identity.projectId}, found ${entry.identity.tenantId}/${entry.identity.projectId}`
        });
      }
      if (!sameBinding(entry.identity.repoBinding, primary.identity.repoBinding, root)) {
        issues.push({
          kind: "identity",
          severity: "error",
          surface: relativeSetupPath(root, entry.path),
          message: `repoBinding mismatch: expected ${bindingSummary(primary.identity.repoBinding)}, found ${bindingSummary(entry.identity.repoBinding)}`
        });
      }
    }
  }

  const mcp = inspectMcpConfig(root);
  const ACCEPTED_MCP_ENTRYPOINTS = ["integrations/mcp/memory-server.mjs"];
  const mcpWiredGlobally = mcp.memoryCommand === "agent-memory-mcp";
  if (mcpWiredGlobally) {
  } else if (!mcp.present) {
    warnings.push({ kind: "install", severity: "warning", surface: ".mcp.json", message: "Claude MCP config is missing" });
  } else if (!mcp.hasMemoryServer) {
    warnings.push({ kind: "install", severity: "warning", surface: ".mcp.json", message: "memory MCP server is not configured" });
  } else {
    const normalised = (arg) => String(arg).replace(/\\/g, "/");
    const RETIRED_SHIM = ".agent-memory/mcp/memory-server.mjs";
    const named = (suffix) => mcp.memoryArgs.filter((arg) => normalised(arg).endsWith(suffix));

    if (named(RETIRED_SHIM).length > 0) {
      warnings.push({
        kind: "install",
        severity: "warning",
        surface: ".mcp.json",
        message:
          `memory MCP server points at ${RETIRED_SHIM}, which was a per-repo copy of the server and ` +
          `no longer ships. Run agent-memory-init to point it at the agent-memory-mcp command.`
      });
    } else {
      const isPluginSource = existsSync(join(root, "integrations", "mcp", "memory-server.mjs"));
      const relative = mcp.memoryArgs.find((arg) =>
        ACCEPTED_MCP_ENTRYPOINTS.some((accepted) => normalised(arg).endsWith(accepted))
      );
      const entrypoint = relative ? join(root, normalised(relative)) : "";
      if (relative && (isPluginSource || existsSync(entrypoint))) {
      } else if (relative) {
        warnings.push({
          kind: "install",
          severity: "warning",
          surface: ".mcp.json",
          message:
            `memory MCP server points at ${relative}, which this install does not contain ` +
            `(expected the agent-memory-mcp command, or ${ACCEPTED_MCP_ENTRYPOINTS.join(" or ")}). ` +
            `Run agent-memory-init to repoint it.`
        });
      } else {
        warnings.push({
          kind: "install",
          severity: "warning",
          surface: ".mcp.json",
          message: `memory MCP server points at unexpected args: ${mcp.memoryArgs.join(" ") || "(none)"} (expected the agent-memory-mcp command, or one of ${ACCEPTED_MCP_ENTRYPOINTS.join(" or ")})`
        });
      }
    }
  }

  for (const fileName of ["AGENTS.md", "CLAUDE.md"]) {
    const status = readInstructionBlockStatus(root, fileName);
    if (!status.present) {
      warnings.push({ kind: "install", severity: "warning", surface: fileName, message: `${fileName} is missing` });
    } else if (!status.hasMemoryBlock) {
      warnings.push({ kind: "install", severity: "warning", surface: fileName, message: `${fileName} has no memory instruction block` });
    }
    if (primary) {
      for (const ref of status.explicitRefs) {
        const expected = ref.key === "tenantId" ? primary.identity.tenantId : primary.identity.projectId;
        if (expected && ref.value !== expected) {
          warnings.push({
            kind: "install",
            severity: "warning",
            surface: fileName,
            message: `instruction block ${ref.key} mismatch: expected ${expected}, found ${ref.value} (documentation only; identity comes from ${relativeSetupPath(root, primary.path)})`
          });
        }
      }
    }
  }

  const registry = registryEntryForRoot(root, options.registryPath || defaultRegistryPath());
  const ephemeral = pathIsInside(root, tmpdir()) && !pathIsInside(registry.registryPath, tmpdir());
  if (!registry.registryPresent) {
    if (!ephemeral) {
      warnings.push({ kind: "install", severity: "warning", surface: "user registry", message: "user memory project registry is missing" });
    }
  } else if (!registry.entry) {
    if (!ephemeral) {
      warnings.push({ kind: "install", severity: "warning", surface: "user registry", message: "current project is not registered in user memory registry" });
    }
  } else if (primary) {
    const same = (a, b) => (a || "") === (b || "");
    const tenantsDiffer =
      registry.entry.tenantId && primary.identity.tenantId && !same(registry.entry.tenantId, primary.identity.tenantId);
    const effective = {
      tenantId: primary.identity.tenantId,
      projectId: primary.identity.projectId || deriveProjectIdentity(root)?.projectId || ""
    };
    if (tenantsDiffer || !same(registry.entry.projectId, effective.projectId)) {
      const show = (identity) => [identity.tenantId || "(credential)", identity.projectId || "(none)"].join("/");
      warnings.push({
        kind: "install",
        severity: "warning",
        surface: "user registry",
        message: `registry identity mismatch: expected ${show(effective)}, found ${show(registry.entry)} (registry is derived; rerun setup to refresh)`
      });
    }
    if (!sameBinding(registry.entry.repoBinding, primary.identity.repoBinding, root)) {
      warnings.push({
        kind: "install",
        severity: "warning",
        surface: "user registry",
        message: `registry repoBinding mismatch: expected ${bindingSummary(primary.identity.repoBinding)}, found ${bindingSummary(registry.entry.repoBinding)} (registry is derived; rerun setup to refresh)`
      });
    }
  }

  const identityIssues = issues.filter((issue) => issue.severity === "error");
  return {
    ok: identityIssues.length === 0,
    identityOk: identityIssues.length === 0,
    installClean: warnings.length === 0,
    repoRoot: root,
    currentBinding: current,
    primaryIdentityPath: primary?.path || "",
    primaryIdentity: primary?.identity || derived || null,
    derivedIdentity: derived,
    issues,
    identityIssues,
    warnings,
    identitySummary: identityIssues.map((issue) => `${issue.surface}: ${issue.message}`),
    installSummary: warnings.map((issue) => `${issue.surface}: ${issue.message}`),
    summary: [...issues, ...warnings].map((issue) => `${issue.surface}: ${issue.message}`)
  };
}

function driftReason(report) {
  if (!report || report.identityOk) return "";
  return [
    "memory project identity is invalid; refresh it with agent-memory-doctor --fix",
    ...report.identitySummary
  ].join("; ");
}

function parseProjectApiKeys(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed
        .map((entry) => ({
          tenantId: entry.tenantId || entry.tenant_id || "",
          projectId: entry.projectId || entry.project_id || "",
          apiKey: entry.apiKey || entry.api_key || entry.key || ""
        }))
        .filter((entry) => entry.projectId && entry.apiKey);
    }
    if (parsed && typeof parsed === "object") {
      return Object.entries(parsed)
        .map(([scope, apiKey]) => {
          const [tenantId, projectId] = scope.includes("/") ? scope.split("/", 2) : ["", scope];
          return { tenantId, projectId, apiKey: typeof apiKey === "string" ? apiKey : "" };
        })
        .filter((entry) => entry.projectId && entry.apiKey);
    }
  } catch {
    return [];
  }
  return [];
}

function projectApiKeyFromEnv(env, tenantId, projectId) {
  const keys = parseProjectApiKeys(env("MEMORY_PROJECT_API_KEYS_JSON", "") || env("MEMORY_PROJECT_API_KEYS", ""));
  const scoped = keys.find((entry) => entry.projectId === projectId && (!entry.tenantId || entry.tenantId === tenantId));
  return scoped?.apiKey || "";
}

function boolish(value) {
  if (value === true) return true;
  if (value === false || value === null || value === undefined) return false;
  const normalized = String(value).trim().toLowerCase();
  return ["1", "true", "yes", "on", "read", "full"].includes(normalized);
}

function resolveCompanyMemoryAccess(project, env) {
  const raw = project.companyMemoryAccess || project.company_memory_access || {};
  const config = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const enabled = boolish(raw) || boolish(config.enabled) || boolish(config.read) || boolish(config.readAll) || boolish(config.full);
  const actorRole = String(
    config.actorRole ||
    config.actor_role ||
    project.companyActorRole ||
    project.company_actor_role ||
    env("MEMORY_COMPANY_ACTOR_ROLE", "")
  ).trim();
  return { enabled, actorRole };
}

export function requiresCompanyAccess(body = {}) {
  return body.readLevel === "company" || body.params?.scope === "company";
}

export function authorizeMemoryRequest(context, body = {}, { implicitCompanyRead = false } = {}) {
  const requestBody = { ...(body || {}) };
  if (!requiresCompanyAccess(requestBody)) {
    return {
      body: requestBody,
      apiKey: context.projectApiKey || context.adminApiKey || context.apiKey || ""
    };
  }

  if (implicitCompanyRead && requestBody.readLevel === "company") {
    if (!requestBody.actorRole && context.companyMemoryAccess?.actorRole) {
      requestBody.actorRole = context.companyMemoryAccess.actorRole;
    }
    return {
      body: requestBody,
      apiKey: context.adminApiKey || context.projectApiKey || context.apiKey || ""
    };
  }

  if (!context.companyMemoryAccess?.enabled) {
    throw new Error(
      `company memory access is not enabled for project ${context.projectId || "(unknown)"}. Add companyMemoryAccess.enabled=true to the project identity only for trusted repos.`
    );
  }

  if (!requestBody.actorRole && context.companyMemoryAccess.actorRole) requestBody.actorRole = context.companyMemoryAccess.actorRole;
  return {
    body: requestBody,
    apiKey: context.adminApiKey || context.projectApiKey || context.apiKey || ""
  };
}

let cachedPluginVersion;

export function pluginVersion() {
  if (cachedPluginVersion !== undefined) return cachedPluginVersion;
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  try {
    cachedPluginVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version || "unknown";
  } catch {
    cachedPluginVersion = "unknown";
  }
  return cachedPluginVersion;
}

export function memoryHeadersForRequest(context, body = {}, options = {}) {
  const authorized = authorizeMemoryRequest(context, body, options);
  const headers = { "Content-Type": "application/json" };
  headers["X-Memory-Client-Version"] = pluginVersion();
  if (authorized.apiKey) headers["X-Memory-Api-Key"] = authorized.apiKey;
  if (typeof options.source === "string" && /^[a-z_]{1,32}$/.test(options.source)) headers["X-Memory-Source"] = options.source;
  return { headers, body: authorized.body };
}

export function resolveMemoryContext(options = {}) {
  const rootRequest = options.repoRoot
    ? {
        root: findRepoRoot(options.repoRoot),
        source: options.repoRootSource || (resolve(options.repoRoot) === resolve(process.cwd()) ? "cwd" : `caller:${options.repoRoot}`)
      }
    : resolveRepoRoot({ start: process.cwd() });
  const repoRoot = rootRequest.root;
  const rootSource = rootRequest.source;
  const invalidOverride = rootRequest.invalidOverride;
  const repoEnv = parseEnvFile(join(repoRoot, ".env"));
  const userEnv = Object.assign({}, ...userMemoryEnvPaths().map(parseEnvFile));
  const identity = readProjectIdentity(repoRoot);
  const project = identity.config;
  const requireProjectIdentity = options.requireProjectIdentity === true;
  const setupReport = inspectMemorySetup(repoRoot, { registryPath: options.registryPath });

  const KEY_SETTINGS = ["MEMORY_API_KEY", "MEMORY_PROJECT_API_KEYS_JSON", "MEMORY_PROJECT_API_KEYS"];
  const userHasOwnKey = KEY_SETTINGS.some((name) => {
    const value = process.env[name] ?? userEnv[name];
    return value !== undefined && value !== "";
  });

  const fromEnv = (name, fallback) => {
    const repoMaySupply = !(userHasOwnKey && KEY_SETTINGS.includes(name));
    const value = process.env[name] ?? userEnv[name] ?? (USER_ONLY_SETTINGS.has(name) || !repoMaySupply ? undefined : repoEnv[name]);
    return value === undefined || value === "" ? fallback : value;
  };

  const derived = project.projectId || project.project_id ? null : deriveProjectIdentity(repoRoot);
  const projectId = requireProjectIdentity
    ? project.projectId || project.project_id || derived?.projectId || ""
    : process.env.MEMORY_PROJECT_ID || project.projectId || project.project_id || repoEnv.MEMORY_PROJECT_ID || gitRemoteSlug(repoRoot) || basename(repoRoot);

  const tenantId = process.env.MEMORY_TENANT_ID || project.tenantId || project.tenant_id || fromEnv("MEMORY_TENANT_ID", "");
  const userId = fromEnv("MEMORY_DEFAULT_USER_ID", "");
  const clientId = process.env.MEMORY_CLIENT_ID || project.clientId || project.client_id || fromEnv("MEMORY_CLIENT_ID", "");
  const tags = normalizeTags(project.tags);
  const baseUrl = (fromEnv("MEMORY_API_URL", "") || "").replace(/\/$/, "");
  const projectApiKey = projectApiKeyFromEnv(fromEnv, tenantId, projectId);
  const adminApiKey = fromEnv("MEMORY_API_KEY", "");
  const apiKey = projectApiKey || adminApiKey;
  const companyMemoryAccess = resolveCompanyMemoryAccess(project, fromEnv);
  const bindingValidation = identity.path && projectId
    ? validateRepoBinding(project, repoRoot)
    : derived && projectId
      ? { ok: true, reason: "" }
      : { ok: false, reason: "agent memory is not initialized for this repo and no project identity could be derived from it" };
  const setupDriftReason = setupReport.ok ? "" : driftReason(setupReport);

  return {
    repoRoot,
    repoRootSource: rootSource,
    ...(invalidOverride ? { repoRootInvalidOverride: invalidOverride } : {}),
    tenantId,
    userId,
    clientId,
    tags,
    projectId,
    projectIdentityDerived: Boolean(derived),
    projectIdentityPath: identity.path,
    projectInitialized: Boolean(projectId && bindingValidation.ok && setupReport.identityOk),
    projectDisabledReason: setupDriftReason || bindingValidation.reason,
    projectDriftReport: setupReport,
    setupWarnings: setupReport.installSummary || [],
    requireProjectIdentity,
    baseUrl,
    apiKey,
    projectApiKey,
    adminApiKey,
    companyMemoryAccess,
    env: fromEnv
  };
}

export function requireMemoryContext(context) {
  if (!context.baseUrl) throw memoryConfigError("MEMORY_API_URL is not configured in user-wide memory env or process env");
  if (context.requireProjectIdentity && !context.projectInitialized) {
    throw memoryConfigError(`${context.projectDisabledReason}. Run agent-memory-init in this repo, then agent-memory-doctor.`);
  }
  if (!context.projectId) throw memoryConfigError("memory projectId is not configured; run project setup to create .agent-memory/project.json");
  return context;
}
