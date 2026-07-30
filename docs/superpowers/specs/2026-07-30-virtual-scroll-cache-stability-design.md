# Virtual Scroll Cache Stability Design

## Goal

Keep TanStack Virtual's measurement cache valid while a document with unchanged blocks scrolls, so scrolling does not repeatedly recompute positions for every block.

## Scope

- Stabilize the block-list virtualizer callbacks whose behavior depends on the current `blocks` array.
- Add a regression test that verifies the virtualizer receives the same item-key callback across a re-render with unchanged blocks.
- Preserve the existing threshold, overscan, measured row heights, drag-and-drop behavior, and rendered DOM structure.

## Design

`BlockList` will memoize its `estimateSize` and `getItemKey` callbacks with `blocks` as their only dependency. Their identities will remain stable for scroll-driven component updates and change only when the document's block array changes.

The regression test will observe the options passed to `useVirtualizer` across a re-render of the same block list. It will assert that `getItemKey` retains its identity, preventing the installed TanStack Virtual core from invalidating its all-row measurement cache.

## Verification

Run the focused `BlockList` test file, then run the TypeScript build. The focused test covers both the existing virtual-window behavior and the new callback-stability regression.
