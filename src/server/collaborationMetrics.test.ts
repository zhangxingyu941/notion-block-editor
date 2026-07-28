// @vitest-environment node
import { Registry } from "prom-client";
import { describe, expect, it } from "vitest";
import { createCollaborationMetrics } from "./collaborationMetrics";

describe("collaboration prometheus metrics", () => {
  it("renders aggregate collaboration, Yjs, and Redis metrics", async () => {
    const registry = new Registry();
    const metrics = createCollaborationMetrics({
      collectDefaultMetrics: false,
      registry,
    });

    metrics.yjsObserver.persisted("success");
    metrics.yjsObserver.persisted("failure");
    metrics.redisObserver.operation("connect", "success");
    metrics.redisObserver.operation("publish", "failure");
    metrics.sample({ connections: 2, pendingWrites: 3, rooms: 1 });
    const text = await registry.metrics();

    expect(text).toContain("nexus_collaboration_connections 2");
    expect(text).toContain("nexus_collaboration_rooms 1");
    expect(text).toContain('nexus_yjs_updates_total{result="success"} 1');
    expect(text).toContain('nexus_yjs_updates_total{result="failure"} 1');
    expect(text).toContain("nexus_yjs_pending_writes 3");
    expect(text).toContain(
      'nexus_redis_operations_total{operation="connect",result="success"} 1',
    );
    expect(text).toContain(
      'nexus_redis_operations_total{operation="publish",result="failure"} 1',
    );
    expect(text).not.toContain("workspace");
    expect(text).not.toContain("document");
    expect(text).not.toContain("room_name");
  });
});
