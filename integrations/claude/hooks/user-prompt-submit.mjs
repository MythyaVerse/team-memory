import {
  MEMORY_NOTE,
  RANKED_RECALL,
  env,
  isNoiseMemory,
  log,
  memoryCredentialPresent,
  memoryLine,
  memoryProjectInitialized,
  memoryScope,
  passesRecallBar,
  readShownIds,
  readStdin,
  recall,
  recallFields,
  safeId,
  writeShownIds
} from "./lib.mjs";

const HEADING = "## Relevant project memory (for this prompt)";
const MIN_PROMPT_CHARS = 12;
const DEFAULT_RECALL_TIMEOUT_MS = 5000;
const MIN_RECALL_TIMEOUT_MS = 500;
const MAX_RECALL_TIMEOUT_MS = 20000;
const FETCH_LIMIT = 15;
const SHOW_LIMIT = 5;
const LINE_MAX = 300;

function recallTimeoutMs() {
  const raw = env("MEMORY_PROMPT_RECALL_TIMEOUT_MS").trim();
  const value = /^\d+$/.test(raw) ? Number(raw) : 0;
  if (value <= 0) return DEFAULT_RECALL_TIMEOUT_MS;
  return Math.min(Math.max(value, MIN_RECALL_TIMEOUT_MS), MAX_RECALL_TIMEOUT_MS);
}

async function main() {
  const RECALL_TIMEOUT_MS = recallTimeoutMs();
  const HOOK_BUDGET_MS = RECALL_TIMEOUT_MS + 1000;
  const startedAt = Date.now();
  const watchdog = setTimeout(() => {
    log(`user-prompt-submit: over ${HOOK_BUDGET_MS} ms; printing nothing`);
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

  const prompt = typeof input?.prompt === "string" ? input.prompt.trim() : "";
  if (prompt.length < MIN_PROMPT_CHARS || prompt.startsWith("/")) return;
  if (!memoryProjectInitialized() || !env("MEMORY_API_URL") || !memoryCredentialPresent()) return;

  let result;
  try {
    result = await recall({
      ...memoryScope(),
      readLevel: "project",
      memoryTypes: ["procedural", "semantic", "episodic"],
      mode: "hybrid",
      ...RANKED_RECALL,
      rerank: true,
      limit: FETCH_LIMIT,
      ...recallFields({ prompt })
    }, RECALL_TIMEOUT_MS, "prompt");
  } catch (error) {
    log(`user-prompt-submit: recall failed (${error?.message || error}); printing nothing`);
    return;
  }

  const sessionId = safeId(input.session_id);
  const shown = new Set(readShownIds(sessionId));
  const kept = (Array.isArray(result?.memories) ? result.memories : [])
    .filter((m) => m && !isNoiseMemory(m) && !shown.has(String(m.id)) && passesRecallBar(m))
    .slice(0, SHOW_LIMIT);
  if (kept.length === 0) return;
  if (spent()) {
    log(`user-prompt-submit: over ${HOOK_BUDGET_MS} ms after the answer; printing nothing`);
    return;
  }

  const output = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: [HEADING, MEMORY_NOTE, ...kept.map((m) => memoryLine(m, LINE_MAX))].join("\n")
    }
  });
  const ids = kept.filter((m) => m.id).map((m) => m.id);
  if (ids.length > 0) writeShownIds(sessionId, ids);
  log(`user-prompt-submit: showed ${kept.length} memories; session ${sessionId || "?"}`);
  if (spent()) {
    log(`user-prompt-submit: over ${HOOK_BUDGET_MS} ms before printing; printing nothing`);
    return;
  }
  clearTimeout(watchdog);
  process.stdout.write(output);
}

main().catch((error) => {
  log(`user-prompt-submit: top-level failure (${error?.message || error}); printing nothing`);
  process.exitCode = 0;
});
