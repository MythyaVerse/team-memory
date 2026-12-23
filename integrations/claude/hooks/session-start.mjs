import {
  MEMORY_FAILURE,
  MEMORY_NOTE,
  RANKED_RECALL,
  activeMemoryCount,
  classifyMemoryFailure,
  env,
  flushPendingMemoryWrites,
  gitFingerprint,
  hintFor,
  ignoredIdentityNotice,
  isNoiseMemory,
  log,
  memoryChannelStatus,
  memoryLine,
  memoryScope,
  memorySetupWarnings,
  pendingMemoryWrites,
  readCompactRecallContext,
  readStdin,
  recall,
  recallCompany,
  recallFields,
  safeId,
  searchMemories,
  selectStartRows,
  sendQualityReport,
  updateNotice,
  writeGitFingerprint,
  writeSessionId,
  writeShownIds,
  writeWatermark
} from "./lib.mjs";

function emit(additionalContext) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: [additionalContext, ignoredIdentityNotice()].filter(Boolean).join("\n\n")
    }
  }));
}

function joinContext(...parts) {
  return parts.filter(Boolean).join("\n\n");
}

function degradationNotice(status, pending) {
  if (!status.ok) {
    const queued = pending.count
      ? `; ${pending.count} memory write(s) queued in your agent-memory home awaiting replay`
      : "; new memory writes are queued in your agent-memory home and replay once this is fixed";
    const fix = status.hint ? ` Fix: ${status.hint}.` : "";
    if (status.kind === MEMORY_FAILURE.MACHINE_NOT_APPROVED) return `[agent-memory] ${status.hint}`;
    if (status.kind === MEMORY_FAILURE.CONFIG_INVALID) {
      return `[agent-memory] memory is disabled by a LOCAL SETUP problem, not an API outage: ${status.message}${queued}.${fix}`;
    }
    if (status.kind === MEMORY_FAILURE.AUTH_FAILED) {
      return `[agent-memory] the memory API rejected this host's credential: ${status.message}${queued}.${fix}`;
    }
    if (status.kind === MEMORY_FAILURE.API_UNREACHABLE) {
      const since = pending.oldestQueuedAt ? ` since ${pending.oldestQueuedAt}` : "";
      return `[agent-memory] memory API unreachable${since} (${status.message})${queued}.${fix}`;
    }
    return `[agent-memory] memory channel unusable (${status.kind}: ${status.message})${queued}.${fix}`;
  }
  if (pending.count > 0) {
    return `[agent-memory] ${pending.count} memory write(s) still queued in your agent-memory home (oldest ${pending.oldestQueuedAt}); they will replay on the next successful write.`;
  }
  return "";
}

function setupWarningNotice(warnings) {
  if (!warnings.length) return "";
  return `[agent-memory] setup warning(s) (memory still works): ${warnings.join("; ")}. Run \`node scripts/memory/memory-doctor.mjs\` for detail.`;
}

const PROJECT_INTRO = "Advisory context from this project scope. Approved company memory, when there is any, follows in its own block; other company-wide memory is not loaded by default and requires explicit RBAC-gated company recall. Current code, requirements, PRs, CI, and deployment evidence override stale memory.";

function format(memories, title = "Project-scoped memory (recalled at session start)", intro = PROJECT_INTRO, maxLine = 0) {
  if (!Array.isArray(memories) || memories.length === 0) return "";
  return [
    `## ${title}`,
    intro,
    "",
    ...memories.map((m) => memoryLine(m, maxLine))
  ].join("\n");
}

const COMPANY_TITLE = "Company memory (approved for everyone)";
const COMPANY_LINE_MAX = 500;
const COMPANY_INTRO = "Advisory context approved for every teammate. Current code, requirements, PRs, CI, and deployment evidence override stale memory.";

function isTemplateOnlyMemory(memory) {
  const template = /^(?:Decision from ["'][^"'\r\n]+["']:\s*)?[\w -]*decision\s+\d{8,}$/i;
  const texts = [memory.summary, memory.content].map((text) => String(text ?? "").trim()).filter(Boolean);
  return texts.length > 0 && texts.every((text) => template.test(text));
}

function startCompanyRecall(fields, recallSource) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  try {
    const block = recallCompany(24, undefined, controller.signal, fields, recallSource).then(
      (result) => {
        const rows = (Array.isArray(result?.memories) ? result.memories : [])
          .filter((m) => m && (m.memory_type === "semantic" || m.memory_type === "procedural") && !isNoiseMemory(m) && !isTemplateOnlyMemory(m))
          .map((m, index) => ({ m, index }))
          .sort((a, b) => (Number(b.m.importance) || 0) - (Number(a.m.importance) || 0) || a.index - b.index)
          .slice(0, 5)
          .map((entry) => entry.m);
        return format(rows, COMPANY_TITLE, COMPANY_INTRO, COMPANY_LINE_MAX);
      },
      (error) => {
        log(`session-start: company recall skipped (${error?.message || error})`);
        return "";
      }
    );
    return { block, abort };
  } catch {
    return { block: Promise.resolve(""), abort };
  }
}

async function sessionOwnMemories(scope, sessionId, recallSource) {
  try {
    const result = await searchMemories({
      ...scope,
      memoryTypes: ["episodic", "semantic", "procedural"],
      metadataContains: { session_id: sessionId },
      limit: 12
    }, recallSource);
    return (Array.isArray(result?.results) ? result.results : []).filter((m) => m && !isNoiseMemory(m));
  } catch (error) {
    log(`session-start: session memory search failed (${error?.message || error})`);
    return [];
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

  const source = safeId(input.source, "startup");
  const sessionId = safeId(input.session_id);
  if (sessionId) writeSessionId(sessionId);
  const fingerprint = gitFingerprint();
  writeGitFingerprint(fingerprint);
  const staged = source === "compact" ? readCompactRecallContext() : null;
  const compactPacket = staged && sessionId && staged.metadata?.session_id === sessionId ? staged : null;

  if (!env("MEMORY_API_URL")) {
    log(`session-start: MEMORY_API_URL not set; injecting cached context only; git ${fingerprint}`);
    const unconfigured = degradationNotice(
      { ok: false, kind: MEMORY_FAILURE.CONFIG_INVALID, message: "MEMORY_API_URL is not configured", hint: hintFor(MEMORY_FAILURE.CONFIG_INVALID) },
      pendingMemoryWrites()
    );
    emit(joinContext(compactPacket?.context || "", unconfigured));
    return;
  }

  const status = await memoryChannelStatus();
  const flushed = status.ok ? await flushPendingMemoryWrites() : { replayed: 0 };
  const pending = pendingMemoryWrites();
  const notice = joinContext(
    degradationNotice(status, pending),
    setupWarningNotice(memorySetupWarnings()),
    updateNotice(status.outdated)
  );

  if (!status.ok) {
    log(`session-start: channel unusable (${status.kind}: ${status.message}); skipping recall (failing open); pending=${pending.count}; git ${fingerprint}`);
    emit(joinContext(compactPacket?.context || "", notice));
    return;
  }

  const fields = recallFields({ branch: true, commits: 3 });

  void sendQualityReport(pending);

  const recallSource = source === "compact" ? "compact" : "session_start";
  const company = startCompanyRecall(fields, recallSource);

  try {
    let additionalContext = "";
    let framed = false;
    let recalledCount = 0;
    {
      const compact = source === "compact";
      const keep = 12;
      const scope = {
        ...memoryScope(),
        readLevel: "project",
        memoryTypes: compact ? ["procedural", "semantic", "episodic"] : ["procedural", "semantic"]
      };
      const usable = (result) => (Array.isArray(result?.memories) ? result.memories : []).filter((m) => m && !isNoiseMemory(m)).slice(0, keep);
      const own = compact && sessionId ? sessionOwnMemories(scope, sessionId, recallSource) : Promise.resolve([]);
      let rows = [];
      try {
        if (compact) {
          const [lasting, outcomes] = await Promise.all([
            recall({ ...scope, memoryTypes: ["procedural", "semantic"], ...fields, mode: "hybrid", ...RANKED_RECALL, limit: 24 }, undefined, recallSource),
            recall({ ...scope, memoryTypes: ["episodic"], ...fields, mode: "hybrid", ...RANKED_RECALL, limit: 10 }, undefined, recallSource).catch(() => null)
          ]);
          rows = [...usable(lasting), ...usable(outcomes)];
        } else {
          rows = usable(await recall({ ...scope, ...fields, mode: "hybrid", ...RANKED_RECALL, limit: 24 }, undefined, recallSource));
        }
      } catch (error) {
        log(`session-start: ranked recall failed (${error?.message || error}); using the newest-first call`);
      }
      const ownRows = await own;
      if (compact && rows.length > 0) rows = selectStartRows({ rows, ownRows: [], compact: true }).slice(0, keep);
      if (rows.length === 0) {
        try {
          rows = usable(await recall({ ...scope, limit: keep }, undefined, recallSource));
        } catch (error) {
          if (ownRows.length === 0) throw error;
          log(`session-start: newest-first recall failed (${error?.message || error}); showing this session's memories only`);
        }
      }
      const seen = new Set();
      rows = [...(compact ? ownRows.slice(0, 6) : ownRows), ...rows].filter((m) => {
        const id = m?.id ? String(m.id) : "";
        if (!id) return true;
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      }).slice(0, keep);
      recalledCount = rows.length;
      framed = rows.length > 0;
      additionalContext = format(rows, compact ? "Project-scoped memory (recalled after compact)" : "Project-scoped memory (recalled at session start)");
      const ids = rows.filter((m) => m.id).map((m) => m.id);
      if (ids.length > 0) writeShownIds(sessionId, ids);
    }
    const { count } = await activeMemoryCount();
    if (count !== null) writeWatermark(count);
    log(`session-start: source=${source}; injected ${recalledCount} memories; stagedCompact=${Boolean(compactPacket)}; replayed=${flushed.replayed}; pending=${pending.count}; watermark ${count}; git ${fingerprint}; session ${sessionId || "?"}`);
    const companyBlock = await company.block;
    const dataNote = framed || companyBlock ? `[agent-memory] ${MEMORY_NOTE}` : "";
    emit(joinContext(additionalContext, companyBlock, dataNote, notice));
  } catch (error) {
    company.abort();
    const failure = classifyMemoryFailure(error);
    log(`session-start: recall failed (${failure.kind}: ${failure.message}); failing open`);
    const recallNotice = failure.actionable
      ? degradationNotice({ ok: false, kind: failure.kind, message: failure.message, hint: failure.hint }, pending)
      : `[agent-memory] recall failed (${failure.kind}: ${failure.message}); starting without project memory.`;
    emit(joinContext(compactPacket?.context || "", recallNotice, setupWarningNotice(memorySetupWarnings())));
  }
}

main().catch((error) => {
  log(`session-start: top-level failure (${error?.message || error}); failing open`);
  emit("");
  process.exitCode = 0;
});
