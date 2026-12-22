export const MAX_ANCHORS = 50;
export const MAX_ANCHOR_CHARS = 200;

const TOKEN = /[^\s"'`()<>[\]{},;|=#]+/g;
const FILE = /^(?:[\w.@$-]+[\\/])*[\w@$-][\w.@$-]*\.[a-z][a-z0-9]{1,9}$/i;
const SYMBOL = /`([a-z_$][\w$.:\\/-]{0,199})(?:\(\))?`/gi;

export function normalizeAnchor(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

export function normalizeAnchors(values: readonly string[]): string[] {
  return [...new Set(values.map(normalizeAnchor).filter(Boolean))];
}

export function memoryAnchors(text: string, named: readonly string[] = []): string[] {
  const extra = normalizeAnchors(named).filter((anchor) => anchor.length <= MAX_ANCHOR_CHARS);
  return [...new Set([...extractAnchors(text), ...extra])].slice(0, MAX_ANCHORS);
}

export function extractAnchors(text: string | null | undefined): string[] {
  const found = new Set<string>();
  const add = (value: string) => {
    const anchor = normalizeAnchor(value);
    if (anchor) found.add(anchor);
    return found.size >= MAX_ANCHORS;
  };
  const input = text ?? "";

  for (const match of input.matchAll(TOKEN)) {
    if (match[0].length > MAX_ANCHOR_CHARS) continue;
    let end = match[0].length;
    while (end > 0 && ".:!?".includes(match[0][end - 1])) end--;
    const token = match[0].slice(0, end).replace(/:\d+(?::\d+)?$/, "");
    if (token.includes("://") || !FILE.test(token)) continue;
    if (add(token)) return [...found];
    const name = token.slice(Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\")) + 1);
    if (name !== token && add(name)) return [...found];
  }
  for (const match of input.matchAll(SYMBOL)) {
    if (add(match[1])) break;
  }
  return [...found];
}
