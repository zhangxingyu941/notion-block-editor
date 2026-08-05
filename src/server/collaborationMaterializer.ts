import type * as Y from "yjs";
import { materializeDocumentFromYDoc } from "../features/editor/collaboration/materializeYjsDocument";
import type { PostgresDocumentStore } from "./postgresDocumentStore";

export type CollaborationMaterializeMode = "off" | "shadow" | "on";

export interface PersistFromCollaborationResult {
  revision: number;
  updatedAt: number;
}

export interface RoomMaterializeContext {
  documentId: string;
  editorUserId?: string;
  workspaceId: string;
  ydoc: Y.Doc;
}

export interface CollaborationMaterializerOptions {
  debounceMs?: number;
  documentStore: PostgresDocumentStore;
  maxDelayMs?: number;
  mode?: CollaborationMaterializeMode;
}

/**
 * 协同文持久化调度器：把已合并的 Yjs 文档落库到 editor_documents。
 * 每个房间一个串行任务，编辑事件触发防抖落库（首次延迟 debounceMs，最长 maxDelayMs）。
 * mode=off 不落库；shadow 只占位不写库；on 真正落库。空文档（物化返回 null）跳过。
 */
export class CollaborationMaterializer {
  private readonly documentStore: PostgresDocumentStore;
  private readonly mode: CollaborationMaterializeMode;
  private readonly rooms = new Map<string, RoomTask>();
  readonly debounceMs: number;
  readonly maxDelayMs: number;

  constructor(options: CollaborationMaterializerOptions) {
    this.documentStore = options.documentStore;
    this.mode = options.mode ?? "off";
    this.debounceMs = options.debounceMs ?? 2000;
    this.maxDelayMs = options.maxDelayMs ?? 10000;
  }

  get pendingRoomCount(): number {
    return this.rooms.size;
  }

  schedule(roomName: string, context: RoomMaterializeContext): void {
    if (this.mode === "off") {
      return;
    }
    let task = this.rooms.get(roomName);
    if (!task) {
      task = new RoomTask(roomName, context, this);
      this.rooms.set(roomName, task);
    } else {
      task.update(context);
    }
    task.schedule();
  }

  async flushAll(): Promise<void> {
    const tasks = [...this.rooms.values()];
    this.rooms.clear();
    await Promise.all(tasks.map((task) => task.flush()));
  }

  /**
   * 立即落库指定房间当前的 ydoc，返回新 revision/updatedAt。
   * 没有待落库任务或物化为空文档时返回 null。
   */
  async flushRoom(roomName: string): Promise<PersistFromCollaborationResult | null> {
    const task = this.rooms.get(roomName);
    if (!task) {
      return null;
    }
    return task.flush();
  }

  async persist(context: RoomMaterializeContext): Promise<PersistFromCollaborationResult | null> {
    if (this.mode === "shadow") {
      return null;
    }
    const document = materializeDocumentFromYDoc(context.ydoc, context.documentId);
    if (!document) {
      return null;
    }
    return this.documentStore.persistFromCollaboration({
      document,
      documentId: context.documentId,
      editorUserId: context.editorUserId,
      workspaceId: context.workspaceId,
    });
  }

  remove(roomName: string): void {
    this.rooms.delete(roomName);
  }
}

class RoomTask {
  private dirty = false;
  private firstScheduledAt = 0;
  private inFlight: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private context: RoomMaterializeContext;

  constructor(
    readonly roomName: string,
    context: RoomMaterializeContext,
    private readonly materializer: CollaborationMaterializer,
  ) {
    this.context = context;
  }

  update(context: RoomMaterializeContext): void {
    this.context = context;
    this.dirty = true;
  }

  schedule(): void {
    this.dirty = true;
    if (this.timer || this.inFlight) {
      return;
    }
    if (this.firstScheduledAt === 0) {
      this.firstScheduledAt = Date.now();
    }
    const elapsed = Date.now() - this.firstScheduledAt;
    const delay = Math.max(0, Math.min(this.materializer.debounceMs, this.materializer.maxDelayMs - elapsed));
    this.timer = setTimeout(() => void this.execute(), delay);
  }

  private async execute(): Promise<void> {
    this.timer = null;
    if (this.inFlight) {
      return;
    }
    const run = async () => {
      try {
        do {
          this.dirty = false;
          await this.materializer.persist(this.context);
        } while (this.dirty);
      } catch {
        // 持久化失败不应阻断协同；下一次编辑事件会重新调度
      } finally {
        this.inFlight = null;
      }
    };
    this.inFlight = run();
    await this.inFlight;
    if (this.timer === null && this.dirty) {
      this.schedule();
    }
  }

  async flush(): Promise<PersistFromCollaborationResult | null> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      await this.inFlight;
    }
    try {
      return await this.materializer.persist(this.context);
    } catch {
      // 忽略关闭时的持久化错误
      return null;
    }
  }
}
