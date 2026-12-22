import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  MEMORY_NOTE,
  RANKED_RECALL,
  REPO_ROOT,
  claimFileVisit,
  classifyMemoryFailure,
  env,
  isNoiseMemory,
  log,
  memoryCredentialPresent,
  memoryLine,
  memoryProjectInitialized,
  memoryScope,
  pathAnchors,
  readShownIds,
  readStdin,
  recall,
  safeId,
  writeShownIds
} from "./lib.mjs";

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const RECALL_TIMEOUT_MS = 3000;
const HOOK_BUDGET_MS = RECALL_TIMEOUT_MS + 1000;
const FETCH_LIMIT = 15;
const SHOW_LIMIT = 3;
const LINE_MAX = 300;
const GENERIC_NAME = /^(?:index|main|mod|lib|utils?|types?|config|constants|helpers?|__init__|readme|changelog|package|package-lock|tsconfig|settings|setup)\.[a-z0-9]+$/i;

function realLocation(path) {
  const rest = [];
  let current = path;
  for (;;) {
    try {
      return join(realpathSync.native(current), ...rest);
    } catch {
      try {
        if (lstatSync(current).isSymbolicLink()) return "";
      } catch {
      }
      const parent = dirname(current);
      if (parent === current) return path;
      rest.unshift(basename(current));
      current = parent;
    }
  }
}

function targetPath(input) {
  const toolInput = input?.tool_input && typeof input.tool_input === "object" ? input.tool_input : {};
  const raw = typeof toolInput.file_path === "string" ? toolInput.file_path : typeof toolInput.notebook_path === "string" ? toolInput.notebook_path : "";
  if (!raw.trim()) return "";
  const cwd = typeof input?.cwd === "string" && input.cwd.trim() ? resolve(REPO_ROOT, input.cwd.trim()) : REPO_ROOT;
  const root = realLocation(REPO_ROOT);
  const target = realLocation(resolve(cwd, raw.trim()));
  if (!root || !target) return "";
  const rel = relative(root, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return "";
  return rel.replace(/\\/g, "/");
}

async function main() {
  const startedAt = Date.now();
  const watchdog = setTimeout(() => {
    log(`pre-tool-use: over ${HOOK_BUDGET_MS} ms; printing nothing`);
    process.exit(0);
  }, HOOK_BUDGET_MS);
  watchdog.unref();
  const spent = () => Date.now() - startedAt > HOOK_BUDGET_MS;

  const raw = await readStdin();
  let input = {};
  try {
    input = raw ? JSON.parse(raw) : {};
  } catch {
    input = {};
  }
  if (!EDIT_TOOLS.has(String(input?.tool_name ?? ""))) return;
  const path = targetPath(input);
  if (!path) return;
  const anchors = pathAnchors([path]);
  if (anchors.length === 0) return;
  const full = path.toLowerCase();
  const name = basename(full);
  const nameSays = !GENERIC_NAME.test(name);
  if (!full.includes("/") && !nameSays) return;
  if (!memoryProjectInitialized() || !env("MEMORY_API_URL") || !memoryCredentialPresent()) return;

  const sessionId = safeId(input.session_id);
  if (!claimFileVisit(sessionId, full)) return;
  const shown = new Set(readShownIds(sessionId));

  let result;
  try {
    result = await recall({
      ...memoryScope(),
      readLevel: "project",
      memoryTypes: ["procedural", "semantic", "episodic"],
      mode: "hybrid",
      ...RANKED_RECALL,
      query: path,
      anchors,
      limit: FETCH_LIMIT
    }, RECALL_TIMEOUT_MS, "prompt");
  } catch (error) {
    log(`pre-tool-use: recall failed (${classifyMemoryFailure(error).kind}); printing nothing`);
    return;
  }

  const about = (m) => {
    const own = Array.isArray(m?.anchors) ? m.anchors.map((a) => String(a).toLowerCase()) : [];
    if (own.includes(full)) return 2;
    return nameSays && own.includes(name) ? 1 : 0;
  };
  const kept = (Array.isArray(result?.memories) ? result.memories : [])
    .filter((m) => m && !isNoiseMemory(m) && !shown.has(String(m.id)))
    .map((m, index) => ({ m, index, hit: about(m) }))
    .filter((entry) => entry.hit > 0)
    .sort((a, b) => b.hit - a.hit || a.index - b.index)
    .slice(0, SHOW_LIMIT)
    .map((entry) => entry.m);

  const ids = kept.filter((m) => m.id).map((m) => m.id);
  if (ids.length > 0) writeShownIds(sessionId, ids);
  log(`pre-tool-use: ${path}: showed ${kept.length} memories; session ${sessionId || "?"}`);
  if (kept.length === 0 || spent()) return;
  clearTimeout(watchdog);
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      additionalContext: [`## Project memory about ${path}`, MEMORY_NOTE, ...kept.map((m) => memoryLine(m, LINE_MAX))].join("\n")
    }
  }));
}

main().catch((error) => {
  log(`pre-tool-use: top-level failure (${error?.message || error}); printing nothing`);
  process.exitCode = 0;
});
