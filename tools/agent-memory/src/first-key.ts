import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_SECRETS_DIR } from "./first-run";

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_REPLY_BYTES = 1_000_000;
export const DEFAULT_TENANT_ID = "default";
export const DEFAULT_USER_ID = "owner";

export type FirstKeyInput = {
  baseUrl: string;
  rootKey: string;
  tenantId: string;
  userId: string;
};

const ALREADY_EXISTS = /already exists/i;

function redact(text: string, secret: string): string {
  return secret ? text.split(secret).join("[redacted]") : text;
}

function errorField(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    return typeof parsed.error === "string" ? parsed.error : "";
  } catch {
    return "";
  }
}

export async function createFirstKey(input: FirstKeyInput): Promise<string | undefined> {
  const base = input.baseUrl.trim().replace(/\/+$/, "");
  if (!base) throw new Error("a base URL is required, such as http://127.0.0.1:8080");
  if (!input.rootKey) throw new Error("the root key is required");
  const userId = input.userId.trim();
  const tenantId = input.tenantId.trim();
  if (!userId) throw new Error("a user id is required");
  if (!tenantId) throw new Error("a tenant id is required");

  let response: Response;
  try {
    response = await fetch(`${base}/v1/admin/users`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", "x-memory-api-key": input.rootKey },
      body: JSON.stringify({ userId, tenantId, fullAccess: true }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
  } catch (error) {
    const reason = (error as Error)?.name === "TimeoutError" ? "timed out" : "could not be reached";
    throw new Error(`the memory service at ${base} ${reason}`);
  }

  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_REPLY_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`the memory service at ${base} answered with more than ${MAX_REPLY_BYTES} bytes`);
  }
  const body = await response.text().catch(() => "");

  if (response.status === 201) {
    let apiKey: unknown;
    try {
      apiKey = (JSON.parse(body) as { apiKey?: unknown }).apiKey;
    } catch {
      apiKey = undefined;
    }
    if (typeof apiKey !== "string" || !apiKey) {
      throw new Error(`the memory service at ${base} created a credential but returned no key`);
    }
    return apiKey;
  }

  const detail = redact(errorField(body), input.rootKey).slice(0, 300);
  if (response.status === 409 && ALREADY_EXISTS.test(detail)) return undefined;
  const suffix = detail ? `: ${detail}` : "";
  throw new Error(`the memory service at ${base} refused to create the key (HTTP ${response.status})${suffix}`);
}

export async function readRootKey(dir: string): Promise<string> {
  const path = join(dir, "root-key");
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    throw new Error(`no root key at ${path}; run first-run first`);
  }
  const key = raw.trim();
  if (!key) throw new Error(`the root key at ${path} is empty`);
  return key;
}

async function main(): Promise<number> {
  const baseUrl = process.env.MEMORY_BASE_URL?.trim();
  if (!baseUrl) {
    console.error("usage: MEMORY_BASE_URL=http://127.0.0.1:8080 node dist/first-key.js [userId]");
    return 64;
  }
  const dir = process.env.MEMORY_SECRETS_DIR?.trim() || DEFAULT_SECRETS_DIR;
  const tenantId = process.env.MEMORY_TENANT_ID?.trim() || DEFAULT_TENANT_ID;
  const userId = process.argv.slice(2).find((arg) => !arg.startsWith("-"))?.trim() || DEFAULT_USER_ID;
  const rootKey = await readRootKey(dir);
  const key = await createFirstKey({ baseUrl, rootKey, tenantId, userId });
  if (key === undefined) {
    console.log(`a key for "${userId}" already exists; no new key was created`);
    return 0;
  }
  console.log(key);
  return 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code)).catch((error) => {
    console.error(`first-key failed: ${error instanceof Error ? error.message : "unknown error"}`);
    process.exit(2);
  });
}
