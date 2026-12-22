import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";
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
  passesRecallBar,
  readStdin,
  recall,
  redactSecrets,
  safeId,
  textAnchors
} from "./lib.mjs";

const RECALL_TIMEOUT_MS = 3000;
const HOOK_BUDGET_MS = RECALL_TIMEOUT_MS + 1000;
const FETCH_LIMIT = 15;
const SHOW_LIMIT = 5;
const LINE_MAX = 300;
const TAIL_BYTES = 4 * 1024 * 1024;
const TASK_MAX_CHARS = 1000;
const AGENT_TOOLS = new Set(["Agent", "Task"]);

function claudeProjectsDirs() {
  const dirs = [join(homedir(), ".claude", "projects")];
  for (const name of ["CLAUDE_CONFIG_DIR", "CLAUDE_HOME"]) if (env(name).trim()) dirs.push(join(env(name).trim(), "projects"));
  return dirs.flatMap((dir) => {
    try {
      return [realpathSync.native(dir)];
    } catch {
      return [];
    }
  });
}

export function ownTranscript(path, sessionId, projectsDirs = claudeProjectsDirs()) {
  if (!path || !sessionId || basename(path) !== `${sessionId}.jsonl`) return "";
  let real;
  try {
    real = realpathSync.native(path);
  } catch {
    return "";
  }
  if (basename(real) !== `${sessionId}.jsonl`) return "";
  const inside = projectsDirs.some((dir) => {
    const rel = relative(dir, real);
    return rel && !rel.startsWith("..") && !isAbsolute(rel);
  });
  return inside ? real : "";
}

function transcriptTail(path) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return [];
    const start = Math.max(0, stat.size - TAIL_BYTES);
    const buffer = Buffer.alloc(stat.size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.toString("utf8");
    return (start > 0 ? text.slice(text.indexOf("\n") + 1) : text).split("\n");
  } finally {
    closeSync(fd);
  }
}

const SECRET_WORDS = /pass(?:word|wd|phrase|code)|secret|\btokens?\b|api[\s_-]?key|access[\s_-]?key|credential|private[\s_-]?key|bearer|\botp\b|\bpin\b/i;

export function queryableTask(task) {
  if (SECRET_WORDS.test(task)) return "";
  return redactSecrets(task).slice(0, TASK_MAX_CHARS);
}

const agentCallsOf = (entry) =>
  (Array.isArray(entry?.message?.content) ? entry.message.content : []).filter(
    (c) => c?.type === "tool_use" && AGENT_TOOLS.has(c.name) && typeof c.id === "string"
  );

export function taskFor(lines, agentType, claim) {
  const entries = [];
  for (const line of lines) {
    if (!line.includes('"tool_use"')) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
    }
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    if (agentCallsOf(entries[i]).length === 0) continue;
    const messageId = entries[i]?.message?.id;
    const calls = messageId
      ? entries.filter((e) => e?.message?.id === messageId).flatMap(agentCallsOf)
      : agentCallsOf(entries[i]);
    const typeOf = (call) => (typeof call.input?.subagent_type === "string" && call.input.subagent_type ? call.input.subagent_type : "general-purpose");
    const mine = calls.filter((call) => !agentType || typeOf(call) === agentType);
    if (mine.length !== 1 || !claim(mine[0].id)) return "";
    const input = mine[0].input && typeof mine[0].input === "object" ? mine[0].input : {};
    return [input.description, input.prompt].filter((v) => typeof v === "string" && v.trim()).join("\n");
  }
  return "";
}

async function main() {
  const startedAt = Date.now();
  const watchdog = setTimeout(() => {
    log(`subagent-start: over ${HOOK_BUDGET_MS} ms; printing nothing`);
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
  if (!memoryProjectInitialized() || !env("MEMORY_API_URL") || !memoryCredentialPresent()) return;
  const sessionId = safeId(input.session_id);
  const transcript = ownTranscript(typeof input.transcript_path === "string" ? input.transcript_path : "", sessionId);
  if (!transcript) {
    log("subagent-start: no transcript of this session; printing nothing");
    return;
  }
  const agentType = typeof input.agent_type === "string" ? input.agent_type.trim() : "";

  let task = "";
  try {
    task = taskFor(transcriptTail(transcript), agentType, (id) => claimFileVisit(sessionId, `subagent:${id}`));
  } catch (error) {
    log(`subagent-start: transcript unreadable (${error?.code || "error"}); printing nothing`);
    return;
  }
  const prompt = queryableTask(task);
  if (prompt.trim().length < 12) return;

  const anchors = textAnchors(prompt);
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
      query: [prompt, basename(REPO_ROOT)].join("\n"),
      ...(anchors.length ? { anchors } : {})
    }, RECALL_TIMEOUT_MS, "prompt");
  } catch (error) {
    log(`subagent-start: recall failed (${classifyMemoryFailure(error).kind}); printing nothing`);
    return;
  }
  const kept = (Array.isArray(result?.memories) ? result.memories : [])
    .filter((m) => m && !isNoiseMemory(m) && passesRecallBar(m))
    .slice(0, SHOW_LIMIT);
  log(`subagent-start: ${agentType || "?"} showed ${kept.length} memories; session ${sessionId || "?"}`);
  if (kept.length === 0 || spent()) return;
  const output = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SubagentStart",
      additionalContext: ["## Project memory for this task", MEMORY_NOTE, ...kept.map((m) => memoryLine(m, LINE_MAX))].join("\n")
    }
  });
  if (spent()) return;
  clearTimeout(watchdog);
  process.stdout.write(output);
}

main().catch((error) => {
  log(`subagent-start: top-level failure (${classifyMemoryFailure(error).kind}); printing nothing`);
  process.exitCode = 0;
});
