import type { Pool, PoolClient } from "pg";
import { findSecretRule } from "./distill";

/** Changes to the client catalog: who may archive a client, and a row in catalog_changes for every edit. */
export type CatalogActor = { userId: string; canRemove: boolean };

export class CatalogRemovalRefusal extends Error {
  constructor() { super("removal_needs_owner"); }
}

export class CatalogEditRefusal extends Error {
  constructor(readonly status: 400 | 403, code: string) { super(code); }
}

/** Whether any of these texts is shaped like a password or a key. */
export function holdsSecret(texts: Array<string | null | undefined>): boolean {
  return texts.some((text) => typeof text === "string" && text !== "" && findSecretRule(text) !== null);
}

type Values = Record<string, unknown>;

/** The recorded fields of a client: the public field name and its column. */
const CLIENT_FIELDS = {
  name: "name", notes: "notes", kind: "kind", stage: "stage", status: "status", domains: "domains", commonRepo: "common_repo"
} as const;

/** Stores the fields that changed, and nothing for a change that changes nothing. Uses the connection of the change itself. */
async function recordClientChange(db: PoolClient, tenantId: string, clientId: string, actorUserId: string,
  before: Values | undefined, after: Values): Promise<void> {
  const oldValues: Values = {};
  const newValues: Values = {};
  for (const [field, column] of Object.entries(CLIENT_FIELDS)) {
    const oldValue = before?.[column] ?? null;
    const newValue = after[column] ?? null;
    if (before && JSON.stringify(oldValue) === JSON.stringify(newValue)) continue;
    if (before) oldValues[field] = oldValue;
    newValues[field] = newValue;
  }
  if (Object.keys(newValues).length === 0) return;
  await db.query(
    `INSERT INTO catalog_changes (tenant_id, kind, item_id, actor_user_id, action, old_values, new_values)
     VALUES ($1, 'client', $2, $3, $4, $5::jsonb, $6::jsonb)`,
    [tenantId, clientId, actorUserId, before ? "edit" : "add", JSON.stringify(oldValues), JSON.stringify(newValues)]
  );
}

/** Locks the client, refuses archiving or restoring to a caller who may not, runs the change and records it, all or nothing. */
export async function catalogMutation<T>(pool: Pool, _kind: "client", tenantId: string, clientId: string, actor: CatalogActor,
  nextStatus: string | undefined, work: (db: PoolClient, before: Values | undefined) => Promise<T>,
  didWrite: (result: T) => boolean = () => true): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const read = "SELECT * FROM clients WHERE tenant_id = $1 AND client_id = $2";
    const before: Values | undefined = (await db.query(`${read} FOR UPDATE`, [tenantId, clientId])).rows[0];
    const status = before?.status ?? null;
    if (!actor.canRemove && nextStatus !== undefined && status !== nextStatus && (status === "archived" || nextStatus === "archived")) {
      throw new CatalogRemovalRefusal();
    }
    const result = await work(db, before);
    const after: Values | undefined = (await db.query(read, [tenantId, clientId])).rows[0];
    if (after && didWrite(result)) await recordClientChange(db, tenantId, clientId, actor.userId, before, after);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    db.release();
  }
}
