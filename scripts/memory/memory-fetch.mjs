import { MEMORY_FAILURE, tagMemoryFailure } from "./memory-errors.mjs";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;
export const REDIRECT_REFUSED_PREFIX = "redirect to another server refused";

function effectivePort(url) {
  if (url.port) return url.port;
  if (url.protocol === "https:") return "443";
  if (url.protocol === "http:") return "80";
  return "";
}

export function isSameServer(fromUrl, toUrl) {
  let from;
  let to;
  try {
    from = new URL(String(fromUrl));
    to = new URL(String(toUrl));
  } catch {
    return false;
  }
  if (from.hostname !== to.hostname) return false;
  if (from.protocol === to.protocol) return effectivePort(from) === effectivePort(to);
  if (from.protocol === "http:" && to.protocol === "https:") {
    const before = effectivePort(from);
    const after = effectivePort(to);
    return before === after || (before === "80" && after === "443");
  }
  return false;
}

function originOf(href) {
  try {
    return new URL(String(href)).origin;
  } catch {
    return "";
  }
}

function refusedRedirect(target) {
  const error = new Error(`${REDIRECT_REFUSED_PREFIX}: ${originOf(target)}`);
  return tagMemoryFailure(error, MEMORY_FAILURE.REDIRECT_REFUSED);
}

function tooManyRedirects(target) {
  const error = new Error(`redirect limit reached: more than ${MAX_REDIRECTS} redirects (last to ${originOf(target)})`);
  return tagMemoryFailure(error, MEMORY_FAILURE.REDIRECT_REFUSED);
}

function hrefOf(input) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input === "object" && typeof input.url === "string") return input.url;
  return String(input);
}

async function discard(response) {
  try {
    await response.body?.cancel();
  } catch {
  }
}

function withoutBodyHeaders(headers) {
  if (!headers) return headers;
  const next = new Headers(headers);
  next.delete("content-length");
  next.delete("transfer-encoding");
  return next;
}

function requestAfterRedirect(request, status) {
  const method = String(request.method || "GET").toUpperCase();
  const becomesGet = status === 303 || ((status === 301 || status === 302) && method === "POST");
  if (!becomesGet) return request;
  return { ...request, method: method === "HEAD" ? "HEAD" : "GET", body: undefined, headers: withoutBodyHeaders(request.headers) };
}

function addsCredentials(target, next) {
  let current;
  let following;
  try {
    current = new URL(target);
    following = new URL(next);
  } catch {
    return false;
  }
  if (!following.username && !following.password) return false;
  return following.username !== current.username || following.password !== current.password;
}

export async function memoryFetch(url, init = {}) {
  let target = hrefOf(url);
  let request = { ...init };
  let followed = 0;
  for (;;) {
    const response = await fetch(target, { ...request, redirect: "manual" });
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    const location = response.headers.get("location");
    if (!location) return response;
    let next;
    try {
      next = new URL(location, target).href;
    } catch {
      return response;
    }
    if (!isSameServer(target, next) || addsCredentials(target, next)) {
      await discard(response);
      throw refusedRedirect(next);
    }
    if (followed >= MAX_REDIRECTS) {
      await discard(response);
      throw tooManyRedirects(next);
    }
    followed += 1;
    await discard(response);
    request = requestAfterRedirect(request, response.status);
    target = next;
  }
}
