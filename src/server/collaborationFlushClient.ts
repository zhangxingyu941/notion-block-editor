import type { PersistFromCollaborationResult } from "./collaborationMaterializer";

export interface CollaborationFlushClient {
  flushRoom(roomName: string): Promise<PersistFromCollaborationResult | null>;
}

export interface HttpCollaborationFlushClientOptions {
  baseUrl: string;
  token: string;
}

/**
 * 通过内部 HTTP 路由 POST /internal/rooms/:room/flush 触发协同服立即落库。
 * 用 X-Internal-Token 头与协同服共享密钥。返回 null 表示房间当前无可落库内容。
 */
export function createHttpCollaborationFlushClient(
  options: HttpCollaborationFlushClientOptions,
): CollaborationFlushClient {
  return {
    flushRoom: async (roomName) => {
      const url = `${options.baseUrl.replace(/\/$/, "")}/internal/rooms/${encodeURIComponent(roomName)}/flush`;
      let response: Response;
      try {
        response = await fetch(url, {
          method: "POST",
          headers: {
            "X-Internal-Token": options.token,
          },
        });
      } catch {
        throw new Error("协同服务暂时不可用");
      }
      if (response.status === 404) {
        return null;
      }
      if (!response.ok) {
        const message = await response.text().catch(() => "");
        throw new Error(`协同服务落库失败: ${response.status} ${message}`.trim());
      }
      const payload = await response.json().catch(() => null) as
        | PersistFromCollaborationResult
        | null;
      if (!payload || typeof payload.revision !== "number" || typeof payload.updatedAt !== "number") {
        throw new Error("协同服务返回无效响应");
      }
      return payload;
    },
  };
}

export interface StaticCollaborationFlushClientOptions {
  baseUrl: string;
  token?: string;
}

export function createCollaborationFlushClientFromEnvironment(
  environment: Record<string, string | undefined> = process.env,
): CollaborationFlushClient | null {
  const baseUrl = environment.COLLAB_INTERNAL_URL?.trim();
  const token = environment.COLLAB_INTERNAL_TOKEN?.trim();
  if (!baseUrl || !token) {
    return null;
  }
  return createHttpCollaborationFlushClient({ baseUrl, token });
}
