import { NextResponse } from "next/server";
import { aiErrorResponse, AiDomainError } from "@/server/ai/aiErrors";
import {
  AiTaskCommitService,
  parseAiTaskCommitRequest,
} from "@/server/ai/aiTaskCommit";
import { DocumentNotFoundError } from "@/server/documentAuthorization";
import { getSessionToken } from "@/server/sessionCookie";

interface AiTaskCommitAuthStore {
  getUserBySessionToken(token: string): Promise<{ id: string } | null>;
}

interface AiTaskCommitHandlerDependencies {
  authStore: AiTaskCommitAuthStore;
  service: Pick<AiTaskCommitService, "commit">;
}

export function createAiTaskCommitHandlers({
  authStore,
  service,
}: AiTaskCommitHandlerDependencies) {
  return {
    async POST(request: Request, workspaceId: string) {
      const user = await authStore.getUserBySessionToken(getSessionToken(request));
      if (!user) return authenticationRequiredResponse();

      const idempotencyKey = request.headers.get("Idempotency-Key")?.trim();
      if (!idempotencyKey) return aiErrorResponse(new AiDomainError("invalid_model_output"));

      const payload = await request.json().catch(() => null);
      try {
        return NextResponse.json(await service.commit(
          parseAiTaskCommitRequest(payload, idempotencyKey),
          user,
          workspaceId,
        ));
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
