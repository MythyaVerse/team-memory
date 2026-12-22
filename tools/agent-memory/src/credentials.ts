import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { open, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { SecretsManagerClient, GetSecretValueCommand, PutSecretValueCommand } from "@aws-sdk/client-secrets-manager";
import { FILE_SECRET_PREFIX, parseUserApiKeys, type GrantConfig, type UserApiKeyConfig } from "./config";

export const USER_KEYS_FIELD = "MEMORY_USER_API_KEYS_JSON";

const SECRETS_MANAGER_TIMEOUT_MS = 30_000;

export function fileSecretPath(secretId: string | undefined): string | undefined {
  const trimmed = secretId?.trim();
  if (!trimmed || !trimmed.startsWith(FILE_SECRET_PREFIX)) return undefined;
  const path = trimmed.slice(FILE_SECRET_PREFIX.length).trim();
  return path || undefined;
}

const FILE_FAILURES = {
  missing: "does not exist",
  unreadable: "cannot be read",
  "not-json": "is not valid JSON",
  "not-object": "does not hold a JSON object",
  "bad-keys": `holds a ${USER_KEYS_FIELD} value that is not a valid list of keys`,
  "write-failed": "could not be written"
} as const;

export class CredentialFileError extends Error {
  constructor(readonly reason: keyof typeof FILE_FAILURES, readonly path: string) {
    super(`the credential file ${path} ${FILE_FAILURES[reason]}`);
    this.name = "CredentialFileError";
  }
}

async function readCredentialFile(path: string): Promise<Record<string, string>> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    throw new CredentialFileError((error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable", path);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CredentialFileError("not-json", path);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new CredentialFileError("not-object", path);
  return parsed as Record<string, string>;
}

export async function writeTempBeside(path: string, content: string): Promise<string> {
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    const handle = await open(temp, "wx", 0o600);
    try {
      await handle.chmod(0o600).catch(() => undefined);
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  return temp;
}

export async function syncFolder(dir: string): Promise<void> {
  try {
    const handle = await open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
  }
}

async function writeCredentialFile(path: string, value: Record<string, string>): Promise<void> {
  let temp: string | undefined;
  try {
    temp = await writeTempBeside(path, `${JSON.stringify(value, null, 2)}\n`);
    await rename(temp, path);
  } catch {
    if (temp) await rm(temp, { force: true }).catch(() => undefined);
    throw new CredentialFileError("write-failed", path);
  }
  await syncFolder(dirname(path));
}

export const USER_ID_PATTERN = /^(?=.*[A-Za-z0-9])[A-Za-z0-9._@-]+$/;
export const USER_ID_MAX_LENGTH = 64;

export type UserCredentialView = {
  userId: string;
  tenantId?: string;
  role?: string;
  fullAccess: boolean;
  projectIds?: string[];
  grants?: GrantConfig[];
  fingerprint: string;
};

export function fingerprint(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex").slice(0, 8);
}

export function toView(entry: UserApiKeyConfig): UserCredentialView {
  return {
    userId: entry.userId,
    ...(entry.tenantId ? { tenantId: entry.tenantId } : {}),
    ...(entry.role ? { role: entry.role } : {}),
    fullAccess: entry.fullAccess === true,
    ...(entry.projectIds ? { projectIds: entry.projectIds } : {}),
    ...(entry.grants ? { grants: entry.grants } : {}),
    fingerprint: fingerprint(entry.apiKey)
  };
}

export function generateApiKey(): string {
  return randomBytes(32).toString("base64url");
}

export function secretsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export type CredentialStoreOptions = {
  secretId?: string;
  region?: string;
  ttlMs?: number;
  fallback: UserApiKeyConfig[];
};

export class CredentialStore {
  private cached: UserApiKeyConfig[];
  private loadedAt = 0;
  private inFlight: Promise<void> | null = null;
  private lastChange: Promise<unknown> = Promise.resolve();
  private changes = 0;
  private lastError = "";
  private readonly client?: SecretsManagerClient;
  private readonly filePath?: string;

  constructor(private readonly options: CredentialStoreOptions) {
    this.cached = options.fallback ?? [];
    this.filePath = fileSecretPath(options.secretId);
    if (options.secretId && !options.secretId.trim().startsWith(FILE_SECRET_PREFIX)) {
      this.client = new SecretsManagerClient(options.region ? { region: options.region } : {});
    }
  }

  get manageable(): boolean {
    return Boolean(this.filePath || (this.options.secretId && this.client));
  }

  get status(): { manageable: boolean; secretId?: string; ageMs: number | null; lastError: string } {
    return {
      manageable: this.manageable,
      ...(this.options.secretId ? { secretId: this.options.secretId } : {}),
      ageMs: this.loadedAt ? Date.now() - this.loadedAt : null,
      lastError: this.lastError
    };
  }

  async current(): Promise<UserApiKeyConfig[]> {
    if (!this.manageable) return this.cached;
    const ttl = this.options.ttlMs ?? 60_000;
    if (this.loadedAt && Date.now() - this.loadedAt < ttl) return this.cached;
    if (!this.inFlight) {
      this.inFlight = this.refresh().finally(() => {
        this.inFlight = null;
      });
    }
    await this.inFlight;
    return this.cached;
  }

  private async refresh(): Promise<void> {
    const changes = this.changes;
    try {
      const parsed = this.parseKeys(await this.readSecret());
      if (changes !== this.changes) return;
      if (parsed.length === 0 && this.cached.length > 0) {
        throw new Error(`${USER_KEYS_FIELD} parsed to zero credentials; keeping the previous set`);
      }
      this.cached = parsed;
      this.loadedAt = Date.now();
      this.lastError = "";
    } catch (error) {
      if (changes !== this.changes) return;
      this.lastError = (error as Error).message;
      this.loadedAt = Date.now();
    }
  }

  private async readSecret(): Promise<Record<string, string>> {
    if (this.filePath) return readCredentialFile(this.filePath);
    const result = await this.client!.send(new GetSecretValueCommand({ SecretId: this.options.secretId! }), {
      abortSignal: AbortSignal.timeout(SECRETS_MANAGER_TIMEOUT_MS)
    });
    if (!result.SecretString) throw new Error("secret has no SecretString");
    const parsed = JSON.parse(result.SecretString) as Record<string, string>;
    if (!parsed || typeof parsed !== "object") throw new Error("secret is not a JSON object");
    return parsed;
  }

  private parseKeys(secret: Record<string, string>): UserApiKeyConfig[] {
    if (!this.filePath) return parseUserApiKeys(secret[USER_KEYS_FIELD]);
    try {
      return parseUserApiKeys(secret[USER_KEYS_FIELD]);
    } catch {
      throw new CredentialFileError("bad-keys", this.filePath);
    }
  }

  async mutate(
    apply: (entries: UserApiKeyConfig[]) => UserApiKeyConfig[]
  ): Promise<{ entries: UserApiKeyConfig[] }> {
    if (!this.manageable) {
      throw new Error("credential management is not configured: set MEMORY_RUNTIME_SECRET_ID to a secret id or to file:<path>");
    }
    const change = this.lastChange.then(() => this.applyChange(apply));
    this.lastChange = change.catch(() => undefined);
    return change;
  }

  private async applyChange(
    apply: (entries: UserApiKeyConfig[]) => UserApiKeyConfig[]
  ): Promise<{ entries: UserApiKeyConfig[] }> {
    const secret = await this.readSecret();
    const after = apply(this.parseKeys(secret));

    assertNotLockedOut(after);

    const next = { ...secret, [USER_KEYS_FIELD]: JSON.stringify(after) };
    if (this.filePath) {
      await writeCredentialFile(this.filePath, next);
    } else {
      await this.client!.send(
        new PutSecretValueCommand({ SecretId: this.options.secretId!, SecretString: JSON.stringify(next) }),
        { abortSignal: AbortSignal.timeout(SECRETS_MANAGER_TIMEOUT_MS) }
      );
    }
    this.changes += 1;
    this.cached = after;
    this.loadedAt = Date.now();
    this.lastError = "";
    return { entries: after };
  }
}

export function assertNotLockedOut(entries: UserApiKeyConfig[]): void {
  const admins = entries.filter((entry) => entry.fullAccess === true);
  if (admins.length === 0) {
    throw new Error(
      "refusing to apply: this would leave no full-access credential, locking the installation out of its own administration"
    );
  }
}
