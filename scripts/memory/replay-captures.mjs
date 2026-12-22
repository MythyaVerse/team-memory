#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { memoryHeadersForRequest, requireMemoryContext, resolveMemoryContext } from "./client-context.mjs";
import { redactSecrets } from "./memory-errors.mjs";
import { memoryFetch } from "./memory-fetch.mjs";

const apply = process.argv.includes("--apply");
const repoRoot = process.cwd();
const context = resolveMemoryContext({ repoRoot });

try {
  requireMemoryContext(context);
} catch (error) {
  console.error(`memory is not usable in this repo: ${error?.message || error}`);
  process.exit(2);
}

const DIRECTORIES = [
  join(repoRoot, ".agent-memory", "runtime", "captures"),
  join(repoRoot, "docs", "agent-harness", "memory", "captures")
].filter((d) => existsSync(d));

if (DIRECTORIES.length === 0) {
  console.log("no captures directory; nothing to replay");
  process.exit(0);
}

const files = DIRECTORIES.flatMap((d) =>
  readdirSync(d)
    .filter((name) => name.endsWith(".md"))
    .map((name) => ({ dir: d, name }))
).sort((a, b) => a.name.localeCompare(b.name));

if (files.length === 0) {
  console.log("no captures to replay");
  process.exit(0);
}

const base = context.baseUrl.replace(/\/+$/, "");
console.log(`${files.length} capture(s) across ${DIRECTORIES.length} director${DIRECTORIES.length === 1 ? "y" : "ies"}`);
for (const d of DIRECTORIES) console.log(`  ${d}`);
console.log(`project ${context.projectId}   ${apply ? "APPLY" : "dry run"}\n`);

const RATIONALE =
  "Automatic end-of-turn capture, replayed from a local file after the hook was fixed to send a " +
  "provenance rationale. Not a reviewed judgement: it records verbatim how a turn ended. Confidence " +
  "is low by construction because nothing verified the content.";

let replayed = 0;
let skipped = 0;
let failed = 0;

for (const { dir, name } of files) {
  const path = join(dir, name);
  let payload;
  try {
    payload = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    console.log(`  skip    ${name}  (not JSON -- left in place for a human to read)`);
    skipped += 1;
    continue;
  }
  if (!payload?.memoryType || !payload?.content) {
    console.log(`  skip    ${name}  (no memory payload)`);
    skipped += 1;
    continue;
  }

  const legacyOfThisProject =
    payload.projectId &&
    !payload.projectId.includes("/") &&
    context.projectId.endsWith(`/${payload.projectId}`);
  if (payload.projectId && payload.projectId !== context.projectId && !legacyOfThisProject) {
    console.log(`  skip    ${name}  (belongs to ${payload.projectId}, not ${context.projectId})`);
    skipped += 1;
    continue;
  }
  if (legacyOfThisProject) {
    console.log(`  note    ${name}  (pre-migration id "${payload.projectId}" -> "${context.projectId}")`);
  }

  const body = {
    ...payload,
    projectId: context.projectId,
    confidenceRationale: payload.confidenceRationale || RATIONALE,
    metadata: { ...(payload.metadata ?? {}), replayedFrom: name, replayedAt: new Date().toISOString() }
  };
  delete body.tenantId;

  if (!apply) {
    console.log(`  would   ${name}  ${String(payload.summary || "").slice(0, 58)}`);
    replayed += 1;
    continue;
  }

  try {
    const { headers, body: authed } = memoryHeadersForRequest(context, body);
    const res = await memoryFetch(`${base}/v1/memories`, {
      method: "POST",
      headers,
      body: JSON.stringify(authed)
    });
    if (res.ok) {
      const saved = await res.json().catch(() => ({}));
      unlinkSync(path);
      console.log(`  wrote   ${name}  -> ${saved.id ?? "(no id)"}`);
      replayed += 1;
    } else {
      const detail = redactSecrets(await res.text(), [headers["X-Memory-Api-Key"], context.apiKey]);
      console.log(`  FAILED  ${name}  ${res.status}: ${detail.slice(0, 140)}`);
      failed += 1;
    }
  } catch (error) {
    console.log(`  FAILED  ${name}  ${error?.message || error}`);
    failed += 1;
  }
}

console.log("");
console.log(`${apply ? "replayed" : "would replay"} ${replayed}, skipped ${skipped}, failed ${failed}`);
if (!apply) console.log("Rerun with --apply to write them.");
if (failed > 0) process.exitCode = 1;
