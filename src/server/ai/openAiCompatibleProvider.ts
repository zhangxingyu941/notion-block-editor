import { AiDomainError } from "./aiErrors";
import type {
  AiEmbeddingInput,
  AiEmbeddingResult,
  AiObjectInput,
  AiObjectResult,
  AiProvider,
  AiTextChunk,
  AiTextInput,
  AiUsage,
} from "./aiTypes";

type Fetcher = typeof fetch;
const MAX_MODEL_DISCOVERY_BYTES = 1_000_000;
const MAX_DISCOVERED_MODELS = 500;

export interface OpenAiCompatibleProviderConfig {
  apiKey: string;
  baseUrl: string;
  chatModel?: string;
  embeddingModel?: string;
  requestTimeoutMs: number;
}

interface OpenAiUsage {
  completion_tokens?: unknown;
  prompt_tokens?: unknown;
}

interface OpenAiStreamFrame {
  choices?: Array<{ delta?: { content?: unknown } }>;
  usage?: OpenAiUsage | null;
}

interface RequestScope {
  cleanup(): void;
  externalSignal: AbortSignal;
  signal: AbortSignal;
  timedOut(): boolean;
}

export class OpenAiCompatibleProvider implements AiProvider {
  constructor(
    private readonly config: OpenAiCompatibleProviderConfig,
    private readonly fetcher: Fetcher = fetch,
  ) {}

  async *streamText(
    input: AiTextInput,
    externalSignal: AbortSignal,
  ): AsyncIterable<AiTextChunk> {
    const scope = createRequestScope(externalSignal, this.config.requestTimeoutMs);
    try {
      const response = await this.request("chat/completions", {
        max_tokens: input.maxOutputTokens,
        messages: [
          { content: input.system, role: "system" },
          { content: input.user, role: "user" },
        ],
        model: this.requireChatModel(),
        stream: true,
        stream_options: { include_usage: true },
      }, scope.signal);
      if (!response.body) throw new AiDomainError("provider_unavailable");

      let sawValidFrame = false;
      for await (const payload of parseOpenAiSse(response.body)) {
        if (payload === "[DONE]") {
          if (!sawValidFrame) throw new AiDomainError("provider_unavailable");
          return;
        }
        const frame = parseJson(payload) as OpenAiStreamFrame;
        const usage = normalizeUsage(frame.usage);
        const content = readStreamContent(frame, usage !== undefined);
        sawValidFrame = true;
        if (content || usage) {
          yield {
            text: content ?? "",
            ...(usage ? { usage } : {}),
          };
        }
      }
      throw new AiDomainError("provider_unavailable");
    } catch (error) {
      throw mapProviderError(error, scope);
    } finally {
      scope.cleanup();
    }
  }

  async generateObject<T>(
    input: AiObjectInput<T>,
    externalSignal: AbortSignal,
  ): Promise<AiObjectResult<T>> {
    const scope = createRequestScope(externalSignal, this.config.requestTimeoutMs);
    try {
      const response = await this.request("chat/completions", {
        max_tokens: input.maxOutputTokens,
        messages: [
          { content: input.system, role: "system" },
          { content: input.user, role: "user" },
        ],
        model: this.requireChatModel(),
        response_format: {
          json_schema: {
            name: input.schemaName,
            schema: input.schema,
            strict: true,
          },
          type: "json_schema",
        },
        stream: false,
      }, scope.signal);
      const payload = await readJsonResponse(response);
      const content = readMessageContent(payload);
      let value: T;
      try {
        value = input.validate(JSON.parse(content));
      } catch (error) {
        throw new AiDomainError("invalid_model_output", { cause: error });
      }
      return {
        usage: normalizeUsage(payload.usage) ?? zeroUsage(),
        value,
      };
    } catch (error) {
      throw mapProviderError(error, scope);
    } finally {
      scope.cleanup();
    }
  }

  async embed(
    input: AiEmbeddingInput,
    externalSignal: AbortSignal,
  ): Promise<AiEmbeddingResult> {
    const scope = createRequestScope(externalSignal, this.config.requestTimeoutMs);
    try {
      const response = await this.request("embeddings", {
        input: input.texts,
        model: this.requireEmbeddingModel(),
      }, scope.signal);
      const payload = await readJsonResponse(response);
      const vectors = normalizeEmbeddings(payload.data, input.texts.length);
      return {
        usage: normalizeUsage(payload.usage) ?? zeroUsage(),
        vectors,
      };
    } catch (error) {
      throw mapProviderError(error, scope);
    } finally {
      scope.cleanup();
    }
  }

  async listModels(externalSignal: AbortSignal): Promise<string[]> {
    const scope = createRequestScope(externalSignal, this.config.requestTimeoutMs);
    try {
      const response = await this.fetcher(`${this.config.baseUrl}/models`, {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${this.config.apiKey}`,
        },
        method: "GET",
        redirect: "error",
        signal: scope.signal,
      });
      if (response.status === 401 || response.status === 403) {
        throw new AiDomainError("provider_authentication_failed");
      }
      if (!response.ok) throw new AiDomainError("provider_unavailable");
      const payload = await readJsonResponse(response, MAX_MODEL_DISCOVERY_BYTES);
      return normalizeModelIds(payload.data, MAX_DISCOVERED_MODELS);
    } catch (error) {
      throw mapProviderError(error, scope);
    } finally {
      scope.cleanup();
    }
  }

  private async request(
    path: string,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ) {
    const response = await this.fetcher(`${this.config.baseUrl}/${path}`, {
      body: JSON.stringify(body),
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${this.config.apiKey}`,
        "Content-Type": "application/json",
      },
      method: "POST",
      signal,
    });
    if (!response.ok) throw new AiDomainError("provider_unavailable");
    return response;
  }

  private requireChatModel() {
    if (!this.config.chatModel) throw new AiDomainError("provider_unavailable");
    return this.config.chatModel;
  }

  private requireEmbeddingModel() {
    if (!this.config.embeddingModel) throw new AiDomainError("provider_unavailable");
    return this.config.embeddingModel;
  }
}

async function* parseOpenAiSse(
  body: ReadableStream<Uint8Array>,
): AsyncIterable<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      buffer = buffer.replace(/\r\n/g, "\n");
      let separator = buffer.indexOf("\n\n");
      while (separator >= 0) {
        const frame = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        const data = readSseData(frame);
        if (data !== null) yield data;
        separator = buffer.indexOf("\n\n");
      }
      if (done) break;
    }
    const finalData = readSseData(buffer.trim());
    if (finalData !== null) yield finalData;
  } finally {
    reader.releaseLock();
  }
}

function readSseData(frame: string) {
  const lines = frame
    .split("\n")
    .filter((line) => line === "data:" || line.startsWith("data: "))
    .map((line) => line.slice(5).replace(/^ /, ""));
  return lines.length === 0 ? null : lines.join("\n");
}

async function readJsonResponse(response: Response, maxBytes?: number) {
  const contentLength = response.headers.get("content-length");
  if (maxBytes !== undefined && contentLength !== null) {
    const length = Number(contentLength);
    if (!Number.isSafeInteger(length) || length < 0 || length > maxBytes) {
      throw new AiDomainError("provider_protocol_error");
    }
  }

  let value: unknown;
  try {
    const text = await response.text();
    if (maxBytes !== undefined && Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new AiDomainError("provider_protocol_error");
    }
    value = JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof AiDomainError) throw error;
    throw new AiDomainError("provider_unavailable", { cause: error });
  }
  if (!value || typeof value !== "object") {
    throw new AiDomainError("provider_unavailable");
  }
  return value as Record<string, unknown>;
}

function readMessageContent(payload: Record<string, unknown>) {
  const choices = payload.choices;
  if (!Array.isArray(choices)) throw new AiDomainError("invalid_model_output");
  const first = choices[0] as { message?: { content?: unknown } } | undefined;
  const content = first?.message?.content;
  if (typeof content !== "string") throw new AiDomainError("invalid_model_output");
  return content;
}

function readStreamContent(frame: OpenAiStreamFrame, hasUsage: boolean) {
  if (hasUsage) {
    if (!Array.isArray(frame.choices) || frame.choices.length !== 0) {
      throw new AiDomainError("provider_unavailable");
    }
    return "";
  }
  if (!Array.isArray(frame.choices) || frame.choices.length === 0) {
    throw new AiDomainError("provider_unavailable");
  }
  const first = frame.choices[0];
  if (!first || !first.delta || typeof first.delta !== "object") {
    throw new AiDomainError("provider_unavailable");
  }
  const content = first.delta.content;
  if (content !== undefined && typeof content !== "string") {
    throw new AiDomainError("provider_unavailable");
  }
  return content ?? "";
}

function normalizeUsage(value: unknown): AiUsage | undefined {
  if (value === undefined || value === null) return undefined;
  if (!value || typeof value !== "object") {
    throw new AiDomainError("provider_unavailable");
  }
  const usage = value as OpenAiUsage;
  return {
    inputTokens: readTokenCount(usage.prompt_tokens),
    outputTokens: readTokenCount(usage.completion_tokens ?? 0),
  };
}

function readTokenCount(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new AiDomainError("provider_unavailable");
  }
  return value;
}

function normalizeEmbeddings(value: unknown, expectedCount: number) {
  if (!Array.isArray(value) || value.length !== expectedCount) {
    throw new AiDomainError("provider_unavailable");
  }
  const rows = value.map((item) => {
    if (!item || typeof item !== "object") {
      throw new AiDomainError("provider_unavailable");
    }
    const row = item as { embedding?: unknown; index?: unknown };
    if (!Number.isSafeInteger(row.index) || !Array.isArray(row.embedding)) {
      throw new AiDomainError("provider_unavailable");
    }
    const embedding = row.embedding.map((component) => {
      if (typeof component !== "number" || !Number.isFinite(component)) {
        throw new AiDomainError("provider_unavailable");
      }
      return component;
    });
    if (embedding.length === 0) throw new AiDomainError("provider_unavailable");
    return { embedding, index: row.index as number };
  }).sort((left, right) => left.index - right.index);
  const dimensions = rows[0]?.embedding.length;
  if (rows.some((row, index) => row.index !== index || row.embedding.length !== dimensions)) {
    throw new AiDomainError("provider_unavailable");
  }
  return rows.map((row) => row.embedding);
}

function normalizeModelIds(value: unknown, limit: number) {
  if (!Array.isArray(value)) throw new AiDomainError("provider_unavailable");
  const modelIds = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const id = (item as { id?: unknown }).id;
    if (typeof id === "string" && id.trim()) {
      modelIds.add(id.trim());
      if (modelIds.size > limit) throw new AiDomainError("provider_protocol_error");
    }
  }
  if (modelIds.size === 0) throw new AiDomainError("provider_protocol_error");
  return [...modelIds].sort((left, right) => left.localeCompare(right));
}

function parseJson(value: string) {
  try {
    return JSON.parse(value) as unknown;
  } catch (error) {
    throw new AiDomainError("provider_unavailable", { cause: error });
  }
}

function createRequestScope(
  externalSignal: AbortSignal,
  timeoutMs: number,
): RequestScope {
  const controller = new AbortController();
  let timeoutReached = false;
  const abortFromExternal = () => controller.abort(externalSignal.reason);
  if (externalSignal.aborted) abortFromExternal();
  else externalSignal.addEventListener("abort", abortFromExternal, { once: true });
  const timeout = setTimeout(() => {
    timeoutReached = true;
    controller.abort(new DOMException("AI provider timeout", "TimeoutError"));
  }, timeoutMs);
  return {
    cleanup() {
      clearTimeout(timeout);
      externalSignal.removeEventListener("abort", abortFromExternal);
    },
    externalSignal,
    signal: controller.signal,
    timedOut: () => timeoutReached,
  };
}

function mapProviderError(error: unknown, scope: RequestScope): unknown {
  if (scope.externalSignal.aborted) {
    return scope.externalSignal.reason
      ?? new DOMException("The operation was aborted", "AbortError");
  }
  if (scope.timedOut()) return new AiDomainError("provider_timeout");
  if (error instanceof AiDomainError) return error;
  return new AiDomainError("provider_unavailable", { cause: error });
}

function zeroUsage(): AiUsage {
  return { inputTokens: 0, outputTokens: 0 };
}
