import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import HomePage from "./page";

vi.mock("./EditorApp", () => ({
  EditorApp: () => <main aria-label="Editor" />,
}));

describe("HomePage", () => {
  it("renders the required ICP filing link in its footer", () => {
    render(<HomePage />);

    const link = screen.getByRole("link", { name: "皖ICP备2026023778号-1" });
    expect(link).toHaveAttribute("href", "http://beian.miit.gov.cn/");
    expect(link.closest("footer")).toHaveClass("icp-filing-footer");
  });
});
