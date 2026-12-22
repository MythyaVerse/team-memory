import type { DistillModel } from "./distill-model";

export const OPENAI_BASE_URL = "MEMORY_OPENAI_BASE_URL";
export const OPENAI_API_KEY = "MEMORY_OPENAI_API_KEY";
export const OPENAI_EMBEDDING_MODEL = "MEMORY_OPENAI_EMBEDDING_MODEL";
export const OPENAI_CHAT_MODEL = "MEMORY_OPENAI_CHAT_MODEL";

export interface OpenAIConfig {
  baseUrl: string;
  apiKey?: string;
  embeddingModel?: string;
  chatModel?: string;
}

const CALL_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const EMBED_BATCH = 128;
const MAX_EMBED_BYTES = 8_000;
const MAX_EMBED_REQUEST_BYTES = 200_000;

const trim = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

export function openaiEnvNames(env: Record<string, string | undefined> = process.env): string[] {
  return [OPENAI_BASE_URL, OPENAI_API_KEY, OPENAI_EMBEDDING_MODEL, OPENAI_CHAT_MODEL].filter((name) => trim(env[name]) !== undefined);
}

export function openaiFromEnv(env: Record<string, string | undefined> = process.env): OpenAIConfig | undefined {
  const baseUrl = trim(env[OPENAI_BASE_URL]);
  const embeddingModel = trim(env[OPENAI_EMBEDDING_MODEL]);
  const chatModel = trim(env[OPENAI_CHAT_MODEL]);
  const apiKey = trim(env[OPENAI_API_KEY]);
  if (!baseUrl && !embeddingModel && !chatModel) return undefined;
  if (!baseUrl) {
    const models = [embeddingModel ? OPENAI_EMBEDDING_MODEL : undefined, chatModel ? OPENAI_CHAT_MODEL : undefined]
      .filter((name): name is string => name !== undefined);
    throw new Error(`${models.join(" and ")} needs ${OPENAI_BASE_URL}, for example http://localhost:11434/v1`);
  }
  const base = parseBaseUrl(baseUrl);
  if (!embeddingModel && !chatModel) {
    throw new Error(`${OPENAI_BASE_URL} needs ${OPENAI_EMBEDDING_MODEL} or ${OPENAI_CHAT_MODEL}`);
  }
  return {
    baseUrl: base,
    ...(apiKey ? { apiKey } : {}),
    ...(embeddingModel ? { embeddingModel } : {}),
    ...(chatModel ? { chatModel } : {})
  };
}

function parseBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${OPENAI_BASE_URL} must be an http or https URL, for example http://localhost:11434/v1`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${OPENAI_BASE_URL} must be an http or https URL, for example http://localhost:11434/v1`);
  }
  if (url.username || url.password) {
    throw new Error(`${OPENAI_BASE_URL} must not carry a user name or password; put the key in ${OPENAI_API_KEY}`);
  }
  if (url.search || url.hash) {
    throw new Error(`${OPENAI_BASE_URL} must not carry a query string or a fragment, for example http://localhost:11434/v1`);
  }
  return value.replace(/\/+$/, "");
}

export class OpenAIRequestError extends Error {
  readonly $metadata: { httpStatusCode?: number };

  constructor(code: string, status?: number) {
    super(status === undefined ? code : `${code} (HTTP ${status})`);
    this.name = "OpenAIRequestError";
    this.$metadata = status === undefined ? {} : { httpStatusCode: status };
  }
}

async function readBody(response: Response): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new OpenAIRequestError("openai_response_too_large", response.status);
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new OpenAIRequestError("openai_response_too_large", response.status);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof OpenAIRequestError) throw error;
    throw new OpenAIRequestError("openai_response_failed", response.status);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function postJson(url: string, settings: OpenAIConfig, body: unknown, signal: AbortSignal): Promise<unknown> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  if (settings.apiKey) headers.authorization = `Bearer ${settings.apiKey}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers,
      body: JSON.stringify(body),
      signal
    });
  } catch {
    throw new OpenAIRequestError("openai_request_failed");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new OpenAIRequestError("openai_request_failed", response.status);
  }
  const text = await readBody(response);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new OpenAIRequestError("openai_response_not_json", response.status);
  }
}

export function createOpenAIEmbedder(
  settings: OpenAIConfig,
  model: string
): (texts: string[], kind: "query" | "document") => Promise<number[][]> {
  if (!model) throw new Error(`${OPENAI_EMBEDDING_MODEL} must name a model`);
  const url = `${settings.baseUrl}/embeddings`;
  return async (texts: string[]): Promise<number[][]> => {
    const out: number[][] = [];
    for (const batch of embedBatches(texts)) {
      const reply = await postJson(url, settings, { model, input: batch }, AbortSignal.timeout(CALL_TIMEOUT_MS)) as {
        data?: Array<{ index?: unknown; embedding?: unknown }>;
      };
      const data = Array.isArray(reply?.data) ? reply.data : [];
      if (data.length !== batch.length) throw new OpenAIRequestError("openai_embedding_count");
      const vectors: number[][] = new Array(batch.length);
      data.forEach((entry, position) => {
        const index = typeof entry?.index === "number" && Number.isInteger(entry.index) && entry.index >= 0 && entry.index < batch.length
          ? entry.index
          : position;
        const embedding = entry?.embedding;
        if (!Array.isArray(embedding) || embedding.some((value) => typeof value !== "number")) {
          throw new OpenAIRequestError("openai_embedding_shape");
        }
        if (vectors[index]) throw new OpenAIRequestError("openai_embedding_index");
        vectors[index] = embedding as number[];
      });
      for (const vector of vectors) if (!vector) throw new OpenAIRequestError("openai_embedding_count");
      out.push(...vectors);
    }
    return out;
  };
}

function cutForEmbedding(text: string): { start: string; bytes: number } {
  let bytes = 0;
  let end = 0;
  while (end < text.length) {
    const point = text.codePointAt(end) as number;
    const size = point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
    if (bytes + size > MAX_EMBED_BYTES) break;
    bytes += size;
    end += size === 4 ? 2 : 1;
  }
  return { start: text.slice(0, end), bytes };
}

function embedBatches(texts: string[]): string[][] {
  const batches: string[][] = [];
  let batch: string[] = [];
  let total = 0;
  for (const text of texts) {
    const { start, bytes } = cutForEmbedding(text);
    if (batch.length && (batch.length >= EMBED_BATCH || total + bytes > MAX_EMBED_REQUEST_BYTES)) {
      batches.push(batch);
      batch = [];
      total = 0;
    }
    batch.push(start);
    total += bytes;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

export function createOpenAIChatModel(settings: OpenAIConfig, model: string): DistillModel {
  if (!model) throw new Error(`${OPENAI_CHAT_MODEL} must name a model`);
  const url = `${settings.baseUrl}/chat/completions`;
  return {
    async complete(system, user, maxTokens, options) {
      const messages = [{ role: "system", content: system }, { role: "user", content: user }];
      const signal = AbortSignal.timeout(options?.timeoutMs ?? CALL_TIMEOUT_MS);
      let reply: { choices?: Array<{ message?: { content?: unknown } }> };
      try {
        reply = await postJson(url, settings, { model, messages, max_completion_tokens: maxTokens }, signal) as typeof reply;
      } catch (error) {
        const status = error instanceof OpenAIRequestError ? error.$metadata.httpStatusCode : undefined;
        if (status !== 400 && status !== 422) throw error;
        reply = await postJson(url, settings, { model, messages, max_tokens: maxTokens }, signal) as typeof reply;
      }
      const content = reply?.choices?.[0]?.message?.content;
      if (typeof content !== "string") throw new OpenAIRequestError("openai_chat_no_choices");
      return content;
    }
  };
}
