import type { Pool } from "pg";

interface Person {
  aliases: string[];
}
const TTL_MS = 5 * 60_000;
const cache = new Map<string, { at: number; people: Person[] }>();
const NOT_A_NAME = new Set(["admin", "bot", "bench", "root", "team", "test", "user", "owner", "agent", "system", "default", "claude", "codex", "cursor"]);

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function aliasesOf(row: { user_id: string | null; display_name: string | null; github_login: string | null }): string[] {
  const out = new Set<string>();
  const add = (v: string | null | undefined) => {
    const s = String(v ?? "").trim().toLowerCase();
    if (s.length >= 3 && s.length <= 64 && !NOT_A_NAME.has(s) && /[a-z]/.test(s)) out.add(s);
  };
  add(row.user_id);
  add(row.github_login);
  add(row.display_name);
  add(String(row.display_name ?? "").trim().split(/\s+/)[0]);
  return [...out];
}

async function peopleOf(pool: Pool, tenantId: string): Promise<Person[]> {
  const hit = cache.get(tenantId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.people;
  const res = await pool.query<{ user_id: string | null; display_name: string | null; github_login: string | null }>(
    "SELECT user_id, display_name, github_login FROM people_profiles WHERE tenant_id = $1 LIMIT 500",
    [tenantId]
  );
  const people = res.rows.map((r) => ({ aliases: aliasesOf(r) })).filter((p) => p.aliases.length > 0);
  cache.set(tenantId, { at: Date.now(), people });
  return people;
}

function namesIn(text: string, alias: string): boolean {
  return new RegExp(`(^|[^a-z0-9_])${escapeRegex(alias)}($|[^a-z0-9_])`).test(text);
}

export async function queryPeoplePattern(pool: Pool, tenantId: string, query: string): Promise<string | null> {
  let people: Person[];
  try {
    people = await peopleOf(pool, tenantId);
  } catch {
    return null;
  }
  const text = query.toLowerCase();
  const names = new Set<string>();
  for (const p of people) if (p.aliases.some((a) => namesIn(text, a))) for (const a of p.aliases) names.add(a);
  if (names.size === 0) return null;
  return `(^|[^[:alnum:]_])(${[...names].map(escapeRegex).join("|")})($|[^[:alnum:]_])`;
}

export function clearPeopleCache(): void {
  cache.clear();
}
