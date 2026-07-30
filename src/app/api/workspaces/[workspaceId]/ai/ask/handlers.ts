import { NextResponse } from "next/server";
import { AiDomainError, aiErrorResponse } from "@/server/ai/aiErrors";
import { aiSseResponse } from "@/server/ai/aiSse";
import {
  AiWorkspaceQaService,
  parseAiWorkspaceQaRequest,
} from "@/server/ai/aiWorkspaceQa";
import { getSessionToken } from "@/server/sessionCookie";

interface AiWorkspaceQaAuthStore {
  getUserBySessionToken(token: string): Promise<{ id: string } | null>;
}

interface AiWorkspaceQaHandlerDependencies {
  authStore: AiWorkspaceQaAuthStore;
  createService(userId: string): Promise<Pick<AiWorkspaceQaService, "prepare" | "stream"> | null>;
}

export function createAiWorkspaceQaHandlers({
  authStore,
  createService,
}: AiWorkspaceQaHandlerDependencies) {
  return {
    async POST(request: Request, workspaceId: string) {
      const user = await authStore.getUserBySessionToken(getSessionToken(request));
      if (!user) return authenticationRequiredResponse();
      const service = await createService(user.id).catch(() => null);
      if (!service) return aiErrorResponse(new AiDomainError("ai_personal_config_required"));

      const idempotencyKey = request.headers.get("Idempotency-Key")?.trim();
      if (!idempotencyKey) return aiErrorResponse(new AiDomainError("invalid_model_output"));
      const payload = await request.json().catch(() => null);
      try {
        const prepared = await service.prepare(
          parseAiWorkspaceQaRequest(payload, idempotencyKey),
          user,
          workspaceId,
        );
        if (prepared.disposition !== "answer") return NextResponse.json(prepared);
        return aiSseResponse(service.stream(prepared, request.signal));
      } catch (error) {
        return aiErrorResponse(normalizeError(error));
      }
    },
  };
}

function authenticationRequiredResponse() {
  return NextResponse.json({
    code: "authentication_required",
    error: "Authentication required",
  }, { status: 401 });
}

function normalizeError(error: unknown) {
  return error instanceof AiDomainError
    ? error
    : new AiDomainError("provider_unavailable", { cause: error });
}
