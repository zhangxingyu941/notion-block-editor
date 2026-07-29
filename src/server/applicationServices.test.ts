import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { createPostgresServices } from "./applicationServices";
import { BackgroundJobPayloadCipher } from "./backgroundJobPayloadCipher";
import { PostgresBackgroundJobQueue } from "./backgroundJobQueue";
import { DocumentAuthorizationService } from "./documentAuthorization";
import { PostgresDocumentStore } from "./postgresDocumentStore";
import { WorkspaceInviteDeliveryJobProducer } from "./workspaceInviteDeliveryJobs";
import { PostgresAiQuotaStore } from "./ai/postgresAiQuotaStore";
import { PostgresAiRunStore } from "./ai/postgresAiRunStore";

describe("application services", () => {
  it("reuses the workspace invitation limiter across service construction", () => {
    const pool = {} as Pool;

    const first = createPostgresServices(pool).workspaceInviteLimiter;
    const second = createPostgresServices(pool).workspaceInviteLimiter;

    expect(second).toBe(first);
  });

  it("exposes one document authorization service for every request service graph", () => {
    const services = createPostgresServices({} as Pool);

    expect(services.documentAuthorization).toBeInstanceOf(DocumentAuthorizationService);
    expect(services.documentStore).toBeInstanceOf(PostgresDocumentStore);
  });

  it("shares durable invitation delivery dependencies across the service graph", () => {
    const services = createPostgresServices({} as Pool);

    expect(services.backgroundJobQueue).toBeInstanceOf(PostgresBackgroundJobQueue);
    expect(services.backgroundJobPayloadCipher).toBeInstanceOf(BackgroundJobPayloadCipher);
    expect(services.workspaceInviteDeliveryJobs)
      .toBeInstanceOf(WorkspaceInviteDeliveryJobProducer);
  });

  it("exposes disabled AI stores without constructing an orchestrator", () => {
    const services = createPostgresServices({} as Pool, {
      aiEnvironment: { AI_ENABLED: "false" },
    });

    expect(services.aiConfig).toMatchObject({ enabled: false });
    expect(services.aiRunStore).toBeInstanceOf(PostgresAiRunStore);
    expect(services.aiQuotaStore).toBeInstanceOf(PostgresAiQuotaStore);
    expect(services.aiOrchestrator).toBeNull();
  });

  it("shares cancellation state and constructs the enabled orchestrator", () => {
    const aiEnvironment = {
      AI_API_KEY: "test-key",
      AI_BASE_URL: "http://fake-ai:4010/v1",
      AI_CHAT_MODEL: "chat-test",
      AI_EMBEDDING_MODEL: "embedding-test",
      AI_ENABLED: "true",
      AUTH_HASH_SECRET: "test-hash-secret",
      REDIS_URL: "redis://redis:6379",
    };
    const first = createPostgresServices({} as Pool, { aiEnvironment });
    const second = createPostgresServices({} as Pool, { aiEnvironment });

    expect(first.aiOrchestrator).not.toBeNull();
    expect(second.aiCancellationRegistry).toBe(first.aiCancellationRegistry);
    expect(second.aiAdmissionLimiter).toBe(first.aiAdmissionLimiter);
  });

  it("does not reuse the AI admission limiter across different Redis settings", () => {
    const commonEnvironment = {
      AI_API_KEY: "test-key",
      AI_BASE_URL: "http://fake-ai:4010/v1",
      AI_CHAT_MODEL: "chat-test",
      AI_EMBEDDING_MODEL: "embedding-test",
      AI_ENABLED: "true",
      AUTH_HASH_SECRET: "test-hash-secret",
    };
    const first = createPostgresServices({} as Pool, {
      aiEnvironment: {
        ...commonEnvironment,
        REDIS_URL: "redis://redis-a:6379",
      },
    });
    const second = createPostgresServices({} as Pool, {
      aiEnvironment: {
        ...commonEnvironment,
        REDIS_URL: "redis://redis-b:6379",
      },
    });

    expect(second.aiAdmissionLimiter).not.toBe(first.aiAdmissionLimiter);
  });
});
