import { randomUUID } from "node:crypto";
import type { AiOrchestratorConfig } from "./aiConfig";
import { AiDomainError, type AiErrorCode } from "./aiErrors";
import {
  AiRunCancellationRegistry,
  AiRunCancelledError,
  type AiRunCancellationRegistration,
} from "./aiRunCancellationRegistry";
import type { AiAdmissionLease, AiAdmissionLimiter } from "./redisAiAdmissionLimiter";
import type { AiQuotaStore } from "./postgresAiQuotaStore";
import type { AiRun, AiRunStore } from "./postgresAiRunStore";
import type { AiEmbeddingResult, AiOperation, AiProvider, AiUsage } from "./aiTypes";
import type { AiMetrics, AiRequestOutcome } from "./aiMetrics";

type AiRunEvent = { operation: AiOperation; runId: string; type: "run" };
type AiUsageEvent = { type: "usage"; usage: AiUsage };
type AiDoneEvent = { type: "done" };
type AiErrorEvent = { code: AiErrorCode; retryable: boolean; type: "error" };

export type AiStreamEvent =
  | AiRunEvent
  | { text: string; type: "delta" }
  | { text: string; type: "result" }
  | AiUsageEvent
  | AiDoneEvent
  | AiErrorEvent;

export type AiObjectStreamEvent<T> =
  | AiRunEvent
  | { type: "object"; value: T }
  | AiUsageEvent
  | AiDoneEvent
  | AiErrorEvent;

export interface AiStreamRequest {
  idempotencyKey: string;
  maxOutputTokens: number;
  operation: AiOperation;
  requestHash: string;
  sourceBlockId?: string | null;
  sourceDocumentId?: string | null;
  system: string;
  user: string;
  userId: string;
  workspaceId: string;
}

export interface AiObjectStreamRequest<T> extends AiStreamRequest {
  schema: Record<string, unknown>;
  schemaName: string;
  validate(value: unknown): T;
}

export interface AiEmbeddingRequest {
  idempotencyKey: string;
  operation: Extract<AiOperation, "ask" | "index">;
  requestHash: string;
  sourceDocumentId: string | null;
  texts: string[];
  userId: string;
  workspaceId: string;
}

interface AiOrchestratorDependencies {
  admission: AiAdmissionLimiter;
  cancellationRegistry: AiRunCancellationRegistry;
  config: AiOrchestratorConfig;
  createRunId?: () => string;
  metrics?: AiMetrics;
  now?: () => number;
  provider: AiProvider;
  quota: Pick<AiQuotaStore, "reserve" | "settle">;
  runStore: AiRunStore;
}

export class AiOrchestrator {
  private readonly admission: AiAdmissionLimiter;
  private readonly cancellationRegistry: AiRunCancellationRegistry;
  private readonly config: AiOrchestratorConfig;
  private readonly createRunId: () => string;
  private readonly metrics: AiMetrics;
  private readonly now: () => number;
  private readonly provider: AiProvider;
  private readonly quota: Pick<AiQuotaStore, "reserve" | "settle">;
  private readonly runStore: AiRunStore;

  constructor(dependencies: AiOrchestratorDependencies) {
    this.admission = dependencies.admission;
    this.cancellationRegistry = dependencies.cancellationRegistry;
    this.config = dependencies.config;
    this.createRunId = dependencies.createRunId ?? randomUUID;
    this.metrics = dependencies.metrics ?? NOOP_AI_METRICS;
    this.now = dependencies.now ?? Date.now;
    this.provider = dependencies.provider;
    this.quota = dependencies.quota;
    this.runStore = dependencies.runStore;
  }

  async *streamText(
    request: AiStreamRequest,
    externalSignal: AbortSignal,
  ): AsyncIterable<AiStreamEvent> {
    validateRequest(request, this.config);
    const now = this.now();
    let run: AiRun | null = null;
    let ownsRunLifecycle = false;
    let lease: AiAdmissionLease | null = null;
    let registration: AiRunCancellationRegistration | null = null;
    let streamStarted = false;
    let latestUsage: AiUsage | undefined;
    let emittedText = "";
    let activeStreamRecorded = false;
    let firstTokenRecorded = false;
    let providerStarted = false;
    let requestRecorded = false;

    try {
      const created = await this.runStore.createRun({
        expiresAt: now + this.config.requestTimeoutMs + 60_000,
        idempotencyKey: request.idempotencyKey,
        modelId: this.config.modelId,
        operation: request.operation,
        requestHash: request.requestHash,
        runId: this.createRunId(),
        sourceBlockId: request.sourceBlockId,
        sourceDocumentId: request.sourceDocumentId,
        startedAt: now,
        userId: request.userId,
        workspaceId: request.workspaceId,
      });
      run = created.run;
      ownsRunLifecycle = created.created;
      if (!created.created) {
        if (isTerminal(run.status)) {
          yield runEvent(run);
          yield terminalEvent(run);
          this.metrics.request(
            request.operation,
            terminalMetricOutcome(run.status),
            elapsedSeconds(this.now(), now),
          );
          requestRecorded = true;
          return;
        }
        throw new AiDomainError("source_changed");
      }

      lease = await this.admission.acquire({
        maxConcurrentStreams: this.config.limits.maxConcurrentStreamsPerUser,
        requestsPerMinute: this.config.limits.requestsPerMinutePerUser,
        runId: run.id,
        userId: request.userId,
      });
      await this.quota.reserve({
        now,
        runId: run.id,
        tokens: estimateTokens(request.system + request.user)
          + request.maxOutputTokens,
        userLimit: this.config.limits.dailyTokensPerUser,
        workspaceLimit: this.config.limits.dailyTokensPerWorkspace,
      });
      run = await this.runStore.markRunning(
        run.id,
        this.now() + this.config.requestTimeoutMs + 60_000,
      );
      if (isTerminal(run.status)) {
        yield runEvent(run);
        yield terminalEvent(run);
        this.metrics.request(
          request.operation,
          terminalMetricOutcome(run.status),
          elapsedSeconds(this.now(), now),
        );
        requestRecorded = true;
        return;
      }
      await lease.refresh();
      registration = this.cancellationRegistry.register(run.id, externalSignal);
      this.metrics.activeStreams.inc();
      activeStreamRecorded = true;

      yield runEvent(run);
      streamStarted = true;
      if (registration.signal.aborted) {
        throw registration.signal.reason ?? new AiRunCancelledError();
      }
      providerStarted = true;
      for await (const chunk of this.provider.streamText({
        maxOutputTokens: request.maxOutputTokens,
        operation: request.operation,
        system: request.system,
        user: request.user,
      }, registration.signal)) {
        if (chunk.text) {
          if (!firstTokenRecorded) {
            this.metrics.firstToken(
              request.operation,
              elapsedSeconds(this.now(), now),
            );
            firstTokenRecorded = true;
          }
          emittedText += chunk.text;
          yield { text: chunk.text, type: "delta" };
        }
        if (chunk.usage) latestUsage = chunk.usage;
      }
      const usage = latestUsage ?? {
        inputTokens: estimateTokens(request.system + request.user),
        outputTokens: estimateTokens(emittedText),
      };
      const settled = await this.quota.settle({
        finishedAt: this.now(),
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        runId: run.id,
        status: "succeeded",
      });
      if (settled.status === "cancelled") throw new AiRunCancelledError();
      if (settled.status !== "succeeded") {
        throw new AiDomainError(settled.errorCode ?? "provider_unavailable");
      }
      this.metrics.tokens(request.operation, "input", usage.inputTokens);
      this.metrics.tokens(request.operation, "output", usage.outputTokens);
      this.metrics.request(request.operation, "success", elapsedSeconds(this.now(), now));
      requestRecorded = true;
      yield { type: "usage", usage };
      yield { type: "done" };
    } catch (error) {
      const cancelled = externalSignal.aborted
        || registration?.signal.aborted
        || error instanceof AiRunCancelledError;
      const stableError = cancelled
        ? new AiDomainError("provider_unavailable")
        : normalizeError(error);
      if (run && ownsRunLifecycle) {
        const usage = latestUsage ?? {
          inputTokens: estimateTokens(request.system + request.user),
          outputTokens: estimateTokens(emittedText),
        };
        try {
          await this.quota.settle({
            ...(cancelled ? {} : { errorCode: stableError.code }),
            finishedAt: this.now(),
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            runId: run.id,
            status: cancelled ? "cancelled" : "failed",
          });
        } catch {
          // Expired reservation cleanup provides the final recovery path.
        }
        if (providerStarted) {
          this.metrics.tokens(request.operation, "input", usage.inputTokens);
          this.metrics.tokens(request.operation, "output", usage.outputTokens);
        }
      }
      this.metrics.request(
        request.operation,
        metricOutcome(cancelled, stableError.code),
        elapsedSeconds(this.now(), now),
      );
      requestRecorded = true;
      if (!streamStarted) throw stableError;
      yield {
        code: stableError.code,
        retryable: stableError.retryable,
        type: "error",
      };
    } finally {
      registration?.unregister();
      await lease?.release();
      if (activeStreamRecorded) this.metrics.activeStreams.dec();
      if (!requestRecorded && run && ownsRunLifecycle) {
        this.metrics.request(request.operation, "failed", elapsedSeconds(this.now(), now));
      }
    }
  }

  async embed(
    request: AiEmbeddingRequest,
    externalSignal: AbortSignal,
  ): Promise<AiEmbeddingResult> {
    validateEmbeddingRequest(request, this.config);
    const now = this.now();
    let run: AiRun | null = null;
    let ownsRunLifecycle = false;
    let lease: AiAdmissionLease | null = null;
    let registration: AiRunCancellationRegistration | null = null;
    let latestUsage: AiUsage | undefined;
    let activeStreamRecorded = false;
    let providerStarted = false;
    let requestRecorded = false;

    try {
      const created = await this.runStore.createRun({
        expiresAt: now + this.config.requestTimeoutMs + 60_000,
        idempotencyKey: request.idempotencyKey,
        modelId: this.config.modelId,
        operation: request.operation,
        requestHash: request.requestHash,
        runId: this.createRunId(),
        sourceBlockId: null,
        sourceDocumentId: request.sourceDocumentId,
        startedAt: now,
        userId: request.userId,
        workspaceId: request.workspaceId,
      });
      run = created.run;
      ownsRunLifecycle = created.created;
      if (!created.created) throw new AiDomainError("source_changed");

      lease = await this.admission.acquire({
        maxConcurrentStreams: this.config.limits.maxConcurrentStreamsPerUser,
        requestsPerMinute: this.config.limits.requestsPerMinutePerUser,
        runId: run.id,
        userId: request.userId,
      });
      const reservedTokens = estimateTokens(request.texts.join("\n"));
      await this.quota.reserve({
        now,
        runId: run.id,
        tokens: reservedTokens,
        userLimit: this.config.limits.dailyTokensPerUser,
        workspaceLimit: this.config.limits.dailyTokensPerWorkspace,
      });
      run = await this.runStore.markRunning(
        run.id,
        this.now() + this.config.requestTimeoutMs + 60_000,
      );
      if (isTerminal(run.status)) throw new AiRunCancelledError();
      await lease.refresh();
      registration = this.cancellationRegistry.register(run.id, externalSignal);
      this.metrics.activeStreams.inc();
      activeStreamRecorded = true;
      if (registration.signal.aborted) {
        throw registration.signal.reason ?? new AiRunCancelledError();
      }

      providerStarted = true;
      const result = await this.provider.embed({ texts: request.texts }, registration.signal);
      latestUsage = result.usage;
      const settled = await this.quota.settle({
        finishedAt: this.now(),
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        runId: run.id,
        status: "succeeded",
      });
      if (settled.status === "cancelled") throw new AiRunCancelledError();
      if (settled.status !== "succeeded") {
        throw new AiDomainError(settled.errorCode ?? "provider_unavailable");
      }
      this.metrics.tokens(request.operation, "input", result.usage.inputTokens);
      this.metrics.tokens(request.operation, "output", result.usage.outputTokens);
      this.metrics.request(request.operation, "success", elapsedSeconds(this.now(), now));
      requestRecorded = true;
      return result;
    } catch (error) {
      const cancelled = externalSignal.aborted
        || registration?.signal.aborted
        || error instanceof AiRunCancelledError;
      const stableError = cancelled
        ? new AiDomainError("provider_unavailable")
        : normalizeError(error);
      if (run && ownsRunLifecycle) {
        const usage = latestUsage ?? {
          inputTokens: estimateTokens(request.texts.join("\n")),
          outputTokens: 0,
        };
        try {
          await this.quota.settle({
            ...(cancelled ? {} : { errorCode: stableError.code }),
            finishedAt: this.now(),
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            runId: run.id,
            status: cancelled ? "cancelled" : "failed",
          });
        } catch {
          // Expired reservation cleanup provides the final recovery path.
        }
        if (providerStarted) {
          this.metrics.tokens(request.operation, "input", usage.inputTokens);
          this.metrics.tokens(request.operation, "output", usage.outputTokens);
        }
      }
      this.metrics.request(
        request.operation,
        metricOutcome(cancelled, stableError.code),
        elapsedSeconds(this.now(), now),
      );
      requestRecorded = true;
      throw stableError;
    } finally {
      registration?.unregister();
      await lease?.release();
      if (activeStreamRecorded) this.metrics.activeStreams.dec();
      if (!requestRecorded && run && ownsRunLifecycle) {
        this.metrics.request(request.operation, "failed", elapsedSeconds(this.now(), now));
      }
    }
  }

  async *streamObject<T>(
    request: AiObjectStreamRequest<T>,
    externalSignal: AbortSignal,
  ): AsyncIterable<AiObjectStreamEvent<T>> {
    validateRequest(request, this.config);
    const now = this.now();
    let run: AiRun | null = null;
    let ownsRunLifecycle = false;
    let lease: AiAdmissionLease | null = null;
    let registration: AiRunCancellationRegistration | null = null;
    let streamStarted = false;
    let latestUsage: AiUsage | undefined;
    let activeStreamRecorded = false;
    let providerStarted = false;
    let requestRecorded = false;

    try {
      const created = await this.runStore.createRun({
        expiresAt: now + this.config.requestTimeoutMs + 60_000,
        idempotencyKey: request.idempotencyKey,
        modelId: this.config.modelId,
        operation: request.operation,
        requestHash: request.requestHash,
        runId: this.createRunId(),
        sourceBlockId: request.sourceBlockId,
        sourceDocumentId: request.sourceDocumentId,
        startedAt: now,
        userId: request.userId,
        workspaceId: request.workspaceId,
      });
      run = created.run;
      ownsRunLifecycle = created.created;
      if (!created.created) {
        if (isTerminal(run.status)) {
          yield runEvent(run);
          yield terminalEvent(run);
          this.metrics.request(
            request.operation,
            terminalMetricOutcome(run.status),
            elapsedSeconds(this.now(), now),
          );
          requestRecorded = true;
          return;
        }
        throw new AiDomainError("source_changed");
      }

      lease = await this.admission.acquire({
        maxConcurrentStreams: this.config.limits.maxConcurrentStreamsPerUser,
        requestsPerMinute: this.config.limits.requestsPerMinutePerUser,
        runId: run.id,
        userId: request.userId,
      });
      await this.quota.reserve({
        now,
        runId: run.id,
        tokens: estimateTokens(request.system + request.user)
          + request.maxOutputTokens,
        userLimit: this.config.limits.dailyTokensPerUser,
        workspaceLimit: this.config.limits.dailyTokensPerWorkspace,
      });
      run = await this.runStore.markRunning(
        run.id,
        this.now() + this.config.requestTimeoutMs + 60_000,
      );
      if (isTerminal(run.status)) {
        yield runEvent(run);
        yield terminalEvent(run);
        this.metrics.request(
          request.operation,
          terminalMetricOutcome(run.status),
          elapsedSeconds(this.now(), now),
        );
        requestRecorded = true;
        return;
      }
      await lease.refresh();
      registration = this.cancellationRegistry.register(run.id, externalSignal);
      this.metrics.activeStreams.inc();
      activeStreamRecorded = true;

      yield runEvent(run);
      streamStarted = true;
      if (registration.signal.aborted) {
        throw registration.signal.reason ?? new AiRunCancelledError();
      }
      providerStarted = true;
      const result = await this.provider.generateObject({
        maxOutputTokens: request.maxOutputTokens,
        operation: request.operation,
        schema: request.schema,
        schemaName: request.schemaName,
        system: request.system,
        user: request.user,
        validate: request.validate,
      }, registration.signal);
      latestUsage = result.usage;
      const settled = await this.quota.settle({
        finishedAt: this.now(),
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        runId: run.id,
        status: "succeeded",
      });
      if (settled.status === "cancelled") throw new AiRunCancelledError();
      if (settled.status !== "succeeded") {
        throw new AiDomainError(settled.errorCode ?? "provider_unavailable");
      }
      this.metrics.tokens(request.operation, "input", result.usage.inputTokens);
      this.metrics.tokens(request.operation, "output", result.usage.outputTokens);
      this.metrics.request(request.operation, "success", elapsedSeconds(this.now(), now));
      requestRecorded = true;
      yield { type: "object", value: result.value };
      yield { type: "usage", usage: result.usage };
      yield { type: "done" };
    } catch (error) {
      const cancelled = externalSignal.aborted
        || registration?.signal.aborted
        || error instanceof AiRunCancelledError;
      const stableError = cancelled
        ? new AiDomainError("provider_unavailable")
        : normalizeError(error);
      if (run && ownsRunLifecycle) {
        const usage = latestUsage ?? {
          inputTokens: estimateTokens(request.system + request.user),
          outputTokens: 0,
        };
        try {
          await this.quota.settle({
            ...(cancelled ? {} : { errorCode: stableError.code }),
            finishedAt: this.now(),
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            runId: run.id,
            status: cancelled ? "cancelled" : "failed",
          });
        } catch {
          // Expired reservation cleanup provides the final recovery path.
        }
        if (providerStarted) {
          this.metrics.tokens(request.operation, "input", usage.inputTokens);
          this.metrics.tokens(request.operation, "output", usage.outputTokens);
        }
      }
      this.metrics.request(
        request.operation,
        metricOutcome(cancelled, stableError.code),
        elapsedSeconds(this.now(), now),
      );
      requestRecorded = true;
      if (!streamStarted) throw stableError;
      yield {
        code: stableError.code,
        retryable: stableError.retryable,
        type: "error",
      };
    } finally {
      registration?.unregister();
      await lease?.release();
      if (activeStreamRecorded) this.metrics.activeStreams.dec();
      if (!requestRecorded && run && ownsRunLifecycle) {
        this.metrics.request(request.operation, "failed", elapsedSeconds(this.now(), now));
      }
    }
  }
}

function validateRequest(request: AiStreamRequest, config: AiOrchestratorConfig) {
  const inputLength = codePointLength(request.system + request.user);
  if (inputLength > config.limits.maxInputChars) {
    throw new AiDomainError("input_too_large");
  }
  if (!request.idempotencyKey || !request.requestHash
    || !request.userId || !request.workspaceId
    || !Number.isSafeInteger(request.maxOutputTokens)
    || request.maxOutputTokens <= 0
    || request.maxOutputTokens > config.limits.maxOutputTokens) {
    throw new AiDomainError("invalid_model_output");
  }
}

function validateEmbeddingRequest(request: AiEmbeddingRequest, config: AiOrchestratorConfig) {
  const inputLength = codePointLength(request.texts.join("\n"));
  if (inputLength > config.limits.maxInputChars) {
    throw new AiDomainError("input_too_large");
  }
  if (!request.idempotencyKey || !request.requestHash || !request.userId || !request.workspaceId
    || request.texts.length === 0
    || request.texts.some((text) => !text) || (request.operation !== "ask" && request.operation !== "index")) {
    throw new AiDomainError("invalid_model_output");
  }
}

function estimateTokens(value: string) {
  return Math.ceil(codePointLength(value) / 4);
}

function codePointLength(value: string) {
  return Array.from(value).length;
}

function normalizeError(error: unknown) {
  return error instanceof AiDomainError
    ? error
    : new AiDomainError("provider_unavailable", { cause: error });
}

function isTerminal(status: AiRun["status"]) {
  return status === "succeeded" || status === "cancelled" || status === "failed";
}

function runEvent(run: AiRun): AiRunEvent {
  return { operation: run.operation, runId: run.id, type: "run" };
}

function elapsedSeconds(finishedAt: number, startedAt: number) {
  return Math.max(finishedAt - startedAt, 0) / 1000;
}

function metricOutcome(cancelled: boolean, code: AiErrorCode): AiRequestOutcome {
  if (cancelled) return "cancelled";
  if (code === "rate_limited" || code === "quota_exhausted") return code;
  return "failed";
}

function terminalMetricOutcome(status: AiRun["status"]): AiRequestOutcome {
  if (status === "succeeded") return "success";
  if (status === "cancelled") return "cancelled";
  return "failed";
}

function terminalEvent(run: AiRun): AiDoneEvent | AiErrorEvent {
  if (run.status === "succeeded") return { type: "done" };
  const error = new AiDomainError(
    run.status === "failed" && run.errorCode
      ? run.errorCode
      : "provider_unavailable",
  );
  return { code: error.code, retryable: error.retryable, type: "error" };
}

const NOOP_AI_METRICS: AiMetrics = {
  activeStreams: { dec() {}, inc() {} },
  firstToken() {},
  request() {},
  tokens() {},
};
