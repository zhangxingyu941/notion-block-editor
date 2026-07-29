import { describe, expect, it } from "vitest";
import { readAiConfig } from "./aiConfig";

const completeEnvironment = {
  AI_API_KEY: "provider-secret",
  AI_BASE_URL: "http://fake-ai:4010/v1/",
  AI_CHAT_MODEL: "chat-test",
  AI_EMBEDDING_MODEL: "embedding-test",
  AI_ENABLED: "true",
  REDIS_URL: "redis://redis:6379",
};

describe("readAiConfig", () => {
  it("keeps AI disabled unless every required service setting is present", () => {
    expect(readAiConfig({ AI_ENABLED: "true" })).toEqual({
      enabled: false,
      limits: {
        dailyTokensPerUser: 100_000,
        dailyTokensPerWorkspace: 1_000_000,
        maxConcurrentStreamsPerUser: 2,
        maxInputChars: 50_000,
        maxOutputTokens: 2_048,
        requestsPerMinutePerUser: 10,
      },
      reason: "incomplete_configuration",
    });
  });

  it("returns normalized provider settings and numeric defaults", () => {
    expect(readAiConfig(completeEnvironment)).toEqual({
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
    });
  });

  it("accepts explicit positive integer limits", () => {
    const config = readAiConfig({
      ...completeEnvironment,
      AI_DAILY_TOKENS_PER_USER: "900",
      AI_DAILY_TOKENS_PER_WORKSPACE: "1900",
      AI_MAX_CONCURRENT_STREAMS_PER_USER: "3",
      AI_MAX_INPUT_CHARS: "700",
      AI_MAX_OUTPUT_TOKENS: "80",
      AI_REQUEST_TIMEOUT_MS: "1500",
      AI_REQUESTS_PER_MINUTE_PER_USER: "4",
    });

    expect(config).toMatchObject({
      enabled: true,
      limits: {
        dailyTokensPerUser: 900,
        dailyTokensPerWorkspace: 1900,
        maxConcurrentStreamsPerUser: 3,
        maxInputChars: 700,
        maxOutputTokens: 80,
        requestsPerMinutePerUser: 4,
      },
      requestTimeoutMs: 1500,
    });
  });

  it.each(["0", "-1", "1.5", "words", ""])(
    "rejects an invalid positive integer value %j",
    (value) => {
      expect(() => readAiConfig({
        ...completeEnvironment,
        AI_MAX_INPUT_CHARS: value,
      })).toThrow("AI_MAX_INPUT_CHARS must be a positive integer");
    },
  );

  it("rejects a non-HTTPS production provider", () => {
    expect(() => readAiConfig({
      ...completeEnvironment,
      AI_BASE_URL: "http://provider.example/v1",
      NODE_ENV: "production",
    })).toThrow("AI_BASE_URL must use HTTPS in production");
  });

  it("rejects public HTTP providers outside production too", () => {
    expect(() => readAiConfig({
      ...completeEnvironment,
      AI_BASE_URL: "http://provider.example/v1",
    })).toThrow("AI_BASE_URL HTTP is limited to local development services");
  });

  it("does not validate unused secrets while the feature flag is off", () => {
    expect(readAiConfig({
      AI_BASE_URL: "not-a-url",
      AI_ENABLED: "false",
    })).toMatchObject({ enabled: false, reason: "feature_flag_off" });
  });
});
