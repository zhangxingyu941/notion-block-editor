// @vitest-environment node

import { describe, expect, it, vi } from "vitest";
import type { AiConfig, EnabledAiConfig } from "@/server/ai/aiConfig";
import { createAiCapabilitiesHandlers } from "./handlers";

describe("AI capabilities handlers", () => {
  it("requires authentication before disclosing configuration state", async () => {
    const context = createContext(enabledConfig());
    context.authStore.getUserBySessionToken.mockResolvedValue(null);

    const response = await context.handlers.GET(request());

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      code: "authentication_required",
      error: "Authentication required",
    });
    expect(context.quota.remainingUserTokens).not.toHaveBeenCalled();
  });

  it("returns a closed capability surface for incomplete configuration", async () => {
    const context = createContext({
      enabled: false,
      limits: enabledConfig().limits,
      reason: "incomplete_configuration",
    });

    const response = await context.handlers.GET(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      enabled: false,
      limits: { maxInputChars: 50_000, maxOutputTokens: 2_048 },
      operations: [],
      quota: { dailyTokens: 0, remainingTokens: 0 },
    });
    expect(context.quota.remainingUserTokens).not.toHaveBeenCalled();
  });

  it("returns bounded limits and current user quota without any provider secret", async () => {
    const context = createContext(enabledConfig());
    context.quota.remainingUserTokens.mockResolvedValue(99_500);

    const response = await context.handlers.GET(request());
    const text = await response.text();

    expect(JSON.parse(text)).toEqual({
      enabled: true,
      limits: { maxInputChars: 50_000, maxOutputTokens: 2_048 },
      operations: [
        "rewrite",
        "shorten",
        "expand",
        "summarize",
        "translate",
        "extract_tasks",
        "ask",
      ],
      quota: { dailyTokens: 100_000, remainingTokens: 99_500 },
    });
    expect(context.quota.remainingUserTokens).toHaveBeenCalledWith(
      "user-1",
      100_000,
    );
    expect(text).not.toContain("provider-secret");
    expect(text).not.toContain("fake-ai");
    expect(text).not.toContain("chat-test");
  });
});

function createContext(config: AiConfig) {
  const authStore = {
    getUserBySessionToken: vi.fn().mockResolvedValue({
      displayName: "User",
      email: "user@example.com",
      id: "user-1",
    }),
  };
  const quota = { remainingUserTokens: vi.fn() };
  return {
    authStore,
    handlers: createAiCapabilitiesHandlers({ authStore, config, quota }),
    quota,
  };
}

function enabledConfig(): EnabledAiConfig {
  return {
    apiKey: "provider-secret",
    baseUrl: "http://fake-ai:4010/v1",
    chatModel: "chat-test",
    embeddingModel: "embedding-test",
    enabled: true,
    limits: {
      dailyTokensPerUser: 100_000,
      dailyTokensPerWorkspace: 1_000_000,
      maxConcurrentStreamsPerUser: 2,
      maxInputChars: 50_000,
      maxOutputTokens: 2_048,
      requestsPerMinutePerUser: 10,
    },
    redisUrl: "redis://redis:6379",
    requestTimeoutMs: 60_000,
  };
}

function request() {
  return new Request("http://localhost/api/ai/capabilities", {
    headers: { Cookie: "notion_editor_session=session-token" },
  });
}
