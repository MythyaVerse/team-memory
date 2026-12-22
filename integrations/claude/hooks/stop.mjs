import {
  activeMemoryCount,
  addRawHistory,
  changedPaths,
  claimFallbackSlot,
  clearNudge,
  createMemory,
  digestMetadata,
  distillOn,
  env,
  expiryInDays,
  fallbackSavedRecently,
  gitFingerprint,
  hookHost,
  hookSource,
  log,
  memoryChannelStatus,
  memoryProjectInitialized,
  memoryScope,
  nudgeRecorded,
  persistMemoryWriteFailure,
  readGitFingerprint,
  readSessionId,
  readStdin,
  readWatermark,
  recordNudge,
  redactSecrets,
  safeId,
  sanitizeMemoryText,
  transcriptFacts,
  turnActivity,
  writeFileFallback,
  writeGitFingerprint,
  writeWatermark
} from "./lib.mjs";

function allow() {
  try {
    process.stdout.write("{}");
  } catch {
  }
}

const NUDGE_REASON = "Save what this turn decided with memory_write, or say why nothing is worth saving.";

function nudgeOn() {
  return hookHost() !== "codex" && env("AGENT_MEMORY_STOP_NUDGE", "1") !== "0";
}

function block(reason) {
  try {
    process.stdout.write(JSON.stringify({ decision: "block", reason }));
  } catch {
  }
}

function reflexExpiry() {
  const days = Number(env("MEMORY_REFLEX_TTL_DAYS", "14"));
  if (!Number.isFinite(days) || days <= 0) return undefined;
  return expiryInDays(days);
}

function fallbackMemory(scope, lastMessage, paths, turnId, sessionId) {
  const message = sanitizeMemoryText(lastMessage, 400);
  const changed = sanitizeMemoryText(paths.join("\n"), 500);
  const firstLine = (message.split(/\r?\n/).find((line) => line.trim()) || "Auto-captured turn outcome").slice(0, 200);
  const content = [
    "Auto-captured turn outcome (Claude Code finished without writing a curated memory).",
    `Summary: ${message || "(none)"}`,
    changed ? `Changed paths:\n${changed}` : ""
  ].filter(Boolean).join("\n\n");
  const expiresAt = reflexExpiry();
  return {
    ...scope,
    agentId: hookSource("stop-hook-fallback"),
    memoryType: "episodic",
    content,
    summary: firstLine,
    source: hookSource("stop-hook-fallback"),
    importance: 0.2,
    confidence: 0.4,
    confidenceRationale:
      "Automatic end-of-turn capture, not a reviewed judgement: it records the start of how the turn " +
      "ended plus the changed paths at that moment. Confidence is low by construction because nothing " +
      "verified the content, and it expires unless something retrieves it.",
    ...(expiresAt ? { expiresAt } : {}),
    metadata: {
      capturedBy: hookSource("stop-hook-fallback"),
      autoCaptured: true,
      turnId: turnId ?? null,
      session_id: sessionId ?? null
    }
  };
}

async function sendDigest(input, lastMessage, sessionId) {
  try {
    if (!sessionId) {
      log("stop: no session id; digest not sent");
      return;
    }
    const facts = transcriptFacts(input.transcript_path);
    const reply = lastMessage || facts.lastReply;
    if (!facts.lastPrompt && !reply) return;
    await addRawHistory({
      ...memoryScope(),
      sessionId,
      source: hookSource("stop-digest"),
      content: `User: ${sanitizeMemoryText(facts.lastPrompt, 6000)}

Assistant: ${sanitizeMemoryText(reply, 12000)}`.slice(0, 12000),
      metadata: digestMetadata(facts)
    });
    log(`stop: sent session digest; prompts=${facts.userPrompts} external=${facts.external}`);
  } catch (error) {
    log(`stop: digest failed (${error?.message || error}); continuing`);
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

  const stopHookActive = input.stop_hook_active === true;
  const lastMessage = typeof input.last_assistant_message === "string" ? input.last_assistant_message : "";
  const turnId = typeof input.turn_id === "string" ? redactSecrets(input.turn_id).slice(0, 200) || null : safeId(input.turn_id) || null;
  log(`stop: turn=${safeId(input.turn_id) || "?"} stop_hook_active=${stopHookActive} msgLen=${lastMessage.length}`);

  const sessionId = safeId(input.session_id) || safeId(readSessionId()) || null;
  let turn = null;
  let nudged = false;
  if (nudgeOn()) {
    turn = turnActivity(input.transcript_path, NUDGE_REASON);
    const turnKey = typeof input.turn_id === "string" && input.turn_id ? safeId(input.turn_id) : turn.turn;
    turn.key = turnKey;
    if (nudgeRecorded(sessionId, turnKey)) {
      if (!stopHookActive) {
        log("stop: this turn was already asked to save; allowing without changes");
        allow();
        return;
      }
      clearNudge(sessionId);
      nudged = true;
      log("stop: recursive stop after the nudge; keeping the turn if nothing was saved");
    }
  }

  if (stopHookActive && !nudged) {
    log("stop: stop_hook_active=true; allowing recursive stop");
    allow();
    return;
  }

  if (!env("MEMORY_API_URL") && !memoryProjectInitialized()) {
    log("stop: memory is not configured for this repo; allowing stop without capture");
    allow();
    return;
  }

  if (await distillOn()) {
    await sendDigest(input, lastMessage, sessionId);
    log("stop: distillation is on; no fallback copy; allowing");
    allow();
    return;
  }

  const baselineGit = readGitFingerprint();
  const currentGit = gitFingerprint();
  const gitChanged = nudged || Boolean(baselineGit && currentGit && baselineGit !== currentGit);
  writeGitFingerprint(currentGit);
  const worthCopy = gitChanged && !fallbackSavedRecently(sessionId);

  const { count: current, failure: statsFailure } = await activeMemoryCount();
  if (current === null) {
    const status = statsFailure ?? (await memoryChannelStatus());
    const kind = statsFailure ? statsFailure.kind : status.kind;
    const shouldCapture = Boolean(statsFailure) || status.ok === false;

    if (!shouldCapture) {
      log("stop: stats unavailable for an unknown reason on a healthy channel; failing open without capture to avoid a duplicate");
      allow();
      return;
    }
    if (!worthCopy) {
      log(`stop: channel unusable (${kind}) and no new work worth a copy; nothing to preserve; allowing`);
      allow();
      return;
    }
    if (!claimFallbackSlot(sessionId)) {
      log("stop: the session's fallback slot is taken; allowing");
      allow();
      return;
    }
    const degradedPayload = fallbackMemory(memoryScope(), lastMessage, changedPaths(), turnId, sessionId);
    const { queued, failure } = persistMemoryWriteFailure(
      degradedPayload,
      Object.assign(new Error(status.message || `channel unusable (${kind})`), { memoryFailureKind: kind }),
      hookSource("stop-hook-fallback")
    );
    if (queued) {
      log(`stop: channel unusable (${failure.kind}); queued turn capture ${queued} for replay; hint: ${failure.hint}; allowing`);
    } else {
      const file = writeFileFallback(degradedPayload);
      log(`stop: channel unusable (${failure.kind}) and not queueable; saved file ${file}; allowing`);
    }
    allow();
    return;
  }

  const baseline = readWatermark();
  if (baseline === null) {
    writeWatermark(current);
    log("stop: no watermark baseline; allowing");
    allow();
    return;
  }

  const wroteThisTurn = current > baseline || (nudged && turn.saved);

  if (!wroteThisTurn && turn && !stopHookActive) {
    if (!turn.saved && (gitChanged || turn.edited)) {
      log(`stop: files changed (git=${gitChanged} transcript=${turn.edited}) and nothing saved; asking once to save`);
      recordNudge(sessionId, turn.key);
      block(NUDGE_REASON);
      return;
    }
  }

  if (wroteThisTurn || !worthCopy) {
    writeWatermark(current);
    log(`stop: ${wroteThisTurn ? "memory written this turn" : "no new work worth a copy"}; gitChanged=${gitChanged}; allowing`);
    allow();
    return;
  }

  if (!claimFallbackSlot(sessionId)) {
    log("stop: the session's fallback slot is taken; allowing");
    allow();
    return;
  }
  const payload = fallbackMemory(memoryScope(), lastMessage, changedPaths(), turnId, sessionId);
  try {
    const saved = await createMemory(payload);
    log(`stop: wrote deterministic fallback memory ${saved?.id}; allowing`);
    const { count: after } = await activeMemoryCount();
    writeWatermark(after ?? current + 1);
  } catch (error) {
    const { queued, failure } = persistMemoryWriteFailure(payload, error, hookSource("stop-hook-fallback"));
    if (queued) {
      log(`stop: fallback API write failed (${failure.kind}: ${failure.message}); queued offline ${queued} for replay; allowing`);
    } else {
      const file = writeFileFallback(payload);
      log(`stop: fallback API write failed (${failure.kind}: ${failure.message}); not queueable, saved file ${file}; allowing`);
    }
    writeWatermark(current);
  }
  allow();
}

main().catch((error) => {
  log(`stop: top-level failure (${error?.message || error}); allowing`);
  allow();
  process.exitCode = 0;
});
