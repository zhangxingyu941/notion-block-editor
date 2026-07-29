import { describe, expect, it } from "vitest";
import { aiSseResponse, encodeAiSse } from "./aiSse";

describe("AI SSE encoding", () => {
  it("encodes named events without allowing newline injection", () => {
    expect(encodeAiSse({ type: "delta", text: "第一行\n第二行" }))
      .toBe("event: delta\ndata: {\"text\":\"第一行\\n第二行\"}\n\n");
  });

  it("streams ordered events with no buffering or caching", async () => {
    async function* events() {
      yield { operation: "rewrite" as const, runId: "run-1", type: "run" as const };
      yield { text: "result", type: "delta" as const };
      yield { type: "done" as const };
    }

    const response = aiSseResponse(events());

    expect(response.headers.get("Content-Type")).toBe("text/event-stream; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("no-store, no-transform");
    expect(response.headers.get("X-Accel-Buffering")).toBe("no");
    await expect(response.text()).resolves.toBe(
      "event: run\ndata: {\"operation\":\"rewrite\",\"runId\":\"run-1\"}\n\n"
      + "event: delta\ndata: {\"text\":\"result\"}\n\n"
      + "event: done\ndata: {}\n\n",
    );
  });
});
