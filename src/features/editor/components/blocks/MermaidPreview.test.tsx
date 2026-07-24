import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MermaidPreview } from "./MermaidPreview";

const mermaid = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(),
}));

vi.mock("mermaid", () => ({ default: mermaid }));

const source = "```mermaid\nflowchart TD\n  A --> B\n```";

describe("MermaidPreview", () => {
  afterEach(() => {
    mermaid.initialize.mockReset();
    mermaid.render.mockReset();
  });

  it("initializes Mermaid in strict mode and renders its SVG", async () => {
    mermaid.render.mockResolvedValue({ svg: '<svg aria-label="diagram"></svg>' });

    render(<MermaidPreview source={source} />);

    expect(await screen.findByLabelText("diagram")).toBeVisible();
    expect(mermaid.initialize).toHaveBeenCalledWith(expect.objectContaining({
      securityLevel: "strict",
      startOnLoad: false,
    }));
  });

  it("reports Mermaid syntax errors without rendering source as HTML", async () => {
    mermaid.render.mockRejectedValue(new Error("invalid diagram"));

    render(<MermaidPreview source={source} />);

    expect(await screen.findByText("图表语法错误")).toBeVisible();
    expect(document.querySelector("svg")).toBeNull();
  });

  it("ignores a stale render after the source changes", async () => {
    let resolveFirst: ((value: { svg: string }) => void) | undefined;
    const first = new Promise<{ svg: string }>((resolve) => {
      resolveFirst = resolve;
    });
    mermaid.render
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce({ svg: '<svg aria-label="new diagram"></svg>' });

    const view = render(<MermaidPreview source={source} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    view.rerender(<MermaidPreview source="```mermaid\ngraph LR\n  B --> C\n```" />);

    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(2));
    expect(await screen.findByLabelText("new diagram")).toBeVisible();

    await act(async () => {
      resolveFirst?.({ svg: '<svg aria-label="old diagram"></svg>' });
      await first;
    });

    expect(screen.queryByLabelText("old diagram")).not.toBeInTheDocument();
    expect(screen.getByLabelText("new diagram")).toBeVisible();
  });
});
