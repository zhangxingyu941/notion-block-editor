import { ApiRequestError, requestJson } from "../persistence/apiClient";

export interface AiWorkspaceQaSource {
  blockId: string;
  documentId: string;
  documentTitle: string;
  endCodePoint: number;
  id: string;
  startCodePoint: number;
  summary: string;
}

export interface AiWorkspaceQaRequest {
  question: string;
  workspaceId: string;
}

export type AiWorkspaceQaEvent =
  | { operation: "ask"; runId: string; type: "run" }
  | { sources: AiWorkspaceQaSource[]; type: "sources" }
  | { text: string; type: "delta" }
  | { type: "usage"; usage: { inputTokens: number; outputTokens: number } }
  | { type: "done" }
  | { code: string; retryable: boolean; type: "error" }
  | { disposition: "indexing" | "no_grounding"; type: "disposition" };

interface AiWorkspaceQaClientOptions {
  createIdempotencyKey?: () => string;
  fetcher?: typeof fetch;
}

export function createAiWorkspaceQaClient(options: AiWorkspaceQaClientOptions = {}) {
  const fetcher = options.fetcher ?? fetch;
  const createIdempotencyKey = options.createIdempotencyKey ?? defaultIdempotencyKey;

  return {
    ask(request: AiWorkspaceQaRequest, signal?: AbortSignal) {
      return streamWorkspaceQa(fetcher, request, createIdempotencyKey(), signal);
    },

    cancel(runId: string) {
      return requestJson<{ runId: string; status: string }>(
        `/api/ai/runs/${encodeURIComponent(runId)}`,
        { headers: { Accept: "application/json" }, method: "DELETE" },
      );
    },
  };
}

async function* streamWorkspaceQa(
  fetcher: typeof fetch,
  request: AiWorkspaceQaRequest,
  idempotencyKey: string,
  signal?: AbortSignal,
): AsyncIterable<AiWorkspaceQaEvent> {
  let response: Response;
  try {
    response = await fetcher(
      `/api/workspaces/${encodeURIComponent(request.workspaceId)}/ai/ask`,
      {
        body: JSON.stringify({ question: request.question }),
        headers: {
          Accept: "text/event-stream, application/json",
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
  if (response.headers.get("content-type")?.startsWith("application/json")) {
    const disposition = await readDisposition(response);
    yield { disposition, type: "disposition" };
    return;
  }
  if (!response.headers.get("content-type")?.startsWith("text/event-stream") || !response.body) {
    throw invalidStreamError();
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let state: StreamState = { hasRun: false, hasSources: false, hasUsage: false, terminal: false };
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
  hasRun: boolean;
  hasSources: boolean;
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

function parseEvent(frame: string): Exclude<AiWorkspaceQaEvent, { type: "disposition" }> {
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
  if (name === "run" && payload.operation === "ask" && isNonEmptyString(payload.runId)) {
    return { operation: "ask", runId: payload.runId, type: "run" };
  }
  if (name === "sources" && Array.isArray(payload.sources)
    && payload.sources.length > 0 && payload.sources.every(isSource)) {
    return { sources: payload.sources, type: "sources" };
  }
  if (name === "delta" && typeof payload.text === "string") return { text: payload.text, type: "delta" };
  if (name === "usage" && isUsage(payload.usage)) return { type: "usage", usage: payload.usage };
  if (name === "done" && Object.keys(payload).length === 0) return { type: "done" };
  if (name === "error" && isNonEmptyString(payload.code) && typeof payload.retryable === "boolean") {
    return { code: payload.code, retryable: payload.retryable, type: "error" };
  }
  throw invalidStreamError();
}

function verifySequence(
  state: StreamState,
  event: Exclude<AiWorkspaceQaEvent, { type: "disposition" }>,
): StreamState {
  if (state.terminal) throw invalidStreamError();
  if (event.type === "error") return { ...state, terminal: true };
  if (event.type === "run") {
    if (state.hasRun) throw invalidStreamError();
    return { ...state, hasRun: true };
  }
  if (!state.hasRun) throw invalidStreamError();
  if (event.type === "sources") {
    if (state.hasSources || state.hasUsage) throw invalidStreamError();
    return { ...state, hasSources: true };
  }
  if (!state.hasSources) throw invalidStreamError();
  if (event.type === "delta") {
    if (state.hasUsage) throw invalidStreamError();
    return state;
  }
  if (event.type === "usage") {
    if (state.hasUsage) throw invalidStreamError();
    return { ...state, hasUsage: true };
  }
  if (!state.hasUsage) throw invalidStreamError();
  return { ...state, terminal: true };
}

async function readDisposition(response: Response) {
  const payload = await response.json().catch(() => null) as unknown;
  if (isRecord(payload) && Object.keys(payload).length === 1
    && (payload.disposition === "indexing" || payload.disposition === "no_grounding")) {
    return payload.disposition;
  }
  throw invalidStreamError();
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

function isSource(value: unknown): value is AiWorkspaceQaSource {
  return isRecord(value)
    && Object.keys(value).length === 8
    && isNonEmptyString(value.blockId)
    && isNonEmptyString(value.documentId)
    && isNonEmptyString(value.documentTitle)
    && isNonNegativeSafeInteger(value.endCodePoint)
    && isNonEmptyString(value.id)
    && isNonNegativeSafeInteger(value.startCodePoint)
    && value.startCodePoint <= value.endCodePoint
    && isNonEmptyString(value.summary);
}

function isUsage(value: unknown): value is { inputTokens: number; outputTokens: number } {
  return isRecord(value)
    && isNonNegativeSafeInteger(value.inputTokens)
    && isNonNegativeSafeInteger(value.outputTokens);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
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
