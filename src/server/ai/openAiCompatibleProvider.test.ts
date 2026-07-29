import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { EnabledAiConfig } from "./aiConfig";
import { AiDomainError } from "./aiErrors";
import type { AiTextInput } from "./aiTypes";
import { OpenAiCompatibleProvider } from "./openAiCompatibleProvider";

interface RecordedRequest {
  authorization: string | undefined;
  body: Record<string, unknown>;
  path: string | undefined;
}

interface TestServer {
  close(): Promise<void>;
  requests: RecordedRequest[];
  url: string;
}

const servers: TestServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

const textInput: AiTextInput = {
  maxOutputTokens: 128,
  operation: "rewrite",
  system: "Follow the operation contract.",
  user: "Rewrite this text.",
};

describe("OpenAiCompatibleProvider", () => {
  it("streams normalized text and usage from chat completions", async () => {
    const server = await startServer(async (_request, response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write("data: {\"choices\":[{\"delta\":{\"content\":\"确定\"}}]}\r\n");
      await delay(1);
      response.write("\r\ndata: {\"choices\":[{\"delta\":{\"content\":\"性结果\"}}]}\n\n");
      response.write("data: {\"choices\":[],\"usage\":{\"prompt_tokens\":7,");
      await delay(1);
      response.write("\"completion_tokens\":3}}\n\ndata: [DONE]\n\n");
      response.end();
    });
    const provider = new OpenAiCompatibleProvider(configFor(server.url));

    const chunks = [];
    for await (const chunk of provider.streamText(
      textInput,
      new AbortController().signal,
    )) {
      chunks.push(chunk);
    }

    expect(server.requests[0]).toMatchObject({
      authorization: "Bearer test-key",
      path: "/v1/chat/completions",
    });
    expect(server.requests[0]?.body).toMatchObject({
      max_tokens: 128,
      model: "chat-test",
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(chunks).toEqual([
      { text: "确定" },
      { text: "性结果" },
      { text: "", usage: { inputTokens: 7, outputTokens: 3 } },
    ]);
  });

  it("rejects an empty SSE response", async () => {
    const server = await startServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end();
    });
    const provider = new OpenAiCompatibleProvider(configFor(server.url));

    await expect(collect(provider.streamText(
      textInput,
      new AbortController().signal,
    ))).rejects.toMatchObject({ code: "provider_unavailable" });
  });

  it("rejects an SSE response without a valid stream frame", async () => {
    const server = await startServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end("data: {}\n\ndata: [DONE]\n\n");
    });
    const provider = new OpenAiCompatibleProvider(configFor(server.url));

    await expect(collect(provider.streamText(
      textInput,
      new AbortController().signal,
    ))).rejects.toMatchObject({ code: "provider_unavailable" });
  });

  it("rejects a text stream truncated before the done frame", async () => {
    const server = await startServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end("data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n");
    });
    const provider = new OpenAiCompatibleProvider(configFor(server.url));

    await expect(collect(provider.streamText(
      textInput,
      new AbortController().signal,
    ))).rejects.toMatchObject({ code: "provider_unavailable" });
  });

  it("rejects a usage stream truncated before the done frame", async () => {
    const server = await startServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end("data: {\"choices\":[],\"usage\":{\"prompt_tokens\":2,\"completion_tokens\":1}}\n\n");
    });
    const provider = new OpenAiCompatibleProvider(configFor(server.url));

    await expect(collect(provider.streamText(
      textInput,
      new AbortController().signal,
    ))).rejects.toMatchObject({ code: "provider_unavailable" });
  });

  it("rejects a usage frame that also contains text choices", async () => {
    const server = await startServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(
        "data: {\"choices\":[{\"delta\":{\"content\":\"lost\"}}],"
          + "\"usage\":{\"prompt_tokens\":2,\"completion_tokens\":1}}\n\n"
          + "data: [DONE]\n\n",
      );
    });
    const provider = new OpenAiCompatibleProvider(configFor(server.url));

    await expect(collect(provider.streamText(
      textInput,
      new AbortController().signal,
    ))).rejects.toMatchObject({ code: "provider_unavailable" });
  });

  it("requests and validates a JSON schema response", async () => {
    const server = await startServer((_request, response) => {
      json(response, 200, {
        choices: [{ message: { content: "{\"tasks\":[\"one\"]}" } }],
        usage: { completion_tokens: 4, prompt_tokens: 9 },
      });
    });
    const provider = new OpenAiCompatibleProvider(configFor(server.url));

    const result = await provider.generateObject({
      ...textInput,
      schema: {
        additionalProperties: false,
        properties: { tasks: { items: { type: "string" }, type: "array" } },
        required: ["tasks"],
        type: "object",
      },
      schemaName: "task_candidates",
      validate(value) {
        const tasks = (value as { tasks?: unknown }).tasks;
        if (!Array.isArray(tasks) || tasks.some((task) => typeof task !== "string")) {
          throw new Error("invalid tasks");
        }
        return { tasks } as { tasks: string[] };
      },
    }, new AbortController().signal);

    expect(result).toEqual({
      usage: { inputTokens: 9, outputTokens: 4 },
      value: { tasks: ["one"] },
    });
    expect(server.requests[0]?.body).toMatchObject({
      response_format: {
        json_schema: {
          name: "task_candidates",
          strict: true,
        },
        type: "json_schema",
      },
      stream: false,
    });
  });

  it("sorts embedding vectors by response index", async () => {
    const server = await startServer((_request, response) => {
      json(response, 200, {
        data: [
          { embedding: [0.2, 0.3], index: 1 },
          { embedding: [0.0, 0.1], index: 0 },
        ],
        usage: { prompt_tokens: 2, total_tokens: 2 },
      });
    });
    const provider = new OpenAiCompatibleProvider(configFor(server.url));

    await expect(provider.embed(
      { texts: ["first", "second"] },
      new AbortController().signal,
    )).resolves.toEqual({
      usage: { inputTokens: 2, outputTokens: 0 },
      vectors: [[0, 0.1], [0.2, 0.3]],
    });
    expect(server.requests[0]).toMatchObject({ path: "/v1/embeddings" });
    expect(server.requests[0]?.body).toMatchObject({
      input: ["first", "second"],
      model: "embedding-test",
    });
  });

  it("preserves an external cancellation reason", async () => {
    const server = await startServer(async (_request, response) => {
      await delay(100);
      json(response, 200, { choices: [] });
    });
    const provider = new OpenAiCompatibleProvider(configFor(server.url));
    const controller = new AbortController();
    const reason = new DOMException("request closed", "AbortError");
    const pending = collect(provider.streamText(textInput, controller.signal));
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
  });

  it("maps its internal timeout to the stable timeout error", async () => {
    const server = await startServer(async (_request, response) => {
      await delay(100);
      json(response, 200, { choices: [] });
    });
    const provider = new OpenAiCompatibleProvider({
      ...configFor(server.url),
      requestTimeoutMs: 5,
    });

    await expect(collect(provider.streamText(
      textInput,
      new AbortController().signal,
    ))).rejects.toMatchObject({ code: "provider_timeout" });
  });

  it("drops provider response bodies when mapping an unavailable service", async () => {
    const server = await startServer((_request, response) => {
      response.writeHead(503, { "Content-Type": "text/plain" });
      response.end("provider-secret upstream diagnostic");
    });
    const provider = new OpenAiCompatibleProvider(configFor(server.url));

    let thrown: unknown;
    try {
      await collect(provider.streamText(textInput, new AbortController().signal));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AiDomainError);
    expect(thrown).toMatchObject({ code: "provider_unavailable" });
    expect(String(thrown)).not.toContain("provider-secret");
  });

  it("maps invalid structured output to invalid_model_output", async () => {
    const server = await startServer((_request, response) => {
      json(response, 200, {
        choices: [{ message: { content: "not-json" } }],
        usage: { completion_tokens: 1, prompt_tokens: 1 },
      });
    });
    const provider = new OpenAiCompatibleProvider(configFor(server.url));

    await expect(provider.generateObject({
      ...textInput,
      schema: { type: "object" },
      schemaName: "output",
      validate: (value) => value,
    }, new AbortController().signal)).rejects.toMatchObject({
      code: "invalid_model_output",
    });
  });
});

function configFor(baseUrl: string): EnabledAiConfig {
  return {
    apiKey: "test-key",
    baseUrl: `${baseUrl}/v1`,
    chatModel: "chat-test",
    embeddingModel: "embedding-test",
    enabled: true,
    limits: {
      dailyTokensPerUser: 100,
      dailyTokensPerWorkspace: 1000,
      maxConcurrentStreamsPerUser: 2,
      maxInputChars: 1000,
      maxOutputTokens: 128,
      requestsPerMinutePerUser: 10,
    },
    redisUrl: "redis://localhost:6379",
    requestTimeoutMs: 1000,
  };
}

async function collect<T>(iterable: AsyncIterable<T>) {
  const values: T[] = [];
  for await (const value of iterable) values.push(value);
  return values;
}

async function startServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>,
): Promise<TestServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    requests.push({
      authorization: request.headers.authorization,
      body: raw ? JSON.parse(raw) as Record<string, unknown> : {},
      path: request.url,
    });
    await handler(request, response);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  const result: TestServer = {
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    }),
    requests,
    url: `http://127.0.0.1:${address.port}`,
  };
  servers.push(result);
  return result;
}

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(value));
}

function delay(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
