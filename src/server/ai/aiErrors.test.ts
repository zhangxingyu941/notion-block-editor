import { describe, expect, it } from "vitest";
import {
  AI_ERROR_CODES,
  AiDomainError,
  aiErrorResponse,
} from "./aiErrors";

describe("AI stable errors", () => {
  it("defines every public M10 error exactly once", () => {
    expect(AI_ERROR_CODES).toEqual([
      "ai_disabled",
      "resource_not_found",
      "source_changed",
      "permission_changed",
      "input_too_large",
      "rate_limited",
      "quota_exhausted",
      "provider_unavailable",
      "invalid_model_output",
      "provider_timeout",
    ]);
    expect(new Set(AI_ERROR_CODES).size).toBe(AI_ERROR_CODES.length);
  });

  it("maps provider failures without exposing provider details", async () => {
    const error = new AiDomainError("provider_unavailable", {
      cause: new Error("provider-secret response body"),
    });
    const response = aiErrorResponse(error);

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({
      code: "provider_unavailable",
      error: "AI 服务暂时不可用",
      retryable: true,
    });
  });

  it("includes only a bounded retry time for rate limiting", async () => {
    const response = aiErrorResponse(new AiDomainError("rate_limited", {
      retryAfterSeconds: 12.8,
    }));

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("13");
    await expect(response.json()).resolves.toEqual({
      code: "rate_limited",
      error: "AI 请求过于频繁，请稍后重试",
      retryable: true,
      retryAfterSeconds: 13,
    });
  });

  it("uses non-retryable conflict and validation semantics", () => {
    expect(new AiDomainError("source_changed")).toMatchObject({
      code: "source_changed",
      retryable: false,
      status: 409,
    });
    expect(new AiDomainError("input_too_large")).toMatchObject({
      code: "input_too_large",
      retryable: false,
      status: 413,
    });
  });
});
