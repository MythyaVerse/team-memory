import {
  MEMORY_NOTE,
  activeMemoryCount,
  env,
  gitContext,
  hookSource,
  isNoiseMemory,
  log,
  memoryLine,
  memoryScope,
  oneLine,
  readLastCompactCheckpoint,
  readSessionId,
  readStdin,
  recall,
  redactSecrets,
  safeId,
  searchMemories,
  writeCompactRecallContext,
  writeWatermark,
  writeWorkingMemory
} from "./lib.mjs";

function allow(output = {}) {
  try {
    process.stdout.write(JSON.stringify(output));
  } catch {
  }
}

function formatMemories(memories, trigger, checkpoint) {
  if (memories.length === 0) return "";
  const lines = memories.map((m) => memoryLine(m));
  return [
    "## Project-scoped memory (recalled after compact)",
    `Advisory context restored from this project scope after Claude Code compacted the conversation. ${MEMORY_NOTE} Company-wide memory is not loaded by default; it requires explicit RBAC-gated company recall. Current code, requirements, PRs, CI, and deployment evidence override stale memory.`,
    checkpoint?.id ? `Compact checkpoint: ${oneLine(checkpoint.id, 80)}` : "",
    `Compaction trigger: ${trigger}`,
    "",
    ...lines
  ].filter((line) => line !== "").join("\n");
}

async function bestEffort(label, fn) {
  try {
    return await fn();
  } catch (error) {
    log(`post-compact: ${label} failed (${error.message})`);
    return null;
  }
}

async function main() {
  const raw = await readStdin();
  let input = {};
  try {
    input = raw ? JSON.parse(raw) : {};
  } catch {
    input = {};
  }

  const trigger = safeId(input.trigger, "unknown");
  const sessionId = safeId(input.session_id) || safeId(readSessionId()) || null;
  const turnId = safeId(input.turn_id) || null;
  log(`post-compact: trigger=${trigger} turn=${turnId ?? "?"} session=${sessionId ?? "?"}`);

  if (!env("MEMORY_API_URL")) {
    log("post-compact: MEMORY_API_URL not set; allowing");
    allow();
    return;
  }

  const scope = memoryScope();
  const checkpoint = readLastCompactCheckpoint();
  const query = [
    "current compacted Claude Code session",
    checkpoint?.summary,
    sessionId ? `session ${sessionId}` : "",
    gitContext(1200)
  ].filter(Boolean).join("\n");

  try {
    const recalled = await recall({
      ...scope,
      readLevel: "project",
      query: redactSecrets(query),
      mode: "hybrid",
      memoryTypes: ["procedural", "semantic", "episodic"],
      limit: 24
    }, undefined, "compact");
    const sessionResults = sessionId
      ? await bestEffort("session memory search", () => searchMemories({
          ...scope,
          readLevel: "project",
          memoryTypes: ["episodic", "semantic", "procedural"],
          metadataContains: { session_id: sessionId },
          limit: 12
        }, "compact"))
      : null;
    const seen = new Set();
    const memories = [...(sessionResults?.results ?? []), ...(recalled?.memories ?? [])].filter((m) => {
      if (!m?.id || seen.has(m.id) || isNoiseMemory(m)) return false;
      seen.add(m.id);
      return true;
    });
    const memoryBlock = formatMemories(memories, trigger, checkpoint);
    const context = memoryBlock;
    writeCompactRecallContext(context, {
      capturedBy: hookSource("post-compact-hook"),
      trigger,
      session_id: sessionId,
      turnId,
      checkpointMemoryId: checkpoint?.id ?? null,
      memoryCount: memories.length
    });

    if (sessionId) {
      await bestEffort("working memory write", () => writeWorkingMemory(sessionId, {
        phase: "post-compact",
        trigger,
        turnId,
        checkpointMemoryId: checkpoint?.id ?? null,
        recalledMemoryCount: memories.length,
        updatedAt: new Date().toISOString()
      }));
    }

    const { count } = await activeMemoryCount();
    if (count !== null) writeWatermark(count);
    log(`post-compact: recalled ${memories.length} memories; checkpoint=${checkpoint?.id ?? "none"}`);
    allow();
  } catch (error) {
    log(`post-compact: recall failed (${error.message}); allowing`);
    allow();
  }
}

main().catch((error) => {
  log(`post-compact: top-level failure (${error?.message || error}); allowing`);
  allow();
  process.exitCode = 0;
});
