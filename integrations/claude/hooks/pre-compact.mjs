import {
  activeMemoryCount,
  addRawHistory,
  createMemory,
  digestMetadata,
  distillOn,
  env,
  expiryInDays,
  gitContext,
  gitFingerprint,
  hasSecretKeyLeft,
  hookSource,
  log,
  memoryScope,
  readFileTail,
  readGitFingerprint,
  readSessionId,
  readStdin,
  redactKeyBlocks,
  redactSecrets,
  safeId,
  sanitizeMemoryText,
  transcriptFacts,
  writeFileFallback,
  writeLastCompactCheckpoint,
  writeWatermark,
  writeWorkingMemory
} from "./lib.mjs";

function allow(output = {}) {
  try {
    process.stdout.write(JSON.stringify(output));
  } catch {
  }
}

function findText(value, depth = 0) {
  if (depth > 5 || value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((item) => findText(item, depth + 1)).filter(Boolean).join("\n");
  if (typeof value !== "object") return "";
  for (const key of ["text", "content", "message", "summary", "prompt", "last_assistant_message"]) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      const text = findText(value[key], depth + 1);
      if (text) return text;
    }
  }
  return "";
}

function looksNoisy(text) {
  return /\b(stdout|stderr|exit_code|tool_response|tool_output|stack trace|node_modules|package-lock)\b/i.test(text);
}

function extractTranscriptExcerpt(raw) {
  if (!raw) return "";
  const entries = [];
  let run = [];
  const endRun = () => {
    if (run.length) {
      for (const text of redactSecrets(redactKeyBlocks(run.join("\n"))).split(/\r?\n/)) {
        if (text) entries.push({ plain: text });
      }
    }
    run = [];
  };
  for (const line of raw.split(/\r?\n/).filter(Boolean)) {
    try {
      const parsed = JSON.parse(line);
      const role = parsed.role || parsed.type || parsed.event || parsed.kind || "entry";
      const text = findText(parsed);
      endRun();
      entries.push({ record: text ? `${role}: ${text}` : "" });
    } catch {
      run.push(line);
    }
  }
  endRun();

  const fragments = [];
  for (const { plain, record } of entries.slice(-160)) {
    if (plain !== undefined) {
      if (!looksNoisy(plain) && !hasSecretKeyLeft(plain)) fragments.push(plain);
    } else if (record && !looksNoisy(record)) {
      fragments.push(redactSecrets(record));
    }
  }
  return sanitizeMemoryText(fragments.join("\n\n"), 5000);
}

const JSON_FRAGMENT = /^[{[]|"\s*:\s*["{[\d]|",\s*"/;

function checkpointSummary(excerpt, trigger) {
  const line = excerpt
    .split(/\r?\n/)
    .map((text) => text.trim())
    .find((text) => text && !/^#+$/.test(text) && !JSON_FRAGMENT.test(text) && !/^(?:tool|function)[\w-]*\s*:/i.test(text));
  return line ? `Compact checkpoint: ${line.slice(0, 120).trimEnd()}` : `Compact checkpoint before ${trigger} compaction`;
}

function clamp01(value, fallback) {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
}

function extractCuratedMemories(text) {
  const candidates = [];
  const allowed = new Set(["episodic", "semantic", "procedural"]);
  for (const match of text.matchAll(/```memory\s*([\s\S]*?)```/gi)) {
    try {
      const parsed = JSON.parse(match[1].trim());
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (!item || item.worthSaving === false || !allowed.has(item.memoryType) || !item.content) continue;
        candidates.push({
          memoryType: item.memoryType,
          content: sanitizeMemoryText(item.content, 4000),
          summary: sanitizeMemoryText(item.summary || item.content, 220),
          source: sanitizeMemoryText(item.source || "pre-compact-curated-block", 120),
          importance: clamp01(Number(item.importance), 0.55),
          confidence: clamp01(Number(item.confidence), 0.65),
          confidenceRationale: sanitizeMemoryText(
            item.confidenceRationale ||
              "Proposed by the agent in a pre-compact curated block and accepted as written; the " +
                "rationale was not supplied by the author.",
            600
          )
        });
      }
    } catch {
    }
  }
  return candidates;
}

async function bestEffort(label, fn) {
  try {
    return await fn();
  } catch (error) {
    log(`pre-compact: ${label} failed (${error.message})`);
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
  const sessionId = safeId(input.session_id) || safeId(readSessionId()) || `compact-${Date.now()}`;
  const turnId = safeId(input.turn_id) || null;
  log(`pre-compact: trigger=${trigger} turn=${turnId ?? "?"} session=${sessionId}`);

  if (!env("MEMORY_API_URL")) {
    log("pre-compact: MEMORY_API_URL not set; allowing");
    allow();
    return;
  }

  const transcriptRaw = readFileTail(input.transcript_path, 120_000);
  const transcriptExcerpt = extractTranscriptExcerpt(transcriptRaw);
  const git = gitContext(5000);
  const baselineGit = readGitFingerprint();
  const currentGit = gitFingerprint();
  const gitChanged = Boolean(baselineGit && currentGit && baselineGit !== currentGit);
  const meaningful = gitChanged || transcriptExcerpt.length > 200 || transcriptRaw.length > 2000;

  if (!meaningful) {
    log(`pre-compact: no meaningful checkpoint signal; gitChanged=${gitChanged}; allowing`);
    allow();
    return;
  }

  const scope = memoryScope();
  const metadata = {
    capturedBy: hookSource("pre-compact-hook"),
    compactCheckpoint: true,
    trigger,
    turnId,
    session_id: sessionId,
    transcriptAvailable: Boolean(transcriptRaw),
    gitChanged
  };
  const content = [
    `Compact checkpoint captured before ${trigger} compaction.`,
    `Session: ${sessionId}`,
    turnId ? `Turn: ${turnId}` : "",
    transcriptExcerpt ? `Recent conversation excerpt:\n${transcriptExcerpt}` : "",
    git ? `Git context:\n${sanitizeMemoryText(git, 2500)}` : ""
  ].filter(Boolean).join("\n\n");
  const summary = checkpointSummary(transcriptExcerpt, trigger);

  const distill = await distillOn();

  try {
    const checkpoint = distill ? null : await createMemory({
      ...scope,
      agentId: hookSource("pre-compact-hook"),
      memoryType: "episodic",
      content,
      summary,
      source: hookSource("pre-compact-hook"),
      importance: trigger === "auto" ? 0.66 : 0.6,
      confidence: 0.58,
      confidenceRationale:
        `Checkpoint written automatically before ${trigger} compaction, from the conversation state at ` +
        "that moment. Moderate confidence: the content is a faithful record of the session, but nothing " +
        "reviewed which parts will matter later.",
      expiresAt: expiryInDays(30),
      metadata
    });

    await bestEffort("raw history write", () => addRawHistory({
      ...scope,
      sessionId,
      source: hookSource("pre-compact-hook"),
      content: sanitizeMemoryText(content, 6000),
      summary: `Sanitized compact checkpoint before ${trigger} compaction`,
      metadata: { ...metadata, ...digestMetadata(transcriptFacts(input.transcript_path)) }
    }));

    await bestEffort("working memory write", () => writeWorkingMemory(sessionId, {
      phase: "pre-compact",
      trigger,
      turnId,
      checkpointMemoryId: checkpoint?.id ?? null,
      transcriptExcerpt,
      gitContext: sanitizeMemoryText(git, 2000),
      updatedAt: new Date().toISOString()
    }));

    const curated = extractCuratedMemories(`${transcriptRaw}\n${transcriptExcerpt}`).slice(-10);
    let curatedCount = 0;
    for (const item of curated) {
      const saved = await bestEffort("curated memory write", () => createMemory({
        ...scope,
        agentId: hookSource("pre-compact-hook"),
        ...item,
        metadata: {
          capturedBy: hookSource("pre-compact-hook"),
          compactCheckpointId: checkpoint?.id ?? null,
          session_id: sessionId,
          trigger,
          agentCurated: true
        }
      }));
      if (saved?.id) curatedCount += 1;
    }

    writeLastCompactCheckpoint({ id: checkpoint?.id ?? null, sessionId, trigger, turnId, summary });
    const { count: after } = await activeMemoryCount();
    if (after !== null) writeWatermark(after);
    log(`pre-compact: ${distill ? "distillation is on; no checkpoint memory" : `wrote checkpoint ${checkpoint?.id}`}; curated=${curatedCount}`);
  } catch (error) {
    const file = writeFileFallback({ source: hookSource("pre-compact-hook"), error: error.message, metadata, content });
    log(`pre-compact: checkpoint write failed (${error.message}); saved file ${file}; allowing`);
  }

  allow();
}

main().catch((error) => {
  log(`pre-compact: top-level failure (${error?.message || error}); allowing`);
  allow();
  process.exitCode = 0;
});
