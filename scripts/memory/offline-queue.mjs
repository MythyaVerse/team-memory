import { appendFileSync, existsSync, lstatSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MEMORY_FAILURE, classifyMemoryFailure, sendWithTagFallback } from "./memory-errors.mjs";
import { plainTarget, userProjectStateFolder, userProjectStatePath, writeAtomic } from "./user-project-state.mjs";

export function pendingWritesDir(repoRoot) {
  return userProjectStatePath(repoRoot, "pending");
}

export function rejectedWriteCount(repoRoot) {
  try {
    const dir = userProjectStateFolder(repoRoot, ["pending", "rejected"]);
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith(".json")).length;
  } catch {
    return 0;
  }
}

export { plainTarget };

export { isTransientApiError } from "./memory-errors.mjs";

function uniquePath(dir, name) {
  const base = name.replace(/\.json$/, "");
  for (let n = 0; n < 10_000; n += 1) {
    const target = join(dir, `${base}-${String(n).padStart(4, "0")}.json`);
    if (!existsSync(target)) return target;
  }
  return join(dir, `${base}-${Math.random().toString(36).slice(2, 10)}.json`);
}

export function queuePendingWrite(repoRoot, { path = "/v1/memories", body, channel = "unknown", reason = "", failureKind = "" } = {}) {
  try {
    if (!body || typeof body !== "object") return null;
    const dir = userProjectStateFolder(repoRoot, ["pending"], true);
    const queuedAt = new Date().toISOString();
    const entry = {
      queuedAt,
      channel,
      reason: String(reason || "").slice(0, 500),
      failureKind: String(failureKind || "").slice(0, 40),
      request: { method: "POST", path, body }
    };
    const base = `write-${queuedAt.replace(/[:.]/g, "-")}.json`;
    const serialized = JSON.stringify(entry, null, 2);
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const file = uniquePath(dir, base);
      try {
        writeFileSync(file, serialized, { flag: "wx", mode: 0o600 });
        return file;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        lastError = error;
      }
    }
    throw lastError ?? new Error("could not find a free queue filename");
  } catch (error) {
    try {
      const errorLog = join(userProjectStateFolder(repoRoot, [], true), "queue-errors.log");
      if (plainTarget(errorLog)) {
        appendFileSync(
          errorLog,
          `${new Date().toISOString()} queuePendingWrite failed: ${error?.message ?? error}\n`,
          { mode: 0o600 }
        );
      }
    } catch {
    }
    return null;
  }
}

export function listPendingWrites(repoRoot) {
  let dir;
  try {
    dir = userProjectStateFolder(repoRoot, ["pending"]);
  } catch {
    return [];
  }
  const entries = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const file = join(dir, name);
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.nlink > 1) continue;
      const entry = JSON.parse(readFileSync(file, "utf8"));
      if (entry?.request?.body && typeof entry.request.body === "object") entries.push({ file, name, entry });
    } catch {
    }
  }
  entries.sort((a, b) => String(a.entry.queuedAt || "").localeCompare(String(b.entry.queuedAt || "")) || a.name.localeCompare(b.name));
  return entries;
}

export function pendingWriteStatus(repoRoot) {
  try {
    const entries = listPendingWrites(repoRoot);
    return { count: entries.length, oldestQueuedAt: entries.length ? entries[0].entry.queuedAt || null : null };
  } catch {
    return { count: 0, oldestQueuedAt: null };
  }
}

export const MAX_AUTH_REPLAY_ATTEMPTS = 10;

function bumpAttempts(file, failureKind) {
  try {
    if (!plainTarget(file)) return 0;
    const entry = JSON.parse(readFileSync(file, "utf8"));
    entry.attempts = Number.isFinite(entry.attempts) ? entry.attempts + 1 : 1;
    entry.lastAttemptAt = new Date().toISOString();
    entry.lastFailureKind = failureKind;
    writeAtomic(file, JSON.stringify(entry, null, 2), 0o600);
    return entry.attempts;
  } catch {
    return 0;
  }
}

function markPendingWrite(repoRoot, file, name, outcome) {
  try {
    const dir = userProjectStateFolder(repoRoot, ["pending", outcome], true);
    renameSync(file, uniquePath(dir, name));
  } catch {
  }
}

function withoutStaleTenant(body) {
  if (!body || typeof body !== "object") return body;
  if (!("tenantId" in body) && !("tenant_id" in body)) return body;
  const next = { ...body };
  delete next.tenantId;
  delete next.tenant_id;
  return next;
}

const WORKING_MEMORY_PATH = /^\/v1\/working-memory\/([A-Za-z0-9._:-]{1,128})$/;

function replayable(request) {
  const method = String(request.method || "POST").toUpperCase();
  const path = request.path || "/v1/memories";
  if (typeof path !== "string") return false;
  if (path === "/v1/memories" || path === "/v1/raw-history") return method === "POST";
  const id = WORKING_MEMORY_PATH.exec(path)?.[1];
  return Boolean(id) && id !== "." && id !== ".." && (method === "PUT" || method === "POST");
}

export async function replayPendingWrites(repoRoot, postJson) {
  const entries = listPendingWrites(repoRoot);
  const result = { replayed: 0, rejected: 0, remaining: entries.length, error: "" };
  for (const { file, name, entry } of entries) {
    if (!replayable(entry.request)) {
      markPendingWrite(repoRoot, file, name, "rejected");
      result.rejected += 1;
      continue;
    }
    try {
      const path = entry.request.path || "/v1/memories";
      const body = withoutStaleTenant(entry.request.body);
      if (path === "/v1/memories") await sendWithTagFallback((next) => postJson(path, next), body);
      else await postJson(path, body);
      markPendingWrite(repoRoot, file, name, "replayed");
      result.replayed += 1;
    } catch (error) {
      const failure = classifyMemoryFailure(error);
      result.error = failure.message;
      result.failureKind = failure.kind;

      if (!failure.queueable) {
        markPendingWrite(repoRoot, file, name, "rejected");
        result.rejected += 1;
        continue;
      }

      if (failure.kind !== MEMORY_FAILURE.AUTH_FAILED) {
        result.remaining = entries.length - result.replayed - result.rejected;
        return result;
      }

      const attempts = bumpAttempts(file, failure.kind);
      if (attempts >= MAX_AUTH_REPLAY_ATTEMPTS) {
        markPendingWrite(repoRoot, file, name, "rejected");
        result.rejected += 1;
        result.setAside = (result.setAside ?? 0) + 1;
        continue;
      }
      result.remaining = entries.length - result.replayed - result.rejected;
      return result;
    }
  }
  result.remaining = 0;
  return result;
}
