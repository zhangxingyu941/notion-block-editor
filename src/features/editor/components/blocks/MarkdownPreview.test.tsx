import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MarkdownPreview } from "./MarkdownPreview";

describe("MarkdownPreview", () => {
  it("renders math while escaping HTML and downgrading images to links", () => {
    render(
      <MarkdownPreview
        source={'Inline $x^2$\n\n<img src="/tracked">\n\n![remote](https://example.com/a.png)'}
      />,
    );

    expect(document.querySelector(".katex")).not.toBeNull();
    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector('img[src="/tracked"]')).toBeNull();
    expect(screen.getByRole("link", { name: "remote" })).toHaveAttribute("href", "https://example.com/a.png");
  });

  it("does not expose javascript links", () => {
    render(<MarkdownPreview source="[unsafe](javascript:alert(1))" />);

    expect(screen.queryByRole("link", { name: "unsafe" })).not.toBeInTheDocument();
    expect(screen.getByText("unsafe")).toBeVisible();
  });
});
