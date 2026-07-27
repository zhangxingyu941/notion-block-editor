import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { createPostgresServices } from "./applicationServices";
import { BackgroundJobPayloadCipher } from "./backgroundJobPayloadCipher";
import { PostgresBackgroundJobQueue } from "./backgroundJobQueue";
import { DocumentAuthorizationService } from "./documentAuthorization";
import { PostgresDocumentStore } from "./postgresDocumentStore";
import { WorkspaceInviteDeliveryJobProducer } from "./workspaceInviteDeliveryJobs";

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
});
