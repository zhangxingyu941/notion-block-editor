import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readFakeAiProviderCliOptions,
  startFakeAiProvider,
  type FakeAiProvider,
} from "./fake-ai-provider";

interface ChatResponse {
  choices: Array<{ message: { content: string } }>;
  usage: {
    completion_tokens: number;
    prompt_tokens: number;
    total_tokens: number;
  };
}

interface EmbeddingResponse {
  data: Array<{ embedding: number[]; index: number; object: string }>;
  usage: { prompt_tokens: number; total_tokens: number };
}

const services: FakeAiProvider[] = [];

beforeEach(() => {
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
  vi.restoreAllMocks();
});

describe("startFakeAiProvider", () => {
  it("binds the CLI to loopback unless Compose supplies an explicit host", () => {
    expect(readFakeAiProviderCliOptions({ AI_FAKE_PORT: "4012" }, [])).toEqual({
      host: "127.0.0.1",
      port: 4012,
    });
    expect(readFakeAiProviderCliOptions({}, ["0.0.0.0"])).toEqual({
      host: "0.0.0.0",
      port: 4010,
    });
  });

  it("returns a deterministic OpenAI-compatible text stream", async () => {
    const service = await startService();
    const body = chatBody("[scenario:stream] explain quotas", true);

    const first = await requestBytes(`${service.url}/chat/completions`, body);
    const second = await requestBytes(`${service.url}/chat/completions`, body);

    expect(first.status).toBe(200);
    expect(first.contentType).toContain("text/event-stream");
    expect(first.bytes.equals(second.bytes)).toBe(true);
    expect(readStreamText(first.bytes)).toBe("\u786e\u5b9a\u6027\u7ed3\u679c");
    expect(first.bytes.toString("utf8")).toContain("data: [DONE]");
  });

  it("generates deterministic JSON that follows the requested schema", async () => {
    const service = await startService();
    const response = await fetch(`${service.url}/chat/completions`, {
      body: JSON.stringify({
        ...chatBody("[scenario:json] make an object", false),
        response_format: {
          json_schema: {
            name: "test_result",
            schema: {
              additionalProperties: false,
              properties: {
                accepted: { type: "boolean" },
                count: { type: "integer" },
                result: { type: "string" },
                tags: { items: { type: "string" }, type: "array" },
              },
              required: ["accepted", "count", "result", "tags"],
              type: "object",
            },
            strict: true,
          },
          type: "json_schema",
        },
      }),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    const payload = await response.json() as ChatResponse;
    const result = JSON.parse(payload.choices[0].message.content) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(result).toEqual({
      accepted: true,
      count: 1,
      result: "\u786e\u5b9a\u6027\u7ed3\u6784\u5316\u7ed3\u679c",
      tags: ["\u786e\u5b9a\u6027\u7ed3\u679c"],
    });
    expect(payload.usage.total_tokens).toBe(
      payload.usage.prompt_tokens + payload.usage.completion_tokens,
    );
  });

  it("returns stable 1536-dimensional embeddings for each input", async () => {
    const service = await startService();
    const body = { input: ["alpha", "beta"], model: "fake-embedding" };

    const first = await requestBytes(`${service.url}/embeddings`, body);
    const second = await requestBytes(`${service.url}/embeddings`, body);
    const payload = JSON.parse(first.bytes.toString("utf8")) as EmbeddingResponse;

    expect(first.status).toBe(200);
    expect(first.bytes.equals(second.bytes)).toBe(true);
    expect(payload.data).toHaveLength(2);
    expect(payload.data.map((item) => item.index)).toEqual([0, 1]);
    expect(payload.data.every((item) => item.embedding.length === 1536)).toBe(true);
    expect(payload.data[0].embedding).not.toEqual(payload.data[1].embedding);
    expect(payload.usage.total_tokens).toBe(payload.usage.prompt_tokens);
  });

  it("provides deterministic provider and malformed-protocol failures", async () => {
    const service = await startService();

    const providerError = await fetch(`${service.url}/chat/completions`, {
      body: JSON.stringify(chatBody("[scenario:provider-error]", false)),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    const malformed = await requestBytes(
      `${service.url}/chat/completions`,
      chatBody("[scenario:malformed]", true),
    );

    expect(providerError.status).toBe(503);
    await expect(providerError.json()).resolves.toEqual({
      error: { code: "fake_provider_error", message: "Deterministic provider failure" },
    });
    expect(malformed.status).toBe(200);
    expect(malformed.bytes.toString("utf8")).toBe("data: {malformed-json}\n\n");
  });

  it("allows a slow response to be interrupted with AbortSignal", async () => {
    const service = await startService();
    const controller = new AbortController();
    const request = fetch(`${service.url}/chat/completions`, {
      body: JSON.stringify(chatBody("[scenario:slow]", true)),
      headers: { "Content-Type": "application/json" },
      method: "POST",
      signal: controller.signal,
    }).then((response) => response.text());

    setTimeout(() => controller.abort(), 25);

    await expect(request).rejects.toMatchObject({ name: "AbortError" });
  });

  it("logs scenario metadata without logging prompt contents", async () => {
    const log = vi.mocked(console.info);
    log.mockClear();
    const service = await startService();
    const secretPrompt = "private-document-body-123";

    await requestBytes(
      `${service.url}/chat/completions`,
      chatBody(`[scenario:stream] ${secretPrompt}`, true),
    );

    const output = log.mock.calls.map((values) => JSON.stringify(values)).join("\n");
    expect(output).toContain("stream");
    expect(output).toContain("requestCount");
    expect(output).not.toContain(secretPrompt);
  });
});

async function startService() {
  const service = await startFakeAiProvider({ port: 0 });
  services.push(service);
  return service;
}

function chatBody(content: string, stream: boolean) {
  return {
    max_tokens: 128,
    messages: [
      { content: "You are deterministic.", role: "system" },
      { content, role: "user" },
    ],
    model: "fake-chat",
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
  };
}

async function requestBytes(url: string, body: unknown) {
  const response = await fetch(url, {
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  return {
    bytes: Buffer.from(await response.arrayBuffer()),
    contentType: response.headers.get("content-type") ?? "",
    status: response.status,
  };
}

function readStreamText(bytes: Buffer) {
  return bytes.toString("utf8")
    .split("\n")
    .filter((line) => line.startsWith("data: {") && line.includes("\"delta\""))
    .map((line) => {
      const frame = JSON.parse(line.slice(6)) as {
        choices: Array<{ delta?: { content?: string } }>;
      };
      return frame.choices[0]?.delta?.content ?? "";
    })
    .join("");
}
