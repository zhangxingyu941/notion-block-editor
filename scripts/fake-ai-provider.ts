import "dotenv/config";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";

const EMBEDDING_DIMENSIONS = 1536;
const SLOW_RESPONSE_MS = 1500;
const TEXT_RESULT = "\u786e\u5b9a\u6027\u7ed3\u679c";
const STRUCTURED_RESULT = "\u786e\u5b9a\u6027\u7ed3\u6784\u5316\u7ed3\u679c";

export interface FakeAiProvider {
  close(): Promise<void>;
  port: number;
  url: string;
}

interface StartFakeAiProviderOptions {
  host?: string;
  port: number;
}

type JsonObject = Record<string, unknown>;
type Scenario = "json" | "malformed" | "provider-error" | "slow" | "stream";

export async function startFakeAiProvider(
  options: StartFakeAiProviderOptions,
): Promise<FakeAiProvider> {
  const host = options.host?.trim() || "127.0.0.1";
  assertPort(options.port);
  let requestCount = 0;
  const server = createServer(async (request, response) => {
    response.setHeader("Connection", "close");
    try {
      if (request.method !== "POST") {
        response.setHeader("Allow", "POST");
        writeJson(response, 405, { error: { code: "method_not_allowed" } });
        return;
      }

      const body = await readJsonBody(request);
      requestCount += 1;
      const scenario = readScenario(body, request.url);
      console.info(JSON.stringify({
        event: "fake_ai_provider_request",
        requestCount,
        scenario,
      }));

      if (scenario === "provider-error") {
        writeJson(response, 503, {
          error: {
            code: "fake_provider_error",
            message: "Deterministic provider failure",
          },
        });
        return;
      }
      if (scenario === "slow" && !await waitForClient(SLOW_RESPONSE_MS, request, response)) {
        return;
      }

      if (request.url === "/v1/chat/completions") {
        handleChat(body, scenario, response);
        return;
      }
      if (request.url === "/v1/embeddings") {
        handleEmbeddings(body, scenario, response);
        return;
      }
      writeJson(response, 404, { error: { code: "not_found" } });
    } catch {
      if (!response.destroyed && !response.headersSent) {
        writeJson(response, 400, { error: { code: "invalid_request" } });
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(options.port, host);
  });

  const address = server.address() as AddressInfo;
  const publicHost = host === "0.0.0.0" ? "127.0.0.1" : host;
  let closePromise: Promise<void> | undefined;
  return {
    close() {
      closePromise ??= new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
      return closePromise;
    },
    port: address.port,
    url: `http://${formatHost(publicHost)}:${address.port}/v1`,
  };
}

export function readFakeAiProviderCliOptions(
  environment: Record<string, string | undefined>,
  arguments_: string[],
): StartFakeAiProviderOptions {
  return {
    host: arguments_[0]?.trim() || "127.0.0.1",
    port: Number(environment.AI_FAKE_PORT ?? "4010"),
  };
}

function handleChat(body: JsonObject, scenario: Scenario, response: ServerResponse) {
  const stream = body.stream === true;
  if (scenario === "malformed") {
    if (stream) {
      writeSse(response, "data: {malformed-json}\n\n");
    } else {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end("{malformed-json}");
    }
    return;
  }

  const promptTokens = countTokens(body.messages);
  if (stream) {
    const parts = ["\u786e\u5b9a", "\u6027\u7ed3\u679c"];
    const completionTokens = countTokens(parts.join(""));
    const frames = parts.map((content, index) => ({
      choices: [{
        delta: { content },
        finish_reason: null,
        index: 0,
      }],
      created: 0,
      id: `fake-chat-${index}`,
      model: readModel(body),
      object: "chat.completion.chunk",
    }));
    frames.push({
      choices: [],
      created: 0,
      id: "fake-chat-usage",
      model: readModel(body),
      object: "chat.completion.chunk",
      usage: {
        completion_tokens: completionTokens,
        prompt_tokens: promptTokens,
        total_tokens: promptTokens + completionTokens,
      },
    } as typeof frames[number]);
    writeSse(
      response,
      `${frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`,
    );
    return;
  }

  const content = hasJsonSchema(body)
    ? JSON.stringify(generateSchemaValue(readJsonSchema(body)))
    : TEXT_RESULT;
  const completionTokens = countTokens(content);
  writeJson(response, 200, {
    choices: [{
      finish_reason: "stop",
      index: 0,
      message: { content, role: "assistant" },
    }],
    created: 0,
    id: "fake-chat-completion",
    model: readModel(body),
    object: "chat.completion",
    usage: {
      completion_tokens: completionTokens,
      prompt_tokens: promptTokens,
      total_tokens: promptTokens + completionTokens,
    },
  });
}

function handleEmbeddings(body: JsonObject, scenario: Scenario, response: ServerResponse) {
  if (scenario === "malformed") {
    writeJson(response, 200, { data: "malformed" });
    return;
  }
  const texts = typeof body.input === "string"
    ? [body.input]
    : Array.isArray(body.input) && body.input.every((value) => typeof value === "string")
      ? body.input
      : null;
  if (!texts) {
    writeJson(response, 400, { error: { code: "invalid_input" } });
    return;
  }
  const promptTokens = texts.reduce((total, text) => total + countTokens(text), 0);
  writeJson(response, 200, {
    data: texts.map((text, index) => ({
      embedding: createEmbedding(text),
      index,
      object: "embedding",
    })),
    model: readModel(body),
    object: "list",
    usage: { prompt_tokens: promptTokens, total_tokens: promptTokens },
  });
}

function createEmbedding(text: string) {
  const vector: number[] = [];
  for (let block = 0; vector.length < EMBEDDING_DIMENSIONS; block += 1) {
    const digest = createHash("sha256").update(text).update("\0").update(String(block)).digest();
    for (const byte of digest) {
      vector.push(Math.round(((byte - 127.5) / 127.5) * 1_000_000) / 1_000_000);
      if (vector.length === EMBEDDING_DIMENSIONS) break;
    }
  }
  return vector;
}

function generateSchemaValue(schema: unknown, propertyName = ""): unknown {
  if (!isObject(schema)) return propertyName === "result" ? STRUCTURED_RESULT : TEXT_RESULT;
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  const variant = Array.isArray(schema.oneOf)
    ? schema.oneOf[0]
    : Array.isArray(schema.anyOf)
      ? schema.anyOf.find((item) => !isObject(item) || item.type !== "null") ?? schema.anyOf[0]
      : undefined;
  if (variant !== undefined) return generateSchemaValue(variant, propertyName);

  const type = Array.isArray(schema.type)
    ? schema.type.find((value) => value !== "null")
    : schema.type;
  if (type === "object" || isObject(schema.properties)) {
    const properties = isObject(schema.properties) ? schema.properties : {};
    return Object.fromEntries(
      Object.entries(properties).map(([name, value]) => [name, generateSchemaValue(value, name)]),
    );
  }
  if (type === "array") return [generateSchemaValue(schema.items)];
  if (type === "boolean") return true;
  if (type === "integer" || type === "number") return 1;
  if (type === "null") return null;
  return propertyName === "result" ? STRUCTURED_RESULT : TEXT_RESULT;
}

function readScenario(body: JsonObject, path: string | undefined): Scenario {
  const match = JSON.stringify(body).match(
    /\[scenario:(json|malformed|protocol-error|provider-error|slow|stream)\]/,
  );
  if (match?.[1] === "protocol-error") return "malformed";
  if (match?.[1]) return match[1] as Scenario;
  if (path === "/v1/embeddings") return "json";
  if (body.stream === true) return "stream";
  return "json";
}

async function readJsonBody(request: IncomingMessage): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > 1_000_000) throw new Error("request_too_large");
    chunks.push(buffer);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  if (!isObject(value)) throw new Error("invalid_json_body");
  return value;
}

function waitForClient(
  milliseconds: number,
  request: IncomingMessage,
  response: ServerResponse,
) {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (connected: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.off("aborted", onDisconnected);
      response.off("close", onDisconnected);
      resolve(connected);
    };
    const onDisconnected = () => finish(false);
    const timer = setTimeout(() => finish(true), milliseconds);
    request.once("aborted", onDisconnected);
    response.once("close", onDisconnected);
  });
}

function writeJson(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

function writeSse(response: ServerResponse, body: string) {
  response.writeHead(200, {
    "Cache-Control": "no-cache, no-transform",
    "Content-Type": "text/event-stream; charset=utf-8",
    "X-Accel-Buffering": "no",
  });
  response.end(body);
}

function hasJsonSchema(body: JsonObject) {
  const responseFormat = body.response_format;
  return isObject(responseFormat)
    && responseFormat.type === "json_schema"
    && isObject(responseFormat.json_schema);
}

function readJsonSchema(body: JsonObject) {
  const responseFormat = body.response_format as JsonObject;
  return (responseFormat.json_schema as JsonObject).schema;
}

function readModel(body: JsonObject) {
  return typeof body.model === "string" ? body.model : "fake-model";
}

function countTokens(value: unknown) {
  return Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(value), "utf8") / 4));
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertPort(port: number) {
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error("Fake AI provider port must be an integer between 0 and 65535");
  }
}

function formatHost(host: string) {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

async function main() {
  const service = await startFakeAiProvider(
    readFakeAiProviderCliOptions(process.env, process.argv.slice(2)),
  );
  console.info(JSON.stringify({
    event: "fake_ai_provider_started",
    port: service.port,
    url: service.url,
  }));

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void service.close().then(() => {
      process.exitCode = 0;
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

const entryPath = process.argv[1];
if (entryPath && import.meta.url === pathToFileURL(entryPath).href) {
  main().catch(() => {
    console.error("Fake AI provider failed to start");
    process.exitCode = 1;
  });
}
