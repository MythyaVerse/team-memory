import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { syncFolder, USER_KEYS_FIELD, writeTempBeside } from "./credentials";

export const SECRET_FILE_NAMES = ["postgres-password", "root-key", "credentials.json"] as const;
export type SecretFileName = (typeof SECRET_FILE_NAMES)[number];

export const REDIS_PASSWORD_FILE = "redis-password";

export const DEFAULT_SECRETS_DIR = "/data";

function generateSecret(): string {
  return randomBytes(32).toString("base64url");
}

function emptyCredentials(): string {
  return `${JSON.stringify({ [USER_KEYS_FIELD]: "[]" }, null, 2)}\n`;
}

function contentFor(name: string): string {
  return name === "credentials.json" ? emptyCredentials() : `${generateSecret()}\n`;
}

async function alreadyWritten(path: string): Promise<boolean> {
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (!content.trim()) {
    throw new Error(`${path} exists but is empty. Restore it from a backup, or delete it to have a new one written if nothing uses it yet`);
  }
  return true;
}

async function createOnce(path: string, content: string): Promise<boolean> {
  const temp = await writeTempBeside(path, content);
  try {
    await link(temp, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}

async function writeMissing(dir: string, names: readonly string[]): Promise<string[]> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const missing: string[] = [];
  for (const name of names) {
    if (!(await alreadyWritten(join(dir, name)))) missing.push(name);
  }
  const created: string[] = [];
  for (const name of missing) {
    if (await createOnce(join(dir, name), contentFor(name))) created.push(name);
  }
  if (created.length) await syncFolder(dir);
  return created;
}

export async function ensureSecrets(dir: string): Promise<SecretFileName[]> {
  return (await writeMissing(dir, SECRET_FILE_NAMES)) as SecretFileName[];
}

async function main(): Promise<number> {
  const dir = process.env.MEMORY_SECRETS_DIR?.trim() || DEFAULT_SECRETS_DIR;
  const created = await writeMissing(dir, [...SECRET_FILE_NAMES, REDIS_PASSWORD_FILE]);
  if (created.length === 0) {
    console.log(`secrets: ${dir} already holds every file; nothing written`);
  } else {
    console.log(`secrets: wrote ${created.join(", ")} in ${dir}`);
  }
  return 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code)).catch((error) => {
    console.error(`first-run failed: ${error instanceof Error ? error.message : "unknown error"}`);
    process.exit(2);
  });
}
