export const SECRET_KEY = /api[_-]?key|token|secret|passw(?:or)?d|private[_-]?key|access[_-]?key|credential|authorization|auth(?!or)/i;
const KEY_AND_SEPARATOR = /(?<![\w.-])([\w.-]+)(\\?["']|)(\s*[:=]\s*)/g;
const VALUE = /\\"(?:(?!\\")[^])*\\"|"[^"]*"|'[^']*'|[^\s,;]+/y;
const AUTHORIZATION_KEY = /^(?:proxy-)?authorization$/i;
const CREDENTIAL = /[ \t]+[^\s,;"']+/y;
const LEFTOVER_ASSIGNMENT = new RegExp(`(?:${SECRET_KEY.source})\\W{0,8}[:=]\\s*(?!\\s|(?:bearer\\s+)?\\[REDACTED|$)`, "i");
export const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
export const PRIVATE_KEY_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;

function redactPrivateKeys(text) {
  let out = "";
  let from = 0;
  PRIVATE_KEY_BEGIN.lastIndex = 0;
  for (let begin = PRIVATE_KEY_BEGIN.exec(text); begin; begin = PRIVATE_KEY_BEGIN.exec(text)) {
    PRIVATE_KEY_END.lastIndex = PRIVATE_KEY_BEGIN.lastIndex;
    const end = PRIVATE_KEY_END.exec(text);
    out += `${text.slice(from, begin.index)}[REDACTED_PRIVATE_KEY]`;
    from = end ? PRIVATE_KEY_END.lastIndex : text.length;
    PRIVATE_KEY_BEGIN.lastIndex = from;
  }
  return out + text.slice(from);
}

const PRIVATE_KEY_MARK = new RegExp(`${PRIVATE_KEY_BEGIN.source}|${PRIVATE_KEY_END.source}`, "g");

export function redactKeyBlocks(text) {
  const source = String(text ?? "");
  let out = "";
  let from = 0;
  let inside = false;
  PRIVATE_KEY_MARK.lastIndex = 0;
  for (let found = PRIVATE_KEY_MARK.exec(source); found; found = PRIVATE_KEY_MARK.exec(source)) {
    const isBegin = found[0].startsWith("-----BEGIN");
    if (inside) {
      if (!isBegin) {
        inside = false;
        from = PRIVATE_KEY_MARK.lastIndex;
      }
    } else if (isBegin) {
      out += `${source.slice(from, found.index)}[REDACTED_PRIVATE_KEY]`;
      inside = true;
    } else {
      const lineEnd = source.indexOf("\n", PRIVATE_KEY_MARK.lastIndex);
      from = lineEnd === -1 ? source.length : lineEnd;
      PRIVATE_KEY_MARK.lastIndex = from;
    }
  }
  return inside ? out : out + source.slice(from);
}

function redactAssignments(text) {
  let out = "";
  let from = 0;
  KEY_AND_SEPARATOR.lastIndex = 0;
  for (let found = KEY_AND_SEPARATOR.exec(text); found; found = KEY_AND_SEPARATOR.exec(text)) {
    if (!SECRET_KEY.test(found[1])) continue;
    VALUE.lastIndex = KEY_AND_SEPARATOR.lastIndex;
    const value = VALUE.exec(text);
    if (!value || value[0].startsWith("[REDACTED")) continue;
    let end = VALUE.lastIndex;
    if (AUTHORIZATION_KEY.test(found[1])) {
      CREDENTIAL.lastIndex = end;
      const credential = /^["']/.test(value[0]) ? null : CREDENTIAL.exec(text);
      if (credential?.[0].trimStart().startsWith("[REDACTED")) continue;
      if (credential) end = CREDENTIAL.lastIndex;
    } else if (/^bearer$/i.test(value[0])) continue;
    out += `${text.slice(from, found.index)}${found[1]}${found[2]}${found[3].trim()}[REDACTED]`;
    from = KEY_AND_SEPARATOR.lastIndex = end;
  }
  return out + text.slice(from);
}

export const hasSecretKeyLeft = (text) => LEFTOVER_ASSIGNMENT.test(text);

const KEY_BODY_LINES = /^[A-Za-z0-9+/=]{40,80}(?:\r?\n[A-Za-z0-9+/=]{40,80}){2,}$/gm;

const VENDOR_TOKEN = /(?:sk-proj-|sk-ant-|(?:glpat|xox[abpors])[-_]|github_pat_)[A-Za-z0-9_=-]{8,}|(?<![A-Za-z0-9])(?:(?:sk|rk)[-_]|gh[pousr]_)[A-Za-z0-9_=-]{16,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g;

const URL_USERINFO = /\b([a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@]{0,256}:)[^\s@/]{1,256}@/gi;

export function redactSecrets(text) {
  if (!text) return "";
  return redactAssignments(
    redactPrivateKeys(String(text))
      .replace(KEY_BODY_LINES, "[REDACTED_PRIVATE_KEY]")
      .replace(VENDOR_TOKEN, "[REDACTED_TOKEN]")
      .replace(/(?<![\w-])eyJ[\w-]{20,}\.[\w-]{20,}\.[\w-]{10,}/g, "[REDACTED_JWT]")
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer [REDACTED]")
      .replace(URL_USERINFO, "$1[REDACTED]@")
  );
}
