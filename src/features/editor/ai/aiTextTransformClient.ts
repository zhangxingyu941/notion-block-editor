import { ApiRequestError, requestJson } from "../persistence/apiClient";

export const AI_TEXT_TRANSFORM_OPERATIONS = [
  "rewrite",
  "shorten",
  "expand",
  "summarize",
  "translate",
] as const;

export type AiTextTransformOperation = typeof AI_TEXT_TRANSFORM_OPERATIONS[number];

export interface AiTextTransformRequest {
  blockId: string;
  documentId: string;
  documentRevision: number;
  operation: AiTextTransformOperation;
  selection: {
    endCodePoint: number;
    startCodePoint: number;
    textHash: string;
  };
  targetLanguage?: "en" | "zh-Hans" | "ja" | "ko" | "fr" | "de" | "es";
  workspaceId: string;
}

export type AiTextTransformEvent =
  | { operation: AiTextTransformOperation; runId: string; type: "run" }
  | { text: string; type: "delta" }
  | { text: string; type: "result" }
  | { type: "usage"; usage: { inputTokens: number; outputTokens: number } }
  | { type: "done" }
  | { code: string; retryable: boolean; type: "error" };

export interface AiCapabilities {
  enabled: boolean;
  limits: { maxInputChars: number; maxOutputTokens: number };
  operations: AiTextTransformOperation[];
  quota: { dailyTokens: number; remainingTokens: number };
}

interface AiTextTransformClientOptions {
  createIdempotencyKey?: () => string;
  fetcher?: typeof fetch;
}

export function createAiTextTransformClient(options: AiTextTransformClientOptions = {}) {
  const fetcher = options.fetcher ?? fetch;
  const createIdempotencyKey = options.createIdempotencyKey ?? defaultIdempotencyKey;

  return {
    cancel(runId: string) {
      return requestJson<{ runId: string; status: string }>(
        `/api/ai/runs/${encodeURIComponent(runId)}`,
        { headers: { Accept: "application/json" }, method: "DELETE" },
      );
    },

    capabilities() {
      return requestJson<AiCapabilities>("/api/ai/capabilities", {
        headers: { Accept: "application/json" },
        method: "GET",
      });
    },

    transform(request: AiTextTransformRequest, signal?: AbortSignal) {
      return streamTransform(fetcher, request, createIdempotencyKey(), signal);
    },
  };
}

async function* streamTransform(
  fetcher: typeof fetch,
  request: AiTextTransformRequest,
  idempotencyKey: string,
  signal?: AbortSignal,
): AsyncIterable<AiTextTransformEvent> {
  let response: Response;
  try {
    response = await fetcher(
      `/api/workspaces/${encodeURIComponent(request.workspaceId)}/ai/transform`,
      {
        body: JSON.stringify({
          blockId: request.blockId,
          documentId: request.documentId,
          documentRevision: request.documentRevision,
          operation: request.operation,
          selection: request.selection,
          ...(request.targetLanguage === undefined ? {} : { targetLanguage: request.targetLanguage }),
        }),
        headers: {
          Accept: "text/event-stream",
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        method: "POST",
        signal,
      },
    );
  } catch {
    throw new ApiRequestError("AI request failed", "service_unavailable");
  }

  if (!response.ok) throw await readApiError(response);
  if (!response.headers.get("content-type")?.startsWith("text/event-stream") || !response.body) {
    throw new ApiRequestError("AI service returned an invalid response", "invalid_model_output", undefined, response.status);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let state: StreamState = { hasResult: false, hasRun: false, hasUsage: false, terminal: false };

  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    const parsed = takeFrames(buffer);
    buffer = parsed.rest;
    for (const frame of parsed.frames) {
      const event = parseEvent(frame);
      state = verifySequence(state, event);
      yield event;
    }
  }

  buffer += decoder.decode();
  const parsed = takeFrames(buffer);
  if (parsed.rest.trim()) throw invalidStreamError();
  for (const frame of parsed.frames) {
    const event = parseEvent(frame);
    state = verifySequence(state, event);
    yield event;
  }
  if (!state.terminal) throw invalidStreamError();
}

interface StreamState {
  hasResult: boolean;
  hasRun: boolean;
  hasUsage: boolean;
  terminal: boolean;
}

function takeFrames(value: string) {
  const frames: string[] = [];
  let rest = value;
  let boundary = rest.indexOf("\n\n");
  while (boundary !== -1) {
    frames.push(rest.slice(0, boundary));
    rest = rest.slice(boundary + 2);
    boundary = rest.indexOf("\n\n");
  }
  return { frames, rest };
}

function parseEvent(frame: string): AiTextTransformEvent {
  const lines = frame.split("\n");
  const name = lines.find((line) => line.startsWith("event: "))?.slice(7);
  const data = lines.filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).join("\n");
  if (!name || !data) throw invalidStreamError();

  let payload: unknown;
  try {
    payload = JSON.parse(data);
  } catch {
    throw invalidStreamError();
  }
  if (!isRecord(payload)) throw invalidStreamError();

  if (name === "run" && isOperation(payload.operation) && isNonEmptyString(payload.runId)) {
    return { operation: payload.operation, runId: payload.runId, type: "run" };
  }
  if ((name === "delta" || name === "result") && typeof payload.text === "string") {
    return { text: payload.text, type: name };
  }
  if (name === "usage" && isUsage(payload.usage)) {
    return { type: "usage", usage: payload.usage };
  }
  if (name === "done" && Object.keys(payload).length === 0) {
    return { type: "done" };
  }
  if (name === "error" && isNonEmptyString(payload.code) && typeof payload.retryable === "boolean") {
    return { code: payload.code, retryable: payload.retryable, type: "error" };
  }
  throw invalidStreamError();
}

function verifySequence(state: StreamState, event: AiTextTransformEvent): StreamState {
  if (state.terminal) throw invalidStreamError();
  if (event.type === "error") return { ...state, terminal: true };
  if (event.type === "run") {
    if (state.hasRun) throw invalidStreamError();
    return { ...state, hasRun: true };
  }
  if (!state.hasRun) throw invalidStreamError();
  if (event.type === "delta") {
    if (state.hasResult || state.hasUsage) throw invalidStreamError();
    return state;
  }
  if (event.type === "result") {
    if (state.hasResult || state.hasUsage) throw invalidStreamError();
    return { ...state, hasResult: true };
  }
  if (event.type === "usage") {
    if (!state.hasResult || state.hasUsage) throw invalidStreamError();
    return { ...state, hasUsage: true };
  }
  if (!state.hasUsage) throw invalidStreamError();
  return { ...state, terminal: true };
}

async function readApiError(response: Response) {
  const payload = await response.json().catch(() => null) as unknown;
  if (isRecord(payload) && isNonEmptyString(payload.code) && isNonEmptyString(payload.error)) {
    return new ApiRequestError(
      payload.error,
      payload.code,
      typeof payload.retryAfterSeconds === "number" ? payload.retryAfterSeconds : undefined,
      response.status,
    );
  }
  return new ApiRequestError("AI request failed", "service_unavailable", undefined, response.status);
}

function invalidStreamError() {
  return new ApiRequestError("AI service returned an invalid response", "invalid_model_output");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isOperation(value: unknown): value is AiTextTransformOperation {
  return typeof value === "string"
    && AI_TEXT_TRANSFORM_OPERATIONS.includes(value as AiTextTransformOperation);
}

function isUsage(value: unknown): value is { inputTokens: number; outputTokens: number } {
  return isRecord(value)
    && isNonNegativeSafeInteger(value.inputTokens)
    && isNonNegativeSafeInteger(value.outputTokens);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function defaultIdempotencyKey() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
