import { Registry } from "prom-client";
import { describe, expect, it } from "vitest";
import { createAiMetrics } from "./aiMetrics";

describe("AI Prometheus metrics", () => {
  it("renders only bounded operation, outcome and direction labels", async () => {
    const registry = new Registry();
    const metrics = createAiMetrics(registry);

    metrics.request("rewrite", "success", 0.4);
    metrics.firstToken("rewrite", 0.08);
    metrics.tokens("rewrite", "input", 20);
    metrics.tokens("rewrite", "output", 5);
    metrics.activeStreams.inc();
    metrics.activeStreams.dec();
    const text = await registry.metrics();

    expect(text).toContain(
      'nexus_ai_requests_total{operation="rewrite",outcome="success"} 1',
    );
    expect(text).toContain(
      'nexus_ai_request_duration_seconds_sum{operation="rewrite"} 0.4',
    );
    expect(text).toContain(
      'nexus_ai_first_token_duration_seconds_sum{operation="rewrite"} 0.08',
    );
    expect(text).toContain(
      'nexus_ai_tokens_total{operation="rewrite",direction="input"} 20',
    );
    expect(text).toContain("nexus_ai_active_streams 0");
    expect(text).not.toContain("user-1");
    expect(text).not.toContain("workspace-1");
    expect(text).not.toContain("model-");
  });

  it("rejects dynamic labels at runtime", () => {
    const metrics = createAiMetrics(new Registry());

    expect(() => metrics.request(
      "unknown" as "rewrite",
      "success",
      1,
    )).toThrow("Invalid AI metrics operation");
    expect(() => metrics.tokens(
      "rewrite",
      "cached" as "input",
      1,
    )).toThrow("Invalid AI token direction");
  });
});
