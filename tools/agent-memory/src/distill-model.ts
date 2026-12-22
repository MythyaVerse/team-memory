import { BedrockRuntimeClient, InvokeModelCommand } from "@aws-sdk/client-bedrock-runtime";
import type { AppConfig } from "./config";
import { createOpenAIChatModel } from "./openai-provider";

export interface DistillModel {
  complete(system: string, user: string, maxTokens: number, options?: { timeoutMs?: number; retry?: boolean }): Promise<string>;
}

const CALL_TIMEOUT_MS = 20_000;

export function createGeminiModel(options: {
  apiKey: string;
  model: string;
  baseUrl?: string;
  fetch?: typeof fetch;
}): DistillModel {
  const request = options.fetch ?? fetch;
  const base = (options.baseUrl ?? "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
  const url = `${base}/v1beta/models/${encodeURIComponent(options.model)}:generateContent`;
  return {
    async complete(system, user, maxTokens, callOptions) {
      const emptyMaxTokens = new Error("gemini_empty_max_tokens");
      try {
        const signal = AbortSignal.timeout(callOptions?.timeoutMs ?? CALL_TIMEOUT_MS);
        for (let attempt = 0; attempt < 2; attempt++) {
          const response = await request(url, {
            method: "POST",
            redirect: "error",
            headers: { "content-type": "application/json", "x-goog-api-key": options.apiKey },
            signal,
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: system }] },
              contents: [{ role: "user", parts: [{ text: user }] }],
              generationConfig: {
                responseMimeType: "application/json", maxOutputTokens: Math.max(maxTokens, 1024),
                thinkingConfig: { thinkingLevel: "low" }
              }
            })
          });
          if (!response.ok) {
            await response.body?.cancel();
            if (callOptions?.retry !== false && attempt === 0 && (response.status === 429 || (response.status >= 500 && response.status < 600))) continue;
            throw new Error("gemini_request_failed");
          }
          const answer = await response.json() as {
            candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string }> } }>
          };
          const candidate = answer.candidates?.[0];
          const text = candidate?.content?.parts?.map((part) => part.text ?? "").join("");
          if (!text?.trim()) {
            if (candidate?.finishReason === "MAX_TOKENS") throw emptyMaxTokens;
            throw new Error("gemini_request_failed");
          }
          return text;
        }
      } catch (error) {
        if (error === emptyMaxTokens) throw emptyMaxTokens;
        throw new Error("gemini_request_failed");
      }
      throw new Error("gemini_request_failed");
    }
  };
}

export function createDistillModel(settings: AppConfig["distill"]): DistillModel | undefined {
  if (settings?.provider === "openai") {
    if (!settings.openai || !settings.model) return undefined;
    return createOpenAIChatModel(settings.openai, settings.model);
  }
  if (settings?.provider !== "bedrock") return undefined;
  const client = new BedrockRuntimeClient(settings.endpoint ? { endpoint: settings.endpoint } : {});
  return {
    async complete(system, user, maxTokens, callOptions) {
      const response = await client.send(
        new InvokeModelCommand({
          modelId: settings.model,
          contentType: "application/json",
          accept: "application/json",
          body: JSON.stringify({
            anthropic_version: "bedrock-2023-05-31",
            max_tokens: maxTokens,
            system,
            messages: [{ role: "user", content: user }]
          })
        }),
        { abortSignal: AbortSignal.timeout(callOptions?.timeoutMs ?? CALL_TIMEOUT_MS) }
      );
      const answer = JSON.parse(Buffer.from(response.body).toString("utf8")) as { content?: Array<{ type?: string; text?: string }> };
      return (answer.content ?? []).map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
    }
  };
}
