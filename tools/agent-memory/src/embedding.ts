import { BedrockRuntimeClient, InvokeModelCommand } from "@aws-sdk/client-bedrock-runtime";
import type { AppConfig } from "./config";

export type EmbedKind = "query" | "document";

export function formatVector(values: number[], expectedDim: number): string {
  if (values.length !== expectedDim) {
    throw new Error(`Embedding dimension mismatch: expected ${expectedDim}, received ${values.length}`);
  }
  for (const value of values) {
    if (!Number.isFinite(value)) {
      throw new Error("Embedding contains a non-finite value");
    }
  }
  return `[${values.join(",")}]`;
}

export interface BedrockSender {
  send(command: InvokeModelCommand, options?: { abortSignal?: AbortSignal }): Promise<{ body?: Uint8Array }>;
}

let makeClient: (region: string) => BedrockSender = (region) => new BedrockRuntimeClient({ region, maxAttempts: 3 });
const clients = new Map<string, BedrockSender>();
function client(region: string): BedrockSender {
  let c = clients.get(region);
  if (!c) {
    c = makeClient(region);
    clients.set(region, c);
  }
  return c;
}

export function setBedrockClientForTests(factory?: (region: string) => BedrockSender): void {
  makeClient = factory ?? ((region) => new BedrockRuntimeClient({ region, maxAttempts: 3 }));
  clients.clear();
}

const COHERE_BATCH = 96;
const COHERE_MAX_CHARS = 2048;
const TITAN_MAX_CHARS = 40_000;
const CALL_TIMEOUT_MS = 15_000;

async function invoke(region: string, modelId: string, body: unknown): Promise<Record<string, unknown>> {
  const response = await client(region).send(
    new InvokeModelCommand({ modelId, contentType: "application/json", accept: "application/json", body: JSON.stringify(body) }),
    { abortSignal: AbortSignal.timeout(CALL_TIMEOUT_MS) }
  );
  return JSON.parse(new TextDecoder().decode(response.body)) as Record<string, unknown>;
}

export async function embedTexts(texts: string[], config: AppConfig, kind: EmbedKind = "document"): Promise<number[][] | undefined> {
  const settings = config.embedding;
  if (!settings) return undefined;
  if (texts.length === 0) return [];
  if (settings.embed) return settings.embed(texts, kind);
  const model = settings.model;
  if (model.includes("titan")) {
    return Promise.all(
      texts.map(async (text) => {
        const body = await invoke(settings.region, model, { inputText: text.slice(0, TITAN_MAX_CHARS) || " ", dimensions: config.embeddingDim, normalize: true });
        if (!Array.isArray(body.embedding)) throw new Error("Bedrock embedding response did not include an embedding");
        return body.embedding as number[];
      })
    );
  }
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += COHERE_BATCH) {
    const chunk = texts.slice(i, i + COHERE_BATCH).map((t) => t.slice(0, COHERE_MAX_CHARS) || " ");
    const request: Record<string, unknown> = { texts: chunk, input_type: kind === "query" ? "search_query" : "search_document", truncate: "END" };
    if (model.includes("embed-v4")) Object.assign(request, { embedding_types: ["float"], output_dimension: config.embeddingDim });
    const body = await invoke(settings.region, model, request);
    const vectors = Array.isArray(body.embeddings) ? body.embeddings : (body.embeddings as { float?: unknown } | undefined)?.float;
    if (!Array.isArray(vectors) || vectors.length !== chunk.length) throw new Error("Bedrock embedding response did not include the embeddings");
    out.push(...(vectors as number[][]));
  }
  return out;
}

export async function embedText(text: string, config: AppConfig): Promise<number[] | undefined> {
  const vectors = await embedTexts([text], config, "document");
  return vectors?.[0];
}

export function embeddingModelName(config: AppConfig): string | undefined {
  return config.embedding?.model;
}

const QUERY_CACHE_MAX = 1000;
const QUERY_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const queryCache = new Map<string, { at: number; value: Promise<number[] | undefined> }>();

export async function embedQuery(text: string, config: AppConfig): Promise<number[] | undefined> {
  if (!config.embedding) return undefined;
  const key = [config.embedding.model, config.embeddingDim, text].join("\u0000");
  const hit = queryCache.get(key);
  if (hit && Date.now() - hit.at < QUERY_CACHE_TTL_MS) {
    queryCache.delete(key);
    queryCache.set(key, hit);
    return hit.value;
  }
  const value = embedTexts([text], config, "query").then((vectors) => {
    const vector = vectors?.[0];
    if (vector && config.embeddingDim && vector.length !== config.embeddingDim) {
      throw new Error(`Embedding dimension mismatch: expected ${config.embeddingDim}, received ${vector.length}`);
    }
    return vector;
  });
  queryCache.set(key, { at: Date.now(), value });
  while (queryCache.size > QUERY_CACHE_MAX) queryCache.delete(queryCache.keys().next().value as string);
  value.catch(() => {
    if (queryCache.get(key)?.value === value) queryCache.delete(key);
  });
  return value;
}

export function clearQueryEmbeddingCache(): void {
  queryCache.clear();
}
