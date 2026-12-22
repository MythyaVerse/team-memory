import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { CatalogEditRefusal, CatalogRemovalRefusal } from "./catalog-changes";

export async function inTransaction<T>(pool: Pool, work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const result = await work(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}

export const CLIENT_KINDS = ["client", "partner", "internal", "personal"] as const;

export type ClientKind = (typeof CLIENT_KINDS)[number];

export const CLIENT_STAGES = ["lead", "proposal", "live", "maintenance", "completed", "not-converted"] as const;

export type ClientStage = (typeof CLIENT_STAGES)[number];

export class ProductInputError extends Error {}

export function catalogRefusalOf(error: unknown): { status: number; body: { error: string }; } | null {
  if (error instanceof CatalogEditRefusal) return { status: error.status, body: { error: error.message } };
  if (error instanceof CatalogRemovalRefusal) return { status: 403, body: { error: "removal_needs_request" } };
  if (error instanceof ProductInputError) return { status: 400, body: { error: error.message } };
  return null;
}

export const NAME_FOLD = (value: string) => `regexp_replace(lower(${value}), '\\s', '', 'g')`;

export const RESERVED_CLIENT_IDS: readonly string[] = ["internal"];

export function assertClientIdFree(clientId: string): void {
  if (RESERVED_CLIENT_IDS.includes(clientId)) throw new ProductInputError("That client id is reserved; use a different name");
}

export function productTenant(tenantId: string | undefined): string {
  return tenantId?.trim().toLowerCase() || "default";
}

export class AssistantRateError extends Error {
  constructor(readonly retryAfterSeconds: number) { super("Too many requests in the last hour"); }
}

export type HourlyKind = { action: string; limit: number; lock: string };

export async function reserveHourly(pool: Pool, tenantId: string, userId: string, kind: HourlyKind): Promise<void> {
  const tenant = productTenant(tenantId);
  let wait: number | null = null;
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${kind.lock}:${tenant}:${userId}`]);
    const recent = kind.limit <= 0 ? { rows: [] as { wait: number }[] } : await db.query<{ wait: number }>(
      `SELECT greatest(1, ceil(extract(epoch FROM (created_at + interval '1 hour' - now()))))::int AS wait
         FROM memory_access_log
        WHERE tenant_id = $1 AND user_id = $2 AND project_id = '_admin' AND operation = 'admin' AND query = $3
          AND created_at > now() - interval '1 hour'
        ORDER BY created_at DESC LIMIT ${Math.trunc(kind.limit)}`,
      [tenant, userId, kind.action]
    );
    if (kind.limit > 0 && recent.rows.length >= kind.limit) wait = recent.rows[kind.limit - 1].wait;
    else {
      await db.query(
        `INSERT INTO memory_access_log (tenant_id, user_id, project_id, operation, query, metadata)
         VALUES ($1, $2, '_admin', 'admin', $3::text, jsonb_build_object('action', $3::text))`,
        [tenant, userId, kind.action]
      );
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
  if (wait !== null) throw new AssistantRateError(wait);
}

export const CLIENT_EDIT_REFUSAL = { status: 403, body: { error: "Client edits need the admin key, a full-access credential or an owner" } } as const;

export function clientPatchAudit(clientId: string, body: { name?: string; kind?: string; stage?: string | null; domains?: unknown; commonRepo?: string | null }): { action: string; target: string } {
  if (body.domains !== undefined) return { action: "client-domains-set", target: clientId };
  return {
    action: `update-client:${clientId}`,
    target: body.commonRepo !== undefined ? "common-repo" : body.name ?? (body.kind ? "kind" : body.stage !== undefined ? "stage" : "notes")
  };
}

const PLAIN_VERSION = /^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/;

export function plainVersion(value: unknown): string | null {
  return typeof value === "string" && PLAIN_VERSION.test(value) ? value : null;
}

export function isRealDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (year < 1) return false;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

const CONTROL_BUT_LINES = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

export function storableText(text: string, keepLines = false): string {
  const stripped = keepLines ? text.replace(CONTROL_BUT_LINES, "") : text.replace(CONTROL, " ");
  return (stripped as string & { toWellFormed(): string }).toWellFormed();
}

export function withoutFormatCharacters(text: string): string {
  return text.replace(/\p{Cf}/gu, "");
}

const hostname = z.string().trim().toLowerCase().max(253).refine(
  (value) => value.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)),
  { message: "Invalid domain" }
);

export const clientDomainsSchema = z.array(hostname).max(20).transform((values) => [...new Set(values)]);

export class RegistryInputError extends Error {}

const REPO_NAME_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

export function checkRepoName(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value === "string" && value.length <= 140 && REPO_NAME_RE.test(value)) return value;
  throw new RegistryInputError("a repo must be owner/name");
}
