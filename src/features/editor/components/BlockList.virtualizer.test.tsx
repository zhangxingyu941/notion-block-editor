import { render } from "@testing-library/react";
import { useRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { createBlock } from "../model/documentOperations";

const virtualizerOptionCalls = vi.hoisted(() => [] as unknown[]);

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (options: unknown) => {
    virtualizerOptionCalls.push(options);
    return {
      getTotalSize: () => 0,
      getVirtualItems: () => [],
      measureElement: () => undefined,
    };
  },
}));

import { BlockList } from "./BlockList";

const noop = () => undefined;
const blocks = Array.from({ length: 100 }, (_, index) => (
  createBlock("todo", index + 1, `Task ${index + 1}`, `block-${index + 1}`)
));

function BlockListHarness() {
  const scrollElementRef = useRef<HTMLDivElement>(null);

  return (
    <TooltipProvider>
      <div ref={scrollElementRef}>
        <BlockList
          blocks={blocks}
          collaborationDocument={null}
          documentId="document-1"
          focusBlockId={null}
          isReadOnly={false}
          onAddAfter={noop}
          onAddBlockComment={noop}
          onChangeBlockAssignee={noop}
          onChangeBlockData={noop}
          onChangeBlockDueDate={noop}
          onChangeBlockStatus={noop}
          onChangeContent={noop}
          onChangeRichText={noop}
          onChangeType={noop}
          onDelete={noop}
          onFocusedBlock={noop}
          onIndent={noop}
          onMove={noop}
          onOutdent={noop}
          onResolveBlockComment={noop}
          onToggleTodo={noop}
          scrollElementRef={scrollElementRef}
          sessionUser={null}
          showBlockActions
          workspaceId="workspace-a"
        />
      </div>
    </TooltipProvider>
  );
}

describe("BlockList virtualizer options", () => {
  it("keeps block-dependent callbacks stable when unchanged blocks rerender", () => {
    virtualizerOptionCalls.length = 0;
    const { rerender } = render(<BlockListHarness />);
    const firstOptions = virtualizerOptionCalls.at(-1) as {
      estimateSize: (index: number) => number;
      getItemKey: (index: number) => string;
    };

    rerender(<BlockListHarness />);
    const secondOptions = virtualizerOptionCalls.at(-1) as typeof firstOptions;

    expect(secondOptions.getItemKey).toBe(firstOptions.getItemKey);
    expect(secondOptions.estimateSize).toBe(firstOptions.estimateSize);
  });
});
