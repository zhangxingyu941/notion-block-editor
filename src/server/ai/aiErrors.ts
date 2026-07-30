import { NextResponse } from "next/server";

export const AI_ERROR_CODES = [
  "ai_disabled",
  "ai_personal_config_required",
  "embedding_unavailable",
  "invalid_provider_config",
  "provider_authentication_failed",
  "provider_protocol_error",
  "resource_not_found",
  "source_changed",
  "permission_changed",
  "input_too_large",
  "rate_limited",
  "quota_exhausted",
  "provider_unavailable",
  "invalid_model_output",
  "provider_timeout",
] as const;

export type AiErrorCode = typeof AI_ERROR_CODES[number];

interface AiErrorDefinition {
  message: string;
  retryable: boolean;
  status: number;
}

const DEFINITIONS: Record<AiErrorCode, AiErrorDefinition> = {
  ai_personal_config_required: {
    message: "Personal Chat configuration is required",
    retryable: false,
    status: 409,
  },
  embedding_unavailable: {
    message: "Shared embedding service is unavailable",
    retryable: true,
    status: 503,
  },
  invalid_provider_config: {
    message: "The Chat provider configuration is invalid",
    retryable: false,
    status: 400,
  },
  provider_authentication_failed: {
    message: "The Chat provider rejected the configured API key",
    retryable: false,
    status: 401,
  },
  provider_protocol_error: {
    message: "The Chat provider returned an incompatible response",
    retryable: false,
    status: 502,
  },
  ai_disabled: { message: "AI 功能当前未启用", retryable: false, status: 503 },
  resource_not_found: { message: "资源不存在或无法访问", retryable: false, status: 404 },
  source_changed: { message: "来源内容已发生变化", retryable: false, status: 409 },
  permission_changed: { message: "资源权限已发生变化", retryable: false, status: 409 },
  input_too_large: { message: "输入内容超过允许范围", retryable: false, status: 413 },
  rate_limited: { message: "AI 请求过于频繁，请稍后重试", retryable: true, status: 429 },
  quota_exhausted: { message: "今日 AI 使用额度已用完", retryable: false, status: 429 },
  provider_unavailable: { message: "AI 服务暂时不可用", retryable: true, status: 502 },
  invalid_model_output: { message: "AI 返回了无效结果", retryable: false, status: 502 },
  provider_timeout: { message: "AI 服务响应超时", retryable: true, status: 504 },
};

interface AiDomainErrorOptions {
  cause?: unknown;
  retryAfterSeconds?: number;
}

export class AiDomainError extends Error {
  readonly code: AiErrorCode;
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;
  readonly status: number;

  constructor(code: AiErrorCode, options: AiDomainErrorOptions = {}) {
    const definition = DEFINITIONS[code];
    super(definition.message);
    this.name = "AiDomainError";
    this.code = code;
    this.retryable = definition.retryable;
    this.retryAfterSeconds = normalizeRetryAfter(options.retryAfterSeconds);
    this.status = definition.status;
    if (options.cause !== undefined) {
      Object.defineProperty(this, "cause", {
        configurable: true,
        value: options.cause,
      });
    }
  }
}

export function aiErrorResponse(error: AiDomainError) {
  const headers = error.retryAfterSeconds === undefined
    ? undefined
    : { "Retry-After": String(error.retryAfterSeconds) };
  return NextResponse.json({
    code: error.code,
    error: error.message,
    retryable: error.retryable,
    ...(error.retryAfterSeconds === undefined
      ? {}
      : { retryAfterSeconds: error.retryAfterSeconds }),
  }, {
    headers,
    status: error.status,
  });
}

function normalizeRetryAfter(value: number | undefined) {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return Math.min(86_400, Math.max(1, Math.ceil(value)));
}
