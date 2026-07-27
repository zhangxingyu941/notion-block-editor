import { describe, expect, it, vi } from "vitest";

const hasDatabaseConfiguration = vi.fn();
const getDatabasePool = vi.fn();

vi.mock("../../../server/database/pool", () => ({
  getDatabasePool,
  hasDatabaseConfiguration,
}));

const { GET } = await import("./route");

describe("ready route", () => {
  it("reports local mode as ready without a pool", async () => {
    hasDatabaseConfiguration.mockReturnValue(false);
    const response = await GET();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      database: "not_configured",
      mode: "local",
      ready: true,
      service: "nexus",
    });
    expect(getDatabasePool).not.toHaveBeenCalled();
  });

  it("returns service unavailable when a configured database probe fails", async () => {
    hasDatabaseConfiguration.mockReturnValue(true);
    getDatabasePool.mockReturnValue({ query: vi.fn().mockRejectedValue(new Error("unavailable")) });
    const response = await GET();

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      database: "unavailable",
      ready: false,
      service: "nexus",
    });
  });
});
