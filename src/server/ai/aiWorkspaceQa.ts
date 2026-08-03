import { createHash } from "node:crypto";
import type { DocumentAuthorizationService } from "../documentAuthorization";
import type { DocumentSnapshot, PostgresDocumentStore } from "../postgresDocumentStore";
import type { PostgresWorkspaceMemberStore } from "../postgresWorkspaceMemberStore";
import { AiDomainError } from "./aiErrors";
import type { AiOrchestrator } from "./aiOrchestrator";
import { cosineSimilarity, hashAiDocumentChunk, projectAiDocumentChunks } from "./aiDocumentIndex";
import type { PostgresAiDocumentIndexStore } from "./postgresAiDocumentIndexStore";

const MAX_QUESTION_CODE_POINTS = 2_000;
const MAX_SOURCES = 8;
const MINIMUM_COSINE_SCORE = 0.35;

export interface AiWorkspaceQaRequest {
  idempotencyKey: string;
  question: string;
}

export interface AiWorkspaceQaSource {
  blockId: string;
  documentId: string;
  documentTitle: string;
  endCodePoint: number;
  id: string;
  startCodePoint: number;
  summary: string;
}

export type PreparedAiWorkspaceQa =
  | { disposition: "indexing" | "no_grounding" }
  | {
    actorId: string;
    disposition: "answer";
    question: string;
    request: AiWorkspaceQaRequest;
    sources: AiWorkspaceQaSource[];
    workspaceId: string;
  };

export type AiWorkspaceQaStreamEvent =
  | { operation: "ask"; runId: string; type: "run" }
  | { sources: AiWorkspaceQaSource[]; type: "sources" }
  | { text: string; type: "delta" }
  | { type: "usage"; usage: { inputTokens: number; outputTokens: number } }
  | { type: "done" }
  | { code: string; retryable: boolean; type: "error" };

interface AiWorkspaceQaDependencies {
  authorization: Pick<DocumentAuthorizationService, "requireWorkspaceDocumentAction">;
  documents: Pick<PostgresDocumentStore, "loadWorkspaceDocumentForIndex">;
  embeddingModel: string;
  indexStore: Pick<
    PostgresAiDocumentIndexStore,
    "hasStaleDocuments" | "listCurrentCandidates"
  >;
  maxOutputTokens: number;
  members: Pick<PostgresWorkspaceMemberStore, "listMembers">;
  chatOrchestrator: Pick<AiOrchestrator, "streamText">;
  embeddingOrchestrator: Pick<AiOrchestrator, "embed">;
}

export function parseAiWorkspaceQaRequest(payload: unknown, idempotencyKey: string): AiWorkspaceQaRequest {
  if (!isNonEmptyString(idempotencyKey) || codePointLength(idempotencyKey) > 256
    || !isRecord(payload) || Object.keys(payload).length !== 1 || !isNonEmptyString(payload.question)) {
    throw new AiDomainError("invalid_model_output");
  }
  const question = payload.question.trim();
  if (!question || codePointLength(question) > MAX_QUESTION_CODE_POINTS) {
    throw new AiDomainError("input_too_large");
  }
  return { idempotencyKey, question };
}

export class AiWorkspaceQaService {
  constructor(private readonly dependencies: AiWorkspaceQaDependencies) {}

  async prepare(
    request: AiWorkspaceQaRequest,
    actor: { id: string },
    workspaceId: string,
  ): Promise<PreparedAiWorkspaceQa> {
    await this.dependencies.members.listMembers(actor.id, workspaceId);
    const questionHash = hash(request.question);
    const embedding = await this.dependencies.embeddingOrchestrator.embed({
      idempotencyKey: `${request.idempotencyKey}:embedding`,
      operation: "ask",
      requestHash: questionHash,
      sourceDocumentId: null,
      texts: [request.question],
      userId: actor.id,
      workspaceId,
    }, new AbortController().signal);
    const questionVector = embedding.vectors[0];
    if (!questionVector) throw new AiDomainError("invalid_model_output");

    const candidates = await this.dependencies.indexStore.listCurrentCandidates(
      workspaceId,
      this.dependencies.embeddingModel,
    );
    const ranked = candidates
      .map((candidate) => ({ candidate, score: cosineSimilarity(questionVector, candidate.embedding) }))
      .filter((item): item is { candidate: typeof item.candidate; score: number } => item.score !== null
        && item.score >= MINIMUM_COSINE_SCORE)
      .sort((left, right) => right.score - left.score)
      .slice(0, MAX_SOURCES);

    const sources: AiWorkspaceQaSource[] = [];
    const documents = new Map<string, Pick<DocumentSnapshot, "document" | "revision"> | null>();
    for (const { candidate } of ranked) {
      try {
        await this.dependencies.authorization.requireWorkspaceDocumentAction(
          actor.id,
          workspaceId,
          candidate.documentId,
          "read",
        );
      } catch {
        continue;
      }
      let snapshot = documents.get(candidate.documentId);
      if (snapshot === undefined) {
        snapshot = await this.dependencies.documents.loadWorkspaceDocumentForIndex(
          workspaceId,
          candidate.documentId,
        );
        documents.set(candidate.documentId, snapshot);
      }
      if (!snapshot || snapshot.revision !== candidate.documentRevision) continue;
      const chunk = projectAiDocumentChunks(snapshot.document).find((item) => item.blockId === candidate.blockId
        && item.chunkOrder === candidate.chunkOrder
        && item.startCodePoint === candidate.startCodePoint
        && item.endCodePoint === candidate.endCodePoint
        && hashAiDocumentChunk(item.text) === candidate.contentHash);
      if (!chunk) continue;
      sources.push({
        blockId: candidate.blockId,
        documentId: candidate.documentId,
        documentTitle: snapshot.document.title,
        endCodePoint: candidate.endCodePoint,
        id: `source-${sources.length + 1}`,
        startCodePoint: candidate.startCodePoint,
        summary: truncate(chunk.text, 280),
      });
    }

    if (sources.length === 0) {
      return (await this.dependencies.indexStore.hasStaleDocuments(
        workspaceId,
        this.dependencies.embeddingModel,
      ))
        ? { disposition: "indexing" }
        : { disposition: "no_grounding" };
    }
    return {
      actorId: actor.id,
      disposition: "answer",
      question: request.question,
      request,
      sources,
      workspaceId,
    };
  }

  async *stream(
    prepared: Extract<PreparedAiWorkspaceQa, { disposition: "answer" }>,
    signal: AbortSignal,
  ): AsyncIterable<AiWorkspaceQaStreamEvent> {
    const sourceText = prepared.sources.map((source) => ({
      content: source.summary,
      id: source.id,
      title: source.documentTitle,
    }));
    try {
      let emittedSources = false;
      for await (const event of this.dependencies.chatOrchestrator.streamText({
        idempotencyKey: prepared.request.idempotencyKey,
        maxOutputTokens: this.dependencies.maxOutputTokens,
        operation: "ask",
        requestHash: hash(JSON.stringify({
          question: hash(prepared.question),
          sources: prepared.sources.map((source) => source.id),
        })),
        sourceBlockId: null,
        sourceDocumentId: null,
        system: "Answer only from the supplied sources. Do not invent facts or citations. State clearly when the sources do not support a conclusion.",
        user: JSON.stringify({ question: prepared.question, sources: sourceText }),
        userId: prepared.actorId,
        workspaceId: prepared.workspaceId,
      }, signal)) {
        if (event.type === "run") {
          yield { operation: "ask", runId: event.runId, type: "run" };
          yield { sources: prepared.sources, type: "sources" };
          emittedSources = true;
        } else if (event.type === "delta" || event.type === "usage" || event.type === "done"
          || event.type === "error") {
          yield event;
        }
      }
      if (!emittedSources) throw new AiDomainError("invalid_model_output");
    } catch (error) {
      const normalized = error instanceof AiDomainError
        ? error
        : new AiDomainError("provider_unavailable", { cause: error });
      yield { code: normalized.code, retryable: normalized.retryable, type: "error" };
    }
  }
}

function truncate(value: string, maxLength: number) {
  const points = Array.from(value);
  return points.length <= maxLength ? value : `${points.slice(0, maxLength).join("")}...`;
}

function hash(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function codePointLength(value: string) {
  return Array.from(value).length;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
