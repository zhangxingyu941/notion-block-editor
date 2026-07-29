import { createHmac } from "node:crypto";
import { createClient } from "redis";
import { AiDomainError } from "./aiErrors";

const RATE_WINDOW_MS = 60_000;
const LEASE_TTL_MS = 120_000;
const KEY_PREFIX = "nexus:ai-admission:";

const ACQUIRE_SCRIPT = `
local rateCount = redis.call('INCR', KEYS[1])
if rateCount == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local rateTtl = redis.call('PTTL', KEYS[1])
if rateCount > tonumber(ARGV[2]) then
  return {0, 1, rateTtl}
end

redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', ARGV[3])
local activeCount = redis.call('ZCARD', KEYS[2])
if activeCount >= tonumber(ARGV[4]) then
  return {0, 2, rateTtl}
end

redis.call('ZADD', KEYS[2], ARGV[5], ARGV[6])
redis.call('PEXPIRE', KEYS[2], ARGV[7])
return {1, 0, rateTtl}
`;

const RELEASE_SCRIPT = `
return redis.call('ZREM', KEYS[1], ARGV[1])
`;

export interface AiAdmissionInput {
  maxConcurrentStreams: number;
  requestsPerMinute: number;
  runId: string;
  userId: string;
}

export interface AiAdmissionLease {
  release(): Promise<void>;
}

export interface AiAdmissionLimiter {
  acquire(input: AiAdmissionInput): Promise<AiAdmissionLease>;
}

export interface RedisAiAdmissionClient {
  readonly isOpen: boolean;
  connect(): Promise<unknown>;
  eval(
    script: string,
    options: { arguments: string[]; keys: string[] },
  ): Promise<unknown>;
}

export class RedisAiAdmissionLimiter implements AiAdmissionLimiter {
  private connectPromise: Promise<unknown> | null = null;

  constructor(
    private readonly client: RedisAiAdmissionClient,
    private readonly hashSecret: string,
    private readonly now: () => number = Date.now,
  ) {}

  async acquire(input: AiAdmissionInput): Promise<AiAdmissionLease> {
    validateInput(input);
    const userDigest = digest(this.hashSecret, `user:${input.userId}`);
    const runDigest = digest(this.hashSecret, `run:${input.runId}`);
    const activeKey = `${KEY_PREFIX}active:${userDigest}`;
    let response: unknown;
    try {
      await this.ensureConnected();
      const now = this.now();
      response = await this.client.eval(ACQUIRE_SCRIPT, {
        arguments: [
          String(RATE_WINDOW_MS),
          String(input.requestsPerMinute),
          String(now),
          String(input.maxConcurrentStreams),
          String(now + LEASE_TTL_MS),
          runDigest,
          String(LEASE_TTL_MS),
        ],
        keys: [`${KEY_PREFIX}rate:${userDigest}`, activeKey],
      });
    } catch (error) {
      throw new AiDomainError("ai_disabled", { cause: error });
    }

    if (!Array.isArray(response) || response.length < 3) {
      throw new AiDomainError("ai_disabled");
    }
    const allowed = Number(response[0]);
    const retryAfterMs = Number(response[2]);
    if ((allowed !== 0 && allowed !== 1) || !Number.isFinite(retryAfterMs)) {
      throw new AiDomainError("ai_disabled");
    }
    if (allowed === 0) {
      throw new AiDomainError("rate_limited", {
        retryAfterSeconds: Math.max(retryAfterMs, 0) / 1000,
      });
    }

    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        try {
          await this.ensureConnected();
          await this.client.eval(RELEASE_SCRIPT, {
            arguments: [runDigest],
            keys: [activeKey],
          });
        } catch {
          // The sorted-set lease has a fixed TTL, so release remains best effort.
        }
      },
    };
  }

  private async ensureConnected() {
    if (this.client.isOpen) return;
    this.connectPromise ??= this.client.connect().finally(() => {
      this.connectPromise = null;
    });
    await this.connectPromise;
  }
}

export function createRedisAiAdmissionLimiter({
  hashSecret,
  redisUrl,
}: {
  hashSecret: string;
  redisUrl: string;
}) {
  const client = createClient({
    socket: {
      connectTimeout: 1000,
      reconnectStrategy: false,
    },
    url: redisUrl,
  });
  client.on("error", () => undefined);
  return new RedisAiAdmissionLimiter(client as RedisAiAdmissionClient, hashSecret);
}

function digest(secret: string, value: string) {
  return createHmac("sha256", secret).update(value).digest("hex");
}

function validateInput(input: AiAdmissionInput) {
  if (!input.userId || !input.runId
    || !Number.isSafeInteger(input.maxConcurrentStreams)
    || input.maxConcurrentStreams <= 0
    || !Number.isSafeInteger(input.requestsPerMinute)
    || input.requestsPerMinute <= 0) {
    throw new AiDomainError("ai_disabled");
  }
}
