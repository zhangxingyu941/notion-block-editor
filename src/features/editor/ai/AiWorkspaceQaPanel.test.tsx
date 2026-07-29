import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AiWorkspaceQaPanel } from "./AiWorkspaceQaPanel";
import { createAiWorkspaceQaClient } from "./aiWorkspaceQaClient";

vi.mock("./aiWorkspaceQaClient", () => ({ createAiWorkspaceQaClient: vi.fn() }));

const mockCreateClient = vi.mocked(createAiWorkspaceQaClient);

describe("AiWorkspaceQaPanel", () => {
  afterEach(() => vi.clearAllMocks());

  it("opens a server-provided source after displaying an answer", async () => {
    const onOpenSource = vi.fn();
    mockCreateClient.mockReturnValue({
      ask: async function* () {
        yield { operation: "ask", runId: "run-1", type: "run" } as const;
        yield {
          sources: [{
            blockId: "block-2",
            documentId: "document-1",
            documentTitle: "Project plan",
            endCodePoint: 12,
            id: "source-1",
            startCodePoint: 0,
            summary: "Ship on Friday",
          }],
          type: "sources",
        } as const;
        yield { text: "The release is Friday.", type: "delta" } as const;
        yield { type: "usage", usage: { inputTokens: 3, outputTokens: 5 } } as const;
        yield { type: "done" } as const;
      },
      cancel: vi.fn().mockResolvedValue({ runId: "run-1", status: "cancelled" }),
    });
    const user = userEvent.setup();
    render(<AiWorkspaceQaPanel isAvailable onOpenSource={onOpenSource} workspaceId="workspace-1" />);

    await user.type(screen.getByRole("textbox", { name: "问题" }), "When is the release?");
    await user.click(screen.getByRole("button", { name: "提问" }));

    expect(await screen.findByText("The release is Friday.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "打开来源 Project plan" }));
    expect(onOpenSource).toHaveBeenCalledWith({ blockId: "block-2", documentId: "document-1" });
  });

  it("cancels an active run when unmounted", async () => {
    const cancel = vi.fn().mockResolvedValue({ runId: "run-1", status: "cancelled" });
    const runStarted = vi.fn();
    mockCreateClient.mockReturnValue({
      ask: async function* () {
        yield { operation: "ask", runId: "run-1", type: "run" } as const;
        runStarted();
        await new Promise<void>(() => undefined);
      },
      cancel,
    });
    const { unmount } = render(<AiWorkspaceQaPanel isAvailable onOpenSource={vi.fn()} workspaceId="workspace-1" />);

    fireEvent.change(screen.getByRole("textbox", { name: "问题" }), { target: { value: "Status?" } });
    fireEvent.click(screen.getByRole("button", { name: "提问" }));
    await waitFor(() => expect(runStarted).toHaveBeenCalledTimes(1));
    unmount();

    expect(cancel).toHaveBeenCalledWith("run-1");
  });
});
