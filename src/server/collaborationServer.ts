import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import type WebSocket from "ws";
import {
  authorizeCollaborationRequest,
  isAllowedCollaborationOrigin,
  type CollaborationAuthorizationResult,
} from "./collaborationAuthorization";
import type { PersistFromCollaborationResult } from "./collaborationMaterializer";
import type { EditorDocument } from "../features/editor/model/block";
import type { DocumentAccess } from "../shared/documentAccess";
import type { WorkspaceAccessInvalidationSource } from "./workspaceAccessNotifications";

interface CollaborationServerAuthStore {
  getUserBySessionToken(token: string): Promise<{ id: string } | null>;
}

interface CollaborationServerDocumentAuthorization {
  requireWorkspaceDocumentAction(
    userId: string,
    workspaceId: string,
    documentId: string,
    action: "write",
  ): Promise<DocumentAccess>;
}

type SetupConnection = (
  socket: WebSocket,
  request: IncomingMessage,
  options: { docName: string },
) => void;

interface CollaborationServerOptions {
  accessInvalidations?: WorkspaceAccessInvalidationSource;
  allowedOrigins: string[];
  applyDocumentToRoom?: (
    roomName: string,
    document: EditorDocument,
  ) => Promise<PersistFromCollaborationResult | null>;
  authStore: CollaborationServerAuthStore;
  flushRooms?: () => Promise<void>;
  flushRoom?: (roomName: string) => Promise<PersistFromCollaborationResult | null>;
  internalToken?: string;
  prepareRoom?: (roomName: string) => Promise<void>;
  setupConnection: SetupConnection;
  documentAuthorization: CollaborationServerDocumentAuthorization;
}

function toRequest(request: IncomingMessage) {
  const host = request.headers.host ?? "localhost";
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) {
      value.forEach((item) => headers.append(name, item));
    } else if (value !== undefined) {
      headers.set(name, value);
    }
  }

  return new Request(`http://${host}${request.url ?? "/"}`, { headers });
}

function rejectUpgrade(socket: Duplex, status: number, message: string) {
  const body = Buffer.from(message, "utf8");
  socket.write([
    `HTTP/1.1 ${status} ${status === 401 ? "Unauthorized" : status === 403 ? "Forbidden" : "Bad Request"}`,
    "Connection: close",
    "Content-Type: text/plain; charset=utf-8",
    `Content-Length: ${body.byteLength}`,
    "",
    message,
  ].join("\r\n"));
  socket.destroy();
}

export function createCollaborationServer({
  accessInvalidations,
  allowedOrigins,
  applyDocumentToRoom,
  authStore,
  flushRooms,
  flushRoom,
  internalToken,
  prepareRoom,
  setupConnection,
  documentAuthorization,
}: CollaborationServerOptions) {
  const webSocketServer = new WebSocketServer({ noServer: true });
  const connections = new Map<WebSocket, { userId: string; workspaceId: string }>();
  const server = createServer(async (request, response) => {
    const internal = await handleInternalFlushRequest(request, response, {
      flushRoom,
      internalToken,
    });
    if (internal) {
      return;
    }
    const applied = await handleInternalApplyRequest(request, response, {
      applyDocumentToRoom,
      internalToken,
    });
    if (applied) {
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ service: "collaboration", status: "ok" }));
  });

  function handleInvalidation(event: { userId: string | null; workspaceId: string }) {
    for (const [socket, info] of connections) {
      if (info.workspaceId !== event.workspaceId) continue;
      if (event.userId !== null && info.userId !== event.userId) continue;
      socket.close(4403, "Access revoked");
      connections.delete(socket);
    }
  }

  accessInvalidations?.on("invalidation", handleInvalidation);

  server.on("upgrade", (request, socket, head) => {
    void (async () => {
      if (!isAllowedCollaborationOrigin(request.headers.origin, allowedOrigins)) {
        rejectUpgrade(socket, 403, "协作请求来源不受信任");
        return;
      }

      let authorization: CollaborationAuthorizationResult;
      try {
        authorization = await authorizeCollaborationRequest(toRequest(request), {
          authStore,
          documentAuthorization,
        });
      } catch {
        rejectUpgrade(socket, 403, "协作授权失败");
        return;
      }
      if (!authorization.ok) {
        rejectUpgrade(socket, authorization.status, authorization.message);
        return;
      }

      const docName = authorization.roomName;
      try {
        await prepareRoom?.(docName);
      } catch {
        rejectUpgrade(socket, 503, "协作房间暂时不可用");
        return;
      }

      webSocketServer.handleUpgrade(request, socket, head, (webSocket) => {
        connections.set(webSocket, {
          userId: authorization.userId,
          workspaceId: authorization.access.workspaceId,
        });
        webSocket.on("close", () => {
          connections.delete(webSocket);
        });
        setupConnection(webSocket, request, {
          docName,
        });
      });
    })();
  });

  return {
    connections,
    server,
    async close() {
      accessInvalidations?.removeAllListeners();
      for (const client of webSocketServer.clients) {
        client.terminate();
      }
      connections.clear();
      await flushRooms?.();
      webSocketServer.close();
      if (!server.listening) {
        return;
      }
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
    async listen(port: number, host: string) {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      return server.address() as AddressInfo;
    },
  };
}

interface InternalFlushOptions {
  flushRoom?: (roomName: string) => Promise<PersistFromCollaborationResult | null>;
  internalToken?: string;
}

const INTERNAL_FLUSH_PATH = /^\/internal\/rooms\/([^/]+)\/flush$/;
const INTERNAL_APPLY_PATH = /^\/internal\/rooms\/([^/]+)\/apply$/;

interface InternalApplyOptions {
  applyDocumentToRoom?: (
    roomName: string,
    document: EditorDocument,
  ) => Promise<PersistFromCollaborationResult | null>;
  internalToken?: string;
}

async function handleInternalFlushRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: InternalFlushOptions,
): Promise<boolean> {
  if (request.method !== "POST" || !options.flushRoom) {
    return false;
  }
  const host = request.headers.host ?? "localhost";
  const url = new URL(request.url ?? "/", `http://${host}`);
  const match = INTERNAL_FLUSH_PATH.exec(url.pathname);
  if (!match) {
    return false;
  }
  if (!options.internalToken || request.headers["x-internal-token"] !== options.internalToken) {
    respondJson(response, 401, { error: "internal token required" });
    return true;
  }
  const roomName = decodeURIComponent(match[1]);
  try {
    const result = await options.flushRoom(roomName);
    if (!result) {
      respondJson(response, 404, { error: "room has nothing to flush" });
      return true;
    }
    respondJson(response, 200, result);
    return true;
  } catch (error) {
    respondJson(
      response,
      500,
      { error: error instanceof Error ? error.message : "flush failed" },
    );
    return true;
  }
}

async function handleInternalApplyRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: InternalApplyOptions,
): Promise<boolean> {
  if (request.method !== "POST" || !options.applyDocumentToRoom) {
    return false;
  }
  const host = request.headers.host ?? "localhost";
  const url = new URL(request.url ?? "/", `http://${host}`);
  const match = INTERNAL_APPLY_PATH.exec(url.pathname);
  if (!match) {
    return false;
  }
  if (!options.internalToken || request.headers["x-internal-token"] !== options.internalToken) {
    respondJson(response, 401, { error: "internal token required" });
    return true;
  }
  const roomName = decodeURIComponent(match[1]);
  let body: string;
  try {
    body = await readRequestBody(request);
  } catch {
    respondJson(response, 400, { error: "请求体读取失败" });
    return true;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    respondJson(response, 400, { error: "请求 JSON 格式不正确" });
    return true;
  }
  const document = payload && typeof payload === "object" && "document" in payload
    ? (payload as { document: unknown }).document
    : undefined;
  if (!isEditorDocumentLike(document)) {
    respondJson(response, 400, { error: "文档结构不正确" });
    return true;
  }
  try {
    const result = await options.applyDocumentToRoom(roomName, document);
    if (!result) {
      respondJson(response, 404, { error: "room has nothing to flush" });
      return true;
    }
    respondJson(response, 200, result);
    return true;
  } catch (error) {
    respondJson(
      response,
      500,
      { error: error instanceof Error ? error.message : "apply failed" },
    );
    return true;
  }
}

function isEditorDocumentLike(value: unknown): value is EditorDocument {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.id === "string"
    && typeof record.title === "string"
    && typeof record.updatedAt === "number"
    && Array.isArray(record.blocks);
}

function readRequestBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    request.on("data", (chunk) => {
      data += chunk.toString();
    });
    request.on("end", () => resolve(data));
    request.on("error", reject);
  });
}

function respondJson(
  response: ServerResponse,
  status: number,
  body: unknown,
) {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(payload.byteLength),
  });
  response.end(payload);
}
