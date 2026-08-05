import type { EditorDocument } from "../features/editor/model/block";
import type { PersistFromCollaborationResult } from "./collaborationMaterializer";
import type { CollaborationFlushClient } from "./collaborationFlushClient";

export interface CollaborationDocumentWriter {
  applyDocumentToRoom(
    roomName: string,
    document: EditorDocument,
  ): Promise<PersistFromCollaborationResult | null>;
}

export interface HttpCollaborationDocumentWriterOptions {
  baseUrl: string;
  token: string;
}

/**
 * 通过协同服内部 HTTP 路由 POST /internal/rooms/:room/apply 写入房间 Y.Doc。
 * 用 X-Internal-Token 头与协同服共享密钥；写入后协同服立即 flush 落库，
 * 返回新 revision/updatedAt。返回 null 表示房间无待落库内容。
 */
export function createHttpCollaborationDocumentWriter(
  options: HttpCollaborationDocumentWriterOptions,
): CollaborationDocumentWriter {
  return {
    applyDocumentToRoom: async (roomName, document) => {
      const url = `${options.baseUrl.replace(/\/$/, "")}/internal/rooms/${encodeURIComponent(roomName)}/apply`;
      let response: Response;
      try {
        response = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Token": options.token,
          },
          body: JSON.stringify({ document }),
        });
      } catch {
        throw new Error("协同服务暂时不可用");
      }
      if (response.status === 404) {
        return null;
      }
      if (!response.ok) {
        const message = await response.text().catch(() => "");
        throw new Error(`协同服务写入失败: ${response.status} ${message}`.trim());
      }
      const payload = await response.json().catch(() => null) as
        | PersistFromCollaborationResult
        | null;
      if (!payload
        || typeof payload.revision !== "number"
        || typeof payload.updatedAt !== "number") {
        throw new Error("协同服务返回无效响应");
      }
      return payload;
    },
  };
}

export function createCollaborationDocumentWriterFromEnvironment(
  environment: Record<string, string | undefined> = process.env,
): CollaborationDocumentWriter | null {
  const baseUrl = environment.COLLAB_INTERNAL_URL?.trim();
  const token = environment.COLLAB_INTERNAL_TOKEN?.trim();
  if (!baseUrl || !token) {
    return null;
  }
  return createHttpCollaborationDocumentWriter({ baseUrl, token });
}

/**
 * 共享同一个 fetch 实现，方便 flush 与 apply 复用环境配置。
 */
export type { CollaborationFlushClient };
