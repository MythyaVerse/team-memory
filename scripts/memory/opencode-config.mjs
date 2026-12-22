#!/usr/bin/env node
import { existsSync as defaultExistsSync } from "node:fs";
import { join } from "node:path";

function isEscaped(text, i) {
  let backslashes = 0;
  for (let j = i - 1; j >= 0 && text[j] === "\\"; j -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

export function stripComments(text) {
  let out = "";
  let inString = false;
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    if (inLine) {
      if (char === "\n") {
        inLine = false;
        out += char;
      }
      continue;
    }
    if (inBlock) {
      if (char === "*" && next === "/") {
        inBlock = false;
        i += 1;
      }
      continue;
    }
    if (inString) {
      out += char;
      if (char === '"' && !isEscaped(text, i)) inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === "/" && next === "/") {
      inLine = true;
      i += 1;
      continue;
    }
    if (char === "/" && next === "*") {
      inBlock = true;
      i += 1;
      continue;
    }
    out += char;
  }
  return out;
}

export function stripTrailingCommas(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inString) {
      out += char;
      if (char === '"' && !isEscaped(text, i)) inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j += 1;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += char;
  }
  return out;
}

export function parseJsonc(text) {
  try {
    return JSON.parse(stripTrailingCommas(stripComments(String(text ?? ""))));
  } catch {
    return null;
  }
}

export function isPlainJson(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export function opencodeConfigCandidates({ home, env = process.env } = {}) {
  const candidates = [];
  const explicit = String(env.OPENCODE_CONFIG_DIR || "").trim();
  if (explicit) candidates.push({ path: join(explicit, "opencode.json"), label: "OPENCODE_CONFIG_DIR" });
  if (home) candidates.push({ path: join(home, ".config", "opencode", "opencode.json"), label: "user config" });
  return candidates;
}

export function findOpencodeConfig({ home, env = process.env, existsSync = defaultExistsSync } = {}) {
  for (const candidate of opencodeConfigCandidates({ home, env })) {
    if (existsSync(candidate.path)) return candidate;
  }
  return null;
}
