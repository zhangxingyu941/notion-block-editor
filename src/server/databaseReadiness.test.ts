import { describe, expect, it, vi } from "vitest";
import { checkDatabaseReadiness } from "./databaseReadiness";

describe("database readiness", () => {
  it("accepts unconfigured local mode without probing a database", async () => {
    const query = vi.fn();

    await expect(checkDatabaseReadiness({
      configured: false,
      pool: { query },
      production: false,
    })).resolves.toEqual({ database: "not_configured", mode: "local", ready: true });
    expect(query).not.toHaveBeenCalled();
  });

  it("rejects missing production database configuration", async () => {
    await expect(checkDatabaseReadiness({
      configured: false,
      production: true,
    })).resolves.toEqual({ database: "not_configured", ready: false });
  });

  it("probes configured databases without exposing failures", async () => {
    const query = vi.fn().mockResolvedValue({});
    await expect(checkDatabaseReadiness({
      configured: true,
      pool: { query },
      production: true,
    })).resolves.toEqual({ database: "ready", ready: true });
    expect(query).toHaveBeenCalledWith("SELECT 1");

    await expect(checkDatabaseReadiness({
      configured: true,
      pool: { query: vi.fn().mockRejectedValue(new Error("postgres password=secret")) },
      production: true,
    })).resolves.toEqual({ database: "unavailable", ready: false });
  });
});
