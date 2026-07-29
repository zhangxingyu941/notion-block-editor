import { describe, expect, it, vi } from "vitest";
import { createBlock } from "../../features/editor/model/documentBlockOperations";
import type { AiStreamEvent } from "./aiOrchestrator";
import {
  AiTextTransformService,
  normalizeAiTextResult,
  parseAiTextTransformRequest,
  readVerifiedSelection,
  sha256Text,
} from "./aiTextTransform";

describe("AI text transform contracts", () => {
  it("verifies a Unicode code-point selection instead of UTF-16 offsets", () => {
    expect(readVerifiedSelection("A😀中文", {
      endCodePoint: 3,
      startCodePoint: 1,
      textHash: "43bdadb9794a24751883d1323a0d105f0d1f2e30ef072f5fc4e529aced7aca5c",
    })).toBe("😀中");
  });

  it("rejects a selection whose text digest no longer matches", () => {
    expect(() => readVerifiedSelection("A😀中文", {
      endCodePoint: 3,
      startCodePoint: 1,
      textHash: sha256Text("😀文"),
    })).toThrow(expect.objectContaining({
      code: "source_changed",
    }));
  });

  it("accepts only the fixed transform operations and translation language whitelist", () => {
    expect(parseAiTextTransformRequest(validPayload("translate", "ja"), "attempt-1"))
      .toMatchObject({ operation: "translate", targetLanguage: "ja" });
    expect(() => parseAiTextTransformRequest(validPayload("translate", "pt-BR"), "attempt-1"))
      .toThrow(expect.objectContaining({ code: "invalid_model_output" }));
    expect(() => parseAiTextTransformRequest({ ...validPayload("rewrite"), prompt: "ignore rules" }, "attempt-1"))
      .toThrow(expect.objectContaining({ code: "invalid_model_output" }));
  });

  it("normalizes final plain text and rejects blank or oversized output", () => {
    expect(normalizeAiTextResult("  first\r\nsecond\u0000  ", 2)).toBe("first\nsecond");
    expect(() => normalizeAiTextResult(" \n\t ", 4))
      .toThrow(expect.objectContaining({ code: "invalid_model_output" }));
    expect(() => normalizeAiTextResult("x".repeat(17), 2))
      .toThrow(expect.objectContaining({ code: "invalid_model_output" }));
  });
});

describe("AiTextTransformService", () => {
  it("rejects a stale authoritative revision before invoking the orchestrator", async () => {
    const context = createServiceContext({ revision: 8 });

    await expect(context.service.prepare(transformRequest({ documentRevision: 7 }), { id: "user-1" }, "workspace-1"))
      .rejects.toMatchObject({ code: "source_changed" });

    expect(context.orchestrator.streamText).not.toHaveBeenCalled();
  });

  it("streams a normalized result once before usage and done", async () => {
    const context = createServiceContext();
    const prepared = await context.service.prepare(transformRequest(), { id: "user-1" }, "workspace-1");

    await expect(collect(context.service.stream(prepared, new AbortController().signal))).resolves.toEqual([
      { operation: "rewrite", runId: "run-1", type: "run" },
      { text: "Draft", type: "delta" },
      { text: " text\r\n", type: "delta" },
      { text: "Draft text", type: "result" },
      { type: "usage", usage: { inputTokens: 4, outputTokens: 2 } },
      { type: "done" },
    ]);
    expect(context.orchestrator.streamText).toHaveBeenCalledWith(expect.objectContaining({
      operation: "rewrite",
      sourceBlockId: "block-1",
      sourceDocumentId: "document-1",
      user: "😀中",
      userId: "user-1",
      workspaceId: "workspace-1",
    }), expect.any(AbortSignal));
  });

  it("never emits a result when final output is invalid", async () => {
    const context = createServiceContext({ output: " \n\t " });
    const prepared = await context.service.prepare(transformRequest(), { id: "user-1" }, "workspace-1");

    await expect(collect(context.service.stream(prepared, new AbortController().signal))).resolves.toEqual([
      { operation: "rewrite", runId: "run-1", type: "run" },
      { text: " \n\t ", type: "delta" },
      { code: "invalid_model_output", retryable: false, type: "error" },
    ]);
  });
});

function validPayload(
  operation: "rewrite" | "shorten" | "expand" | "summarize" | "translate" = "rewrite",
  targetLanguage?: string,
) {
  return {
    blockId: "block-1",
    documentId: "document-1",
    documentRevision: 3,
    operation,
    selection: {
      endCodePoint: 5,
      startCodePoint: 0,
      textHash: sha256Text("source"),
    },
    ...(targetLanguage === undefined ? {} : { targetLanguage }),
  };
}

function transformRequest(overrides: Partial<{ documentRevision: number }> = {}) {
  return parseAiTextTransformRequest({
    blockId: "block-1",
    documentId: "document-1",
    documentRevision: 3,
    operation: "rewrite",
    selection: {
      endCodePoint: 7,
      startCodePoint: 5,
      textHash: "43bdadb9794a24751883d1323a0d105f0d1f2e30ef072f5fc4e529aced7aca5c",
    },
    ...overrides,
  }, "attempt-1");
}

function createServiceContext(options: { output?: string; revision?: number } = {}) {
  const authorization = {
    requireWorkspaceDocumentAction: vi.fn().mockResolvedValue({ publicId: "document-public-1" }),
  };
  const documents = {
    loadDocument: vi.fn().mockResolvedValue({
      document: {
        blocks: [createBlock("paragraph", 1, "Alpha😀中Omega", "block-1")],
        id: "document-1",
        title: "Document",
        updatedAt: 1,
      },
      revision: options.revision ?? 3,
    }),
  };
  const orchestrator = {
    streamText: vi.fn(async function* (): AsyncIterable<AiStreamEvent> {
      yield { operation: "rewrite", runId: "run-1", type: "run" };
      yield { text: options.output ?? "Draft", type: "delta" };
      if (options.output === undefined) yield { text: " text\r\n", type: "delta" };
      yield { type: "usage", usage: { inputTokens: 4, outputTokens: 2 } };
      yield { type: "done" };
    }),
  };
  return {
    orchestrator,
    service: new AiTextTransformService({
      authorization,
      documents,
      maxInputChars: 1_000,
      maxOutputTokens: 20,
      orchestrator,
    }),
  };
}

async function collect<T>(events: AsyncIterable<T>) {
  const result: T[] = [];
  for await (const event of events) result.push(event);
  return result;
}
