import { NextResponse } from "next/server";
import { aiErrorResponse, AiDomainError } from "@/server/ai/aiErrors";
import { aiSseResponse } from "@/server/ai/aiSse";
import {
  AiTaskExtractionService,
  parseAiTaskExtractionRequest,
} from "@/server/ai/aiTaskExtraction";
import { DocumentNotFoundError } from "@/server/documentAuthorization";
import { getSessionToken } from "@/server/sessionCookie";

interface AiTaskExtractionAuthStore {
  getUserBySessionToken(token: string): Promise<{ id: string } | null>;
}

interface AiTaskExtractionHandlerDependencies {
  authStore: AiTaskExtractionAuthStore;
  createService(userId: string): Promise<Pick<AiTaskExtractionService, "prepare" | "stream"> | null>;
}

export function createAiTaskExtractionHandlers({
  authStore,
  createService,
}: AiTaskExtractionHandlerDependencies) {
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
          parseAiTaskExtractionRequest(payload, idempotencyKey),
          user,
          workspaceId,
        );
        return aiSseResponse(service.stream(prepared, request.signal));
      } catch (error) {
        return aiErrorResponse(normalizeRouteError(error));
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

function normalizeRouteError(error: unknown) {
  if (error instanceof AiDomainError) return error;
  if (error instanceof DocumentNotFoundError) return new AiDomainError("resource_not_found");
  return new AiDomainError("provider_unavailable", { cause: error });
}
