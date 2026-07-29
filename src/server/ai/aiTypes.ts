export const AI_USER_OPERATIONS = [
  "rewrite",
  "shorten",
  "expand",
  "summarize",
  "translate",
  "extract_tasks",
  "ask",
] as const;

export const AI_OPERATIONS = [
  ...AI_USER_OPERATIONS,
  "index",
] as const;

export type AiOperation = typeof AI_OPERATIONS[number];

export type AiRunStatus =
  | "reserved"
  | "running"
  | "succeeded"
  | "cancelled"
  | "failed";

export interface AiUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface AiTextChunk {
  text: string;
  usage?: AiUsage;
}

export interface AiTextInput {
  maxOutputTokens: number;
  operation: AiOperation;
  system: string;
  user: string;
}

export interface AiObjectInput<T> extends AiTextInput {
  schema: Record<string, unknown>;
  schemaName: string;
  validate(value: unknown): T;
}

export interface AiObjectResult<T> {
  usage: AiUsage;
  value: T;
}

export interface AiEmbeddingInput {
  texts: string[];
}

export interface AiEmbeddingResult {
  usage: AiUsage;
  vectors: number[][];
}

export interface AiProvider {
  streamText(input: AiTextInput, signal: AbortSignal): AsyncIterable<AiTextChunk>;
  generateObject<T>(
    input: AiObjectInput<T>,
    signal: AbortSignal,
  ): Promise<AiObjectResult<T>>;
  embed(
    input: AiEmbeddingInput,
    signal: AbortSignal,
  ): Promise<AiEmbeddingResult>;
}
