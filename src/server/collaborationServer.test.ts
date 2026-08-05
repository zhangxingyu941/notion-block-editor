// @vitest-environment node
import type { AddressInfo } from "node:net";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { createCollaborationServer } from "./collaborationServer";
import type { WorkspaceAccessInvalidationSource } from "./workspaceAccessNotifications";

const servers: Array<ReturnType<typeof createCollaborationServer>> = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    socket.terminate();
  }
  for (const collaborationServer of servers.splice(0)) {
    await collaborationServer.close();
  }
});

async function listen(collaborationServer: ReturnType<typeof createCollaborationServer>) {
  await collaborationServer.listen(0, "127.0.0.1");
  const address = collaborationServer.server.address() as AddressInfo;
  return `ws://127.0.0.1:${address.port}/workspace%3Aworkspace-1%3Adocument%3Adocument-1`;
}

function getBaseUrl(collaborationServer: ReturnType<typeof createCollaborationServer>) {
  const address = collaborationServer.server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

function getRejectedStatus(url: string, origin: string) {
  return new Promise<number>((resolve, reject) => {
    const socket = new WebSocket(url, { headers: { Origin: origin } });
    sockets.push(socket);
    socket.once("unexpected-response", (_request, response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    socket.once("open", () => reject(new Error("WebSocket unexpectedly opened")));
    socket.once("error", () => undefined);
  });
}

function createFakeInvalidationSource(): WorkspaceAccessInvalidationSource & { emit(event: { userId: string | null; workspaceId: string }): void } {
  const emitter = new EventEmitter();
  return {
    on: (event: "invalidation", listener: (event: { userId: string | null; workspaceId: string }) => void) => {
      emitter.on(event, listener);
    },
    removeAllListeners: () => {
      emitter.removeAllListeners();
    },
    emit: (event: { userId: string | null; workspaceId: string }) => {
      emitter.emit("invalidation", event);
    },
  };
}

async function waitForClose(socket: WebSocket): Promise<number> {
  return new Promise<number>((resolve) => {
    socket.once("close", (code) => resolve(code));
  });
}

describe("authenticated collaboration server", () => {
  it("rejects untrusted origins before authentication", async () => {
    const authStore = { getUserBySessionToken: vi.fn() };
    const collaborationServer = createCollaborationServer({
      allowedOrigins: ["http://localhost:3000"],
      authStore,
      documentAuthorization: { requireWorkspaceDocumentAction: vi.fn() },
      setupConnection: vi.fn(),
    });
    servers.push(collaborationServer);
    const url = await listen(collaborationServer);

    await expect(getRejectedStatus(url, "https://attacker.example")).resolves.toBe(403);
    expect(authStore.getUserBySessionToken).not.toHaveBeenCalled();
  });

  it("upgrades authorized editors into a workspace-scoped Yjs room", async () => {
    const prepareRoom = vi.fn().mockResolvedValue(undefined);
    const setupConnection = vi.fn((
      socket: WebSocket,
      _request: unknown,
      _options: { docName: string },
    ) => socket.send("ready"));
    const requireWorkspaceDocumentAction = vi.fn().mockResolvedValue({
      canWrite: true,
      role: "editor",
      workspaceId: "workspace-1",
    });
    const collaborationServer = createCollaborationServer({
      allowedOrigins: ["http://localhost:3000"],
      authStore: { getUserBySessionToken: vi.fn().mockResolvedValue({ id: "editor-1" }) },
      documentAuthorization: { requireWorkspaceDocumentAction },
      prepareRoom,
      setupConnection,
    });
    servers.push(collaborationServer);
    const url = await listen(collaborationServer);
    const socket = new WebSocket(url, {
      headers: {
        Cookie: "notion_editor_session=session-token",
        Origin: "http://localhost:3000",
      },
    });
    sockets.push(socket);

    await expect(new Promise<string>((resolve, reject) => {
      socket.once("message", (message) => resolve(message.toString()));
      socket.once("error", reject);
    })).resolves.toBe("ready");
    expect(setupConnection).toHaveBeenCalledTimes(1);
    expect(setupConnection.mock.calls[0][2]).toEqual({
      docName: "workspace:workspace-1:document:document-1",
    });
    expect(prepareRoom).toHaveBeenCalledWith("workspace:workspace-1:document:document-1");
    expect(requireWorkspaceDocumentAction).toHaveBeenCalledWith(
      "editor-1",
      "workspace-1",
      "document-1",
      "write",
    );
    expect(prepareRoom.mock.invocationCallOrder[0]).toBeLessThan(setupConnection.mock.invocationCallOrder[0]);
  });

  it("rejects viewers before preparing a room", async () => {
    const prepareRoom = vi.fn();
    const setupConnection = vi.fn();
    const collaborationServer = createCollaborationServer({
      allowedOrigins: ["http://localhost:3000"],
      authStore: { getUserBySessionToken: vi.fn().mockResolvedValue({ id: "viewer-1" }) },
      documentAuthorization: {
        requireWorkspaceDocumentAction: vi.fn().mockRejectedValue(new Error("viewer denied")),
      },
      prepareRoom,
      setupConnection,
    });
    servers.push(collaborationServer);
    const url = await listen(collaborationServer);

    await expect(getRejectedStatus(url, "http://localhost:3000")).resolves.toBe(403);
    expect(prepareRoom).not.toHaveBeenCalled();
    expect(setupConnection).not.toHaveBeenCalled();
  });

  it("flushes pending rooms during graceful shutdown", async () => {
    const flushRooms = vi.fn().mockResolvedValue(undefined);
    const collaborationServer = createCollaborationServer({
      allowedOrigins: ["http://localhost:3000"],
      authStore: { getUserBySessionToken: vi.fn() },
      documentAuthorization: { requireWorkspaceDocumentAction: vi.fn() },
      flushRooms,
      setupConnection: vi.fn(),
    });

    await collaborationServer.close();

    expect(flushRooms).toHaveBeenCalledOnce();
  });

  it("closes only the invalidated user sockets", async () => {
    const invalidations = createFakeInvalidationSource();
    const requireWorkspaceDocumentAction = vi.fn().mockResolvedValue({
      canWrite: true,
      role: "editor",
      workspaceId: "workspace-1",
    });
    const setupConnection = vi.fn((
      socket: WebSocket,
      _request: unknown,
      _options: { docName: string },
    ) => socket.send("ready"));
    const collaborationServer = createCollaborationServer({
      accessInvalidations: invalidations,
      allowedOrigins: ["http://localhost:3000"],
      authStore: { getUserBySessionToken: vi.fn().mockResolvedValue({ id: "user-1" }) },
      documentAuthorization: { requireWorkspaceDocumentAction },
      setupConnection,
    });
    servers.push(collaborationServer);
    const url = await listen(collaborationServer);

    const first = new WebSocket(url, {
      headers: {
        Cookie: "notion_editor_session=session-token",
        Origin: "http://localhost:3000",
      },
    });
    sockets.push(first);
    await new Promise<string>((resolve, reject) => {
      first.once("message", (message) => resolve(message.toString()));
      first.once("error", reject);
    });

    // Override auth for second user
    requireWorkspaceDocumentAction.mockResolvedValue({
      canWrite: true,
      role: "editor",
      workspaceId: "workspace-1",
    });
    collaborationServer.connections.set(first, { userId: "user-1", workspaceId: "workspace-1" });

    // Create a second connection tracked as user-2
    const second = new WebSocket(url, {
      headers: {
        Cookie: "notion_editor_session=session-token-2",
        Origin: "http://localhost:3000",
      },
    });
    sockets.push(second);
    await new Promise<string>((resolve, reject) => {
      second.once("message", (message) => resolve(message.toString()));
      second.once("error", reject);
    });

    // Manually track second as user-2
    for (const [socket] of collaborationServer.connections) {
      if (socket !== first) {
        collaborationServer.connections.set(socket, { userId: "user-2", workspaceId: "workspace-1" });
      }
    }

    invalidations.emit({ userId: "user-1", workspaceId: "workspace-1" });

    await expect(waitForClose(first)).resolves.toBe(4403);
    expect(second.readyState).toBe(WebSocket.OPEN);
  });

  it("closes all workspace connections on workspace-level invalidation", async () => {
    const invalidations = createFakeInvalidationSource();
    const requireWorkspaceDocumentAction = vi.fn().mockResolvedValue({
      canWrite: true,
      role: "editor",
      workspaceId: "workspace-1",
    });
    const setupConnection = vi.fn((
      socket: WebSocket,
      _request: unknown,
      _options: { docName: string },
    ) => socket.send("ready"));

    const userByToken = new Map<string, string>([
      ["session-token", "user-1"],
      ["session-token-2", "user-2"],
    ]);
    const authStore = {
      getUserBySessionToken: vi.fn(async (token: string) => {
        const id = userByToken.get(token);
        return id ? { id } : null;
      }),
    };

    const collaborationServer = createCollaborationServer({
      accessInvalidations: invalidations,
      allowedOrigins: ["http://localhost:3000"],
      authStore,
      documentAuthorization: { requireWorkspaceDocumentAction },
      setupConnection,
    });
    servers.push(collaborationServer);
    const url = await listen(collaborationServer);

    const first = new WebSocket(url, {
      headers: {
        Cookie: "notion_editor_session=session-token",
        Origin: "http://localhost:3000",
      },
    });
    sockets.push(first);
    await new Promise<string>((resolve, reject) => {
      first.once("message", (message) => resolve(message.toString()));
      first.once("error", reject);
    });

    const second = new WebSocket(url, {
      headers: {
        Cookie: "notion_editor_session=session-token-2",
        Origin: "http://localhost:3000",
      },
    });
    sockets.push(second);
    await new Promise<string>((resolve, reject) => {
      second.once("message", (message) => resolve(message.toString()));
      second.once("error", reject);
    });

    const firstClose = waitForClose(first);
    const secondClose = waitForClose(second);

    invalidations.emit({ userId: null, workspaceId: "workspace-1" });

    await expect(firstClose).resolves.toBe(4403);
    await expect(secondClose).resolves.toBe(4403);
  });

  describe("internal flush route", () => {
    function encodeRoom(room: string) {
      return encodeURIComponent(room);
    }

    it("rejects internal flush requests without a matching token", async () => {
      const flushRoom = vi.fn();
      const collaborationServer = createCollaborationServer({
        allowedOrigins: ["http://localhost:3000"],
        authStore: { getUserBySessionToken: vi.fn() },
        documentAuthorization: { requireWorkspaceDocumentAction: vi.fn() },
        flushRoom,
        internalToken: "shared-secret",
        setupConnection: vi.fn(),
      });
      servers.push(collaborationServer);
      await collaborationServer.listen(0, "127.0.0.1");
      const baseUrl = getBaseUrl(collaborationServer);
      const room = "workspace:workspace-1:document:document-1";

      const response = await fetch(
        `${baseUrl}/internal/rooms/${encodeRoom(room)}/flush`,
        {
          method: "POST",
          headers: { "X-Internal-Token": "wrong-token" },
        },
      );

      expect(response.status).toBe(401);
      expect(flushRoom).not.toHaveBeenCalled();
    });

    it("flushes the room and returns the persist result", async () => {
      const flushRoom = vi.fn().mockResolvedValue({ revision: 9, updatedAt: 4321 });
      const collaborationServer = createCollaborationServer({
        allowedOrigins: ["http://localhost:3000"],
        authStore: { getUserBySessionToken: vi.fn() },
        documentAuthorization: { requireWorkspaceDocumentAction: vi.fn() },
        flushRoom,
        internalToken: "shared-secret",
        setupConnection: vi.fn(),
      });
      servers.push(collaborationServer);
      await collaborationServer.listen(0, "127.0.0.1");
      const baseUrl = getBaseUrl(collaborationServer);
      const room = "workspace:workspace-1:document:document-1";

      const response = await fetch(
        `${baseUrl}/internal/rooms/${encodeRoom(room)}/flush`,
        {
          method: "POST",
          headers: { "X-Internal-Token": "shared-secret" },
        },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ revision: 9, updatedAt: 4321 });
      expect(flushRoom).toHaveBeenCalledWith(room);
    });

    it("returns 404 when the room has nothing to flush", async () => {
      const flushRoom = vi.fn().mockResolvedValue(null);
      const collaborationServer = createCollaborationServer({
        allowedOrigins: ["http://localhost:3000"],
        authStore: { getUserBySessionToken: vi.fn() },
        documentAuthorization: { requireWorkspaceDocumentAction: vi.fn() },
        flushRoom,
        internalToken: "shared-secret",
        setupConnection: vi.fn(),
      });
      servers.push(collaborationServer);
      await collaborationServer.listen(0, "127.0.0.1");
      const baseUrl = getBaseUrl(collaborationServer);
      const room = "workspace:workspace-1:document:document-1";

      const response = await fetch(
        `${baseUrl}/internal/rooms/${encodeRoom(room)}/flush`,
        {
          method: "POST",
          headers: { "X-Internal-Token": "shared-secret" },
        },
      );

      expect(response.status).toBe(404);
    });

    it("keeps the health endpoint available alongside the internal route", async () => {
      const collaborationServer = createCollaborationServer({
        allowedOrigins: ["http://localhost:3000"],
        authStore: { getUserBySessionToken: vi.fn() },
        documentAuthorization: { requireWorkspaceDocumentAction: vi.fn() },
        flushRoom: vi.fn(),
        internalToken: "shared-secret",
        setupConnection: vi.fn(),
      });
      servers.push(collaborationServer);
      await collaborationServer.listen(0, "127.0.0.1");
      const baseUrl = getBaseUrl(collaborationServer);

      const response = await fetch(baseUrl);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ service: "collaboration", status: "ok" });
    });
  });

  describe("internal apply route", () => {
    function encodeRoom(room: string) {
      return encodeURIComponent(room);
    }

    function documentPayload() {
      return {
        blocks: [],
        id: "document-1",
        title: "AI 提交",
        updatedAt: 5000,
      };
    }

    it("rejects apply requests without a matching token", async () => {
      const applyDocumentToRoom = vi.fn();
      const collaborationServer = createCollaborationServer({
        allowedOrigins: ["http://localhost:3000"],
        applyDocumentToRoom,
        authStore: { getUserBySessionToken: vi.fn() },
        documentAuthorization: { requireWorkspaceDocumentAction: vi.fn() },
        internalToken: "shared-secret",
        setupConnection: vi.fn(),
      });
      servers.push(collaborationServer);
      await collaborationServer.listen(0, "127.0.0.1");
      const baseUrl = getBaseUrl(collaborationServer);
      const room = "workspace:workspace-1:document:document-1";

      const response = await fetch(
        `${baseUrl}/internal/rooms/${encodeRoom(room)}/apply`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Token": "wrong-token",
          },
          body: JSON.stringify({ document: documentPayload() }),
        },
      );

      expect(response.status).toBe(401);
      expect(applyDocumentToRoom).not.toHaveBeenCalled();
    });

    it("rejects apply requests with a malformed document body", async () => {
      const applyDocumentToRoom = vi.fn();
      const collaborationServer = createCollaborationServer({
        allowedOrigins: ["http://localhost:3000"],
        applyDocumentToRoom,
        authStore: { getUserBySessionToken: vi.fn() },
        documentAuthorization: { requireWorkspaceDocumentAction: vi.fn() },
        internalToken: "shared-secret",
        setupConnection: vi.fn(),
      });
      servers.push(collaborationServer);
      await collaborationServer.listen(0, "127.0.0.1");
      const baseUrl = getBaseUrl(collaborationServer);
      const room = "workspace:workspace-1:document:document-1";

      const response = await fetch(
        `${baseUrl}/internal/rooms/${encodeRoom(room)}/apply`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Token": "shared-secret",
          },
          body: JSON.stringify({ document: { id: "document-1" } }),
        },
      );

      expect(response.status).toBe(400);
      expect(applyDocumentToRoom).not.toHaveBeenCalled();
    });

    it("applies the document and returns the persist result", async () => {
      const applyDocumentToRoom = vi.fn().mockResolvedValue({ revision: 12, updatedAt: 6000 });
      const collaborationServer = createCollaborationServer({
        allowedOrigins: ["http://localhost:3000"],
        applyDocumentToRoom,
        authStore: { getUserBySessionToken: vi.fn() },
        documentAuthorization: { requireWorkspaceDocumentAction: vi.fn() },
        internalToken: "shared-secret",
        setupConnection: vi.fn(),
      });
      servers.push(collaborationServer);
      await collaborationServer.listen(0, "127.0.0.1");
      const baseUrl = getBaseUrl(collaborationServer);
      const room = "workspace:workspace-1:document:document-1";

      const response = await fetch(
        `${baseUrl}/internal/rooms/${encodeRoom(room)}/apply`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Token": "shared-secret",
          },
          body: JSON.stringify({ document: documentPayload() }),
        },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ revision: 12, updatedAt: 6000 });
      expect(applyDocumentToRoom).toHaveBeenCalledWith(room, expect.objectContaining({ id: "document-1" }));
    });

    it("returns 404 when the apply has nothing to persist", async () => {
      const applyDocumentToRoom = vi.fn().mockResolvedValue(null);
      const collaborationServer = createCollaborationServer({
        allowedOrigins: ["http://localhost:3000"],
        applyDocumentToRoom,
        authStore: { getUserBySessionToken: vi.fn() },
        documentAuthorization: { requireWorkspaceDocumentAction: vi.fn() },
        internalToken: "shared-secret",
        setupConnection: vi.fn(),
      });
      servers.push(collaborationServer);
      await collaborationServer.listen(0, "127.0.0.1");
      const baseUrl = getBaseUrl(collaborationServer);
      const room = "workspace:workspace-1:document:document-1";

      const response = await fetch(
        `${baseUrl}/internal/rooms/${encodeRoom(room)}/apply`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Internal-Token": "shared-secret",
          },
          body: JSON.stringify({ document: documentPayload() }),
        },
      );

      expect(response.status).toBe(404);
    });
  });
});
