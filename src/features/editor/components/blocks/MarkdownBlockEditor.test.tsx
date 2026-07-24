import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { MarkdownBlockData } from "../../model/block";
import { MarkdownBlockEditor } from "./MarkdownBlockEditor";

const rawHtmlData: MarkdownBlockData = {
  flavor: "rawHtml",
  kind: "markdown",
  language: "",
};

describe("MarkdownBlockEditor", () => {
  it("switches from a safe preview to the editable source exactly once per change", () => {
    const onChange = vi.fn();
    const source = '<div onclick="alert(1)">unsafe</div>';

    const user = userEvent.setup();
    render(
      <MarkdownBlockEditor
        content={source}
        data={rawHtmlData}
        isReadOnly={false}
        onChange={onChange}
      />,
    );

    expect(screen.getByRole("tab", { name: "预览" })).toHaveAttribute("data-state", "active");
    expect(screen.getByText(source)).toBeVisible();

    return user.click(screen.getByRole("tab", { name: "源码" })).then(() => {
    const editor = screen.getByRole("textbox", { name: "Markdown 源码" });
    fireEvent.change(editor, { target: { value: "# Revised" } });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("# Revised");
    });
  });

  it("keeps source tabs available but disables editing in read-only mode", async () => {
    const user = userEvent.setup();
    render(
      <MarkdownBlockEditor
        content="---\ntitle: Demo\n---"
        data={{ flavor: "frontmatter", kind: "markdown", language: "" }}
        isReadOnly
        onChange={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("tab", { name: "源码" }));
    expect(screen.getByRole("textbox", { name: "Markdown 源码" })).toBeDisabled();
  });
});
