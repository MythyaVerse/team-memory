export const MEMORY_FAILURE = {
  CONFIG_INVALID: "CONFIG_INVALID",
  API_UNREACHABLE: "API_UNREACHABLE",
  AUTH_FAILED: "AUTH_FAILED",
  REQUEST_REJECTED: "REQUEST_REJECTED",
  CLIENT_OUTDATED: "CLIENT_OUTDATED",
  MACHINE_NOT_APPROVED: "MACHINE_NOT_APPROVED",
  REDIRECT_REFUSED: "REDIRECT_REFUSED",
  UNKNOWN: "UNKNOWN"
};

const KIND_PROPERTY = "memoryFailureKind";

export function tagMemoryFailure(error, kind) {
  try {
    if (error && typeof error === "object") error[KIND_PROPERTY] = kind;
  } catch {
  }
  return error;
}

export function memoryConfigError(message) {
  return tagMemoryFailure(new Error(message), MEMORY_FAILURE.CONFIG_INVALID);
}

function taggedKind(error) {
  const kind = error && typeof error === "object" ? error[KIND_PROPERTY] : "";
  return Object.values(MEMORY_FAILURE).includes(kind) ? kind : "";
}

function httpStatus(message) {
  const match = /^HTTP (\d{3})/.exec(message);
  return match ? Number(match[1]) : 0;
}

function machineRefusal(status, message) {
  if (status !== 403 || !/"code"\s*:\s*"MACHINE_NOT_APPROVED"/.test(message)) return null;
  const found = /"status"\s*:\s*"(pending|denied|unknown)"/.exec(message);
  return { machineStatus: found ? found[1] : "unknown" };
}

export function redactSecrets(text, secrets = []) {
  const value = String(text ?? "");
  return (Array.isArray(secrets) ? secrets : [secrets])
    .map((secret) => (typeof secret === "string" ? secret : ""))
    .filter((secret) => secret.length >= 8)
    .reduce((current, secret) => current.split(secret).join("[redacted]"), value);
}

export function httpError(status, bodyText, { redact = [] } = {}) {
  const error = new Error(`HTTP ${status}: ${redactSecrets(bodyText, redact).slice(0, 300)}`);
  if (machineRefusal(status, error.message)) tagMemoryFailure(error, MEMORY_FAILURE.MACHINE_NOT_APPROVED);
  return error;
}

export function machineNotApprovedSentence(machineStatus = "pending") {
  if (machineStatus === "denied") return "An owner denied this machine. Memory is off for it.";
  if (machineStatus === "unknown") return "This machine is not registered with the memory service yet. Memory is off until it is.";
  return "This machine is waiting for an owner's approval. Memory is off until then.";
}

function looksTransient(name, message) {
  if (name === "AbortError" || name === "TimeoutError") return true;
  return /fetch failed|socket hang up|network|ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR/i.test(message);
}

function looksLikeConfig(message) {
  return /is not configured|not initialized for this repo|setup drift detected|refresh project binding|run setup-agent-memory-project|MEMORY_API_URL/i.test(message);
}

function looksLikeRedirectRefusal(message) {
  return /redirect to another server refused|redirect limit reached/i.test(message);
}

export function classifyMemoryFailure(error) {
  const name = String(error?.name || "");
  const message = String(error?.message || error || "");
  const status = httpStatus(message);

  const refusal = machineRefusal(status, message);
  let kind = taggedKind(error);
  if (!kind) {
    if (looksTransient(name, message)) kind = MEMORY_FAILURE.API_UNREACHABLE;
    else if (status === 426) kind = MEMORY_FAILURE.CLIENT_OUTDATED;
    else if (refusal) kind = MEMORY_FAILURE.MACHINE_NOT_APPROVED;
    else if (status === 401 || status === 403) kind = MEMORY_FAILURE.AUTH_FAILED;
    else if (status >= 500) kind = MEMORY_FAILURE.API_UNREACHABLE;
    else if (status >= 400) kind = MEMORY_FAILURE.REQUEST_REJECTED;
    else if (looksLikeRedirectRefusal(message)) kind = MEMORY_FAILURE.REDIRECT_REFUSED;
    else if (looksLikeConfig(message)) kind = MEMORY_FAILURE.CONFIG_INVALID;
    else if (error?.cause && error.cause !== error) return classifyMemoryFailure(error.cause);
    else kind = MEMORY_FAILURE.UNKNOWN;
  }

  return {
    kind,
    status,
    message,
    ...(kind === MEMORY_FAILURE.MACHINE_NOT_APPROVED ? { machineStatus: refusal ? refusal.machineStatus : "unknown" } : {}),
    retryable: kind === MEMORY_FAILURE.API_UNREACHABLE || kind === MEMORY_FAILURE.UNKNOWN,
    queueable: kind !== MEMORY_FAILURE.REQUEST_REJECTED,
    actionable:
      kind === MEMORY_FAILURE.CONFIG_INVALID ||
      kind === MEMORY_FAILURE.AUTH_FAILED ||
      kind === MEMORY_FAILURE.CLIENT_OUTDATED ||
      kind === MEMORY_FAILURE.MACHINE_NOT_APPROVED ||
      kind === MEMORY_FAILURE.REDIRECT_REFUSED,
    hint: kind === MEMORY_FAILURE.MACHINE_NOT_APPROVED
      ? machineNotApprovedSentence(refusal ? refusal.machineStatus : "unknown")
      : hintFor(kind)
  };
}

export function hintFor(kind) {
  switch (kind) {
    case MEMORY_FAILURE.CONFIG_INVALID:
      return "run `agent-memory-doctor` to see which setup surface is wrong";
    case MEMORY_FAILURE.AUTH_FAILED:
      return "check MEMORY_API_KEY in your user-scoped memory.env; the key may be revoked or lack access to this project";
    case MEMORY_FAILURE.API_UNREACHABLE:
      return "the memory API is unreachable; writes are queued and replay automatically";
    case MEMORY_FAILURE.REQUEST_REJECTED:
      return "the API rejected this request; the payload will not succeed on retry";
    case MEMORY_FAILURE.CLIENT_OUTDATED:
      return (
        "this memory client is older than the server's minimum and was refused. " +
        "Upgrade it -- this is safe and expected:  npm i -g <path to your agent-memory-plugin checkout>  " +
        "then run `agent-memory-install`. Queued writes replay automatically afterwards."
      );
    case MEMORY_FAILURE.MACHINE_NOT_APPROVED:
      return machineNotApprovedSentence("pending");
    case MEMORY_FAILURE.REDIRECT_REFUSED:
      return (
        "the memory service answered with a redirect to a different server, and the client refused to send your key there. " +
        "Check MEMORY_API_URL in your user-scoped memory.env (and any proxy or load balancer in front of it). " +
        "Never set MEMORY_API_URL to the server the redirect named unless an owner confirms that address is the memory service's."
      );
    default:
      return "";
  }
}

export function isUnknownTagError(error) {
  const message = String(error?.message || "");
  return httpStatus(message) === 400 && /"code"\s*:\s*"unknown_tag"/.test(message);
}

export async function sendWithTagFallback(send, body) {
  try {
    return await send(body);
  } catch (error) {
    if (!isUnknownTagError(error) || !body || typeof body !== "object" || !Array.isArray(body.tags) || body.tags.length === 0) throw error;
    const { tags: _refused, ...untagged } = body;
    return send(untagged);
  }
}

export function isTransientApiError(error) {
  return classifyMemoryFailure(error).retryable;
}
