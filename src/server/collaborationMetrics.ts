import {
  collectDefaultMetrics,
  Counter,
  Gauge,
  Registry,
} from "prom-client";
import type { RedisCollaborationObserver } from "./collaborationPubSub";
import type { YjsPersistenceObserver } from "./yjsPersistence";

interface CollaborationMetricsOptions {
  collectDefaultMetrics?: boolean;
  registry?: Registry;
}

interface CollaborationStatistics {
  connections: number;
  pendingWrites: number;
  rooms: number;
}

export function createCollaborationMetrics({
  collectDefaultMetrics: shouldCollectDefaults = true,
  registry = new Registry(),
}: CollaborationMetricsOptions = {}) {
  const connections = new Gauge({
    help: "Nexus collaboration WebSocket connections",
    name: "nexus_collaboration_connections",
    registers: [registry],
  });
  const rooms = new Gauge({
    help: "Nexus collaboration rooms loaded in this process",
    name: "nexus_collaboration_rooms",
    registers: [registry],
  });
  const yjsUpdates = new Counter({
    help: "Nexus Yjs persistence outcomes",
    labelNames: ["result"],
    name: "nexus_yjs_updates_total",
    registers: [registry],
  });
  const pendingWrites = new Gauge({
    help: "Nexus Yjs updates waiting for persistence",
    name: "nexus_yjs_pending_writes",
    registers: [registry],
  });
  const redisOperations = new Counter({
    help: "Nexus Redis collaboration transport operations",
    labelNames: ["operation", "result"],
    name: "nexus_redis_operations_total",
    registers: [registry],
  });
  if (shouldCollectDefaults) {
    collectDefaultMetrics({ register: registry });
  }

  const redisObserver: RedisCollaborationObserver = {
    operation(operation, result) {
      redisOperations.inc({ operation, result });
    },
  };
  const yjsObserver: YjsPersistenceObserver = {
    persisted(result) {
      yjsUpdates.inc({ result });
    },
  };

  return {
    redisObserver,
    registry,
    sample(statistics: CollaborationStatistics) {
      connections.set(statistics.connections);
      rooms.set(statistics.rooms);
      pendingWrites.set(statistics.pendingWrites);
    },
    yjsObserver,
  };
}
