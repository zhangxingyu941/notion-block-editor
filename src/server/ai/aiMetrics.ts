import { Counter, Gauge, Histogram, type Registry } from "prom-client";
import { AI_OPERATIONS, type AiOperation } from "./aiTypes";

export const AI_REQUEST_OUTCOMES = [
  "success",
  "cancelled",
  "failed",
  "rate_limited",
  "quota_exhausted",
] as const;

export type AiRequestOutcome = typeof AI_REQUEST_OUTCOMES[number];
export type AiTokenDirection = "input" | "output";

export interface AiMetrics {
  activeStreams: Pick<Gauge, "dec" | "inc">;
  firstToken(operation: AiOperation, durationSeconds: number): void;
  request(
    operation: AiOperation,
    outcome: AiRequestOutcome,
    durationSeconds: number,
  ): void;
  tokens(operation: AiOperation, direction: AiTokenDirection, count: number): void;
}

export function createAiMetrics(registry: Registry): AiMetrics {
  const requests = new Counter({
    help: "Completed Nexus AI generation requests",
    labelNames: ["operation", "outcome"],
    name: "nexus_ai_requests_total",
    registers: [registry],
  });
  const duration = new Histogram({
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
    help: "Nexus AI generation request duration in seconds",
    labelNames: ["operation"],
    name: "nexus_ai_request_duration_seconds",
    registers: [registry],
  });
  const firstTokenDuration = new Histogram({
    buckets: [0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    help: "Nexus AI first token duration in seconds",
    labelNames: ["operation"],
    name: "nexus_ai_first_token_duration_seconds",
    registers: [registry],
  });
  const tokens = new Counter({
    help: "Nexus AI normalized token usage",
    labelNames: ["operation", "direction"],
    name: "nexus_ai_tokens_total",
    registers: [registry],
  });
  const activeStreams = new Gauge({
    help: "Nexus AI streams currently active",
    name: "nexus_ai_active_streams",
    registers: [registry],
  });

  return {
    activeStreams,
    firstToken(operation, durationSeconds) {
      assertOperation(operation);
      assertNonNegativeNumber(durationSeconds, "AI metric duration");
      firstTokenDuration.observe({ operation }, durationSeconds);
    },
    request(operation, outcome, durationSeconds) {
      assertOperation(operation);
      if (!AI_REQUEST_OUTCOMES.includes(outcome)) {
        throw new Error("Invalid AI metrics outcome");
      }
      assertNonNegativeNumber(durationSeconds, "AI metric duration");
      requests.inc({ operation, outcome });
      duration.observe({ operation }, durationSeconds);
    },
    tokens(operation, direction, count) {
      assertOperation(operation);
      if (direction !== "input" && direction !== "output") {
        throw new Error("Invalid AI token direction");
      }
      assertNonNegativeNumber(count, "AI token count");
      tokens.inc({ operation, direction }, count);
    },
  };
}

function assertOperation(operation: AiOperation) {
  if (!AI_OPERATIONS.includes(operation)) {
    throw new Error("Invalid AI metrics operation");
  }
}

function assertNonNegativeNumber(value: number, name: string) {
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be non-negative`);
}
