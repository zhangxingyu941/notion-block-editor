# M10.3 AI Task Extraction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extract structured task candidates from an authorized selection or document, and create confirmed todo blocks without unsafe or duplicate writes.

**Architecture:** Extend the existing AI orchestrator with a structured-object execution path, then build server services that always derive AI source material from an authoritative document snapshot. A separate confirmation service revalidates the source and persists selected candidates through the current revisioned document transaction. The existing AI workbench becomes a two-tab interface while session state installs the server-returned document snapshot.

**Tech Stack:** Next.js App Router, TypeScript, React 18, PostgreSQL, Redis, OpenAI-compatible JSON Schema responses, SSE, TipTap, Lucide, Vitest.

---

## File Structure

- Modify `src/server/ai/aiOrchestrator.ts` and `src/server/ai/aiSse.ts` to execute typed provider objects with the existing run, quota, cancellation, and SSE lifecycle.
- Create `src/server/ai/aiTaskExtraction.ts` for request parsing, source projection and hashing, prompt/schema construction, candidate validation, and extraction streaming.
- Create `src/server/ai/aiTaskCommit.ts` for confirmation parsing, current-member validation, todo materialization, anchor rules, and revisioned persistence.
- Create `src/app/api/workspaces/[workspaceId]/ai/tasks/extract/{handlers.ts,route.ts}` and `commit/{handlers.ts,route.ts}` for authenticated HTTP boundaries.
- Create `src/features/editor/ai/aiTaskExtractionClient.ts` for strict task SSE parsing and confirmation requests, plus `AiTaskExtractionPanel.tsx` for the editable candidate workflow.
- Modify `AiTextToolsPanel.tsx`, `DocumentEditor.tsx`, `EditorPage.tsx`, `WorkspaceShell.tsx`, `useWorkspaceSession.ts`, and `src/styles.css` to expose the task tab and install a committed remote snapshot.
- Add focused server and browser tests alongside each new unit when the current no-test restriction is lifted; do not run or claim their results in this delivery.

### Task 1: Structured Object AI Runs

**Files:**
- Modify: `src/server/ai/aiOrchestrator.ts`
- Modify: `src/server/ai/aiSse.ts`
- Test: `src/server/ai/aiOrchestrator.test.ts`, `src/server/ai/aiSse.test.ts`

- [ ] **Step 1: Define the object-run event contract beside the existing text stream contract.**

```ts
export type AiObjectStreamEvent<T> =
  | { operation: AiOperation; runId: string; type: "run" }
  | { type: "object"; value: T }
  | { type: "usage"; usage: AiUsage }
  | { type: "done" }
  | { code: AiErrorCode; retryable: boolean; type: "error" };

export interface AiObjectStreamRequest<T> extends AiStreamRequest {
  schema: Record<string, unknown>;
  schemaName: string;
  validate(value: unknown): T;
}
```

- [ ] **Step 2: Add `AiOrchestrator.streamObject<T>()`.** Reuse the same create-or-replay, admission, quota reservation, `markRunning`, lease refresh, cancellation registration, settlement, metrics, and terminal replay behavior as `streamText`. Invoke `provider.generateObject` only after `run`; emit exactly `run -> object -> usage -> done` after a successfully settled object result. Cancellation and provider/schema failure must not emit `object` or `done`.

```ts
for await (const event of orchestrator.streamObject(request, signal)) {
  if (event.type === "object") yield { tasks: event.value, type: "task_result" };
  else yield event;
}
```

- [ ] **Step 3: Generalize the SSE encoder input without weakening event serialization.** `encodeAiSse` and `aiSseResponse` accept a structural `{ type: string } & Record<string, unknown>` event so text and object streams share headers and JSON framing.

- [ ] **Step 4: Add deferred coverage for a successful object sequence, invalid schema output, cancellation after `run`, idempotent terminal replay, quota settlement, and `task_result` SSE encoding.** Do not run Vitest while the user's no-test instruction remains active.

- [ ] **Step 5: Commit.**

```bash
git add src/server/ai/aiOrchestrator.ts src/server/ai/aiSse.ts src/server/ai/aiOrchestrator.test.ts src/server/ai/aiSse.test.ts
git commit -m "feat: add structured AI object runs"
```

### Task 2: Authoritative Task Candidate Extraction

**Files:**
- Create: `src/server/ai/aiTaskExtraction.ts`
- Create: `src/app/api/workspaces/[workspaceId]/ai/tasks/extract/handlers.ts`
- Create: `src/app/api/workspaces/[workspaceId]/ai/tasks/extract/route.ts`
- Test: `src/server/ai/aiTaskExtraction.test.ts`, `src/app/api/workspaces/[workspaceId]/ai/tasks/extract/handlers.test.ts`

- [ ] **Step 1: Define one source union used by parsing, verification, and confirmation.** A selection has `blockId`, code-point offsets, and `textHash`; a document source has `documentHash`. Build document text from ordered `{ id, type, content }` block records with a fixed separator. Use SHA-256 and `Array.from()` for the same Unicode semantics as M10.2.

```ts
export type AiTaskSource =
  | { blockId: string; endCodePoint: number; kind: "selection"; startCodePoint: number; textHash: string }
  | { documentHash: string; kind: "document" };

export interface AiTaskCandidate {
  assigneeId: string | null;
  dueDate: string | null;
  title: string;
}
```

- [ ] **Step 2: Implement `AiTaskExtractionService.prepare()` and `stream()`.** `prepare` requires workspace document write access, loads the authority snapshot, checks revision, recomputes the requested source, loads current members with `workspaceMemberStore.listMembers`, and builds a fixed prompt plus a strict JSON Schema. `stream` maps the generic object event to `task_result` after normalizing titles, checking ISO dates and member IDs, and rejecting invalid, duplicate, or oversized candidate sets with `invalid_model_output`.

- [ ] **Step 3: Add the route boundary using the transform route pattern.** Require a session and `Idempotency-Key`, parse before starting the SSE response, compose only when database and `aiOrchestrator` are enabled, and map document authorization errors to `resource_not_found`.

```ts
return aiSseResponse(service.stream(
  await service.prepare(parseAiTaskExtractionRequest(payload, key), user, workspaceId),
  request.signal,
));
```

- [ ] **Step 4: Add deferred tests for no session, no write access, stale revision, invalid code-point selection, changed source hash, document projection, input limit rejection, member validation, duplicate output, stable SSE order, and provider failure.** Do not run them in this delivery.

- [ ] **Step 5: Commit.**

```bash
git add src/server/ai/aiTaskExtraction.ts src/server/ai/aiTaskExtraction.test.ts src/app/api/workspaces/[workspaceId]/ai/tasks/extract
git commit -m "feat: extract verified AI task candidates"
```

### Task 3: Confirmed Todo Persistence and Browser Protocol

**Files:**
- Create: `src/server/ai/aiTaskCommit.ts`
- Create: `src/app/api/workspaces/[workspaceId]/ai/tasks/commit/handlers.ts`
- Create: `src/app/api/workspaces/[workspaceId]/ai/tasks/commit/route.ts`
- Create: `src/features/editor/ai/aiTaskExtractionClient.ts`
- Modify: `src/features/editor/session/useWorkspaceSession.ts`
- Test: `src/server/ai/aiTaskCommit.test.ts`, `src/app/api/workspaces/[workspaceId]/ai/tasks/commit/handlers.test.ts`, `src/features/editor/ai/aiTaskExtractionClient.test.ts`, `src/features/editor/session/useWorkspaceSession.test.tsx`

- [ ] **Step 1: Implement `AiTaskCommitService.commit()`.** Re-authorize, reload the document, verify revision and the source union, resolve each non-null candidate `assigneeId` to a current member display name, then build todo blocks with `checked: false`, `status: "todo"`, empty comments and rich text derived from the title. For selection, insert the first item after the source block's descendants and each following item after the prior created item; for document scope append in candidate order.

```ts
const todo = {
  ...createBlock("todo", now, candidate.title, nextBlockId()),
  assignee: memberById.get(candidate.assigneeId ?? "")?.displayName ?? "",
  dueDate: candidate.dueDate ?? "",
  status: "todo" as const,
};
```

- [ ] **Step 2: Persist using `PostgresDocumentStore.saveDocument(actor.id, publicId, nextDocument, expectedRevision, idempotencyKey)`.** The service must treat `DocumentRevisionConflictError` as `source_changed`, return its existing snapshot on idempotent retry, and never persist an empty selection of candidates.

- [ ] **Step 3: Add a JSON confirmation route and strict browser client.** `commit` returns the standard document snapshot. The client creates a new idempotency key for every distinct confirmation attempt, parses stable error JSON, validates SSE terminal ordering for extraction, sends `AbortSignal` to extraction, and calls the current cancellation endpoint after receiving a run ID.

- [ ] **Step 4: Expose `installRemoteDocumentSnapshot(snapshot)` from `useWorkspaceSession`.** Clear any save timer, replace only the active document in `currentRef` and React snapshot, set its returned revision, advance `savedRevision` to the local revision, set remote save status, and do not schedule another full-document save for the committed result.

- [ ] **Step 5: Add deferred tests for edited candidates, no selected candidates, removed members, invalid dates, anchor deletion, revision conflicts, transactional idempotency, client SSE protocol errors, cancellation, and session snapshot installation.** Do not execute them in this delivery.

- [ ] **Step 6: Commit.**

```bash
git add src/server/ai/aiTaskCommit.ts src/server/ai/aiTaskCommit.test.ts src/app/api/workspaces/[workspaceId]/ai/tasks/commit src/features/editor/ai/aiTaskExtractionClient.ts src/features/editor/ai/aiTaskExtractionClient.test.ts src/features/editor/session/useWorkspaceSession.ts src/features/editor/session/useWorkspaceSession.test.tsx
git commit -m "feat: confirm AI task candidates as todos"
```

### Task 4: Task Extraction Workbench

**Files:**
- Create: `src/features/editor/ai/AiTaskExtractionPanel.tsx`
- Modify: `src/features/editor/ai/AiTextToolsPanel.tsx`
- Modify: `src/features/editor/components/DocumentEditor.tsx`
- Modify: `src/features/editor/components/EditorPage.tsx`
- Modify: `src/features/editor/components/WorkspaceShell.tsx`
- Modify: `src/styles.css`
- Test: `src/features/editor/ai/AiTaskExtractionPanel.test.tsx`, `src/features/editor/ai/AiTextToolsPanel.test.tsx`, `src/features/editor/components/DocumentEditor.test.tsx`

- [ ] **Step 1: Create a focused `AiTaskExtractionPanel`.** Keep its state separate from text transformations: scope, run ID, abort controller, candidates, per-candidate write selection, error, and committing state. Render segmented scope controls, select-all/clear controls, wrapping title inputs, `type="date"` date inputs, a workspace-member select with an unassigned value, and Lucide delete buttons.

- [ ] **Step 2: Turn `AiTextToolsPanel` into the AI workbench shell.** Add “Text processing” and “Extract tasks” tabs while preserving M10.2 selection replacement behavior. Pass the active document, rich-text selection, workspace members, `onPrepareGeneration`, and a committed-snapshot callback into the task panel. Disable selection scope without a valid selection; allow document scope only when AI is available and the document is writable.

- [ ] **Step 3: Wire document and session callbacks.** `DocumentEditor` passes its current document and already-loaded workspace members. `EditorPage` forwards a successful committed snapshot upward. `WorkspaceShell` exposes the callback only in database mode and delegates it to `session.installRemoteDocumentSnapshot`; local mode has no task endpoint or AI confirmation path.

- [ ] **Step 4: Add responsive workbench CSS.** Preserve the fixed desktop panel and mobile full-screen layout. Give the candidate list a bounded scrolling body, use `min-width: 0`, `overflow-wrap: anywhere`, stable control rows, and no horizontal scrolling. Keep the AI and document-context panels mutually exclusive.

- [ ] **Step 5: Add deferred component coverage for scope availability, preview-only generation, candidate edit/delete/select, stop/retry, disabled confirmation, successful snapshot installation, conflict retention, member menu values, desktop mutual exclusion, and mobile layout.** Do not run component tests or a build in this delivery.

- [ ] **Step 6: Commit.**

```bash
git add src/features/editor/ai/AiTaskExtractionPanel.tsx src/features/editor/ai/AiTaskExtractionPanel.test.tsx src/features/editor/ai/AiTextToolsPanel.tsx src/features/editor/ai/AiTextToolsPanel.test.tsx src/features/editor/components/DocumentEditor.tsx src/features/editor/components/DocumentEditor.test.tsx src/features/editor/components/EditorPage.tsx src/features/editor/components/WorkspaceShell.tsx src/features/editor/session/useWorkspaceSession.ts src/styles.css
git commit -m "feat: add AI task extraction workbench"
```

### Task 5: Delivery Record and Deferred Verification

**Files:**
- Create: `docs/superpowers/verification/2026-07-29-m10-3-task-extraction.md`
- Modify: `docs/superpowers/specs/2026-07-29-m10-3-task-extraction-design-zh.md`

- [ ] **Step 1: Record the user-directed verification restriction.** State that M10.3 focused Vitest, full Vitest, TypeScript no-emit, production build, Compose validation, and PostgreSQL integration tests were deliberately not run. Do not mark any of them as passed.

- [ ] **Step 2: When verification is explicitly re-enabled, run the targeted server, route, client, session, and component tests; then run full Vitest, `pnpm exec tsc --noEmit`, `pnpm build`, `docker compose config --quiet`, and conditional `pnpm test:postgres`.** Record exact commands, exit codes, counts, and the PostgreSQL configuration state.

- [ ] **Step 3: Commit the delivery record.**

```bash
git add -f docs/superpowers/specs/2026-07-29-m10-3-task-extraction-design-zh.md docs/superpowers/plans/2026-07-29-m10-3-task-extraction.md docs/superpowers/verification/2026-07-29-m10-3-task-extraction.md
git commit -m "docs: record M10.3 task extraction delivery"
```

## Plan Review

- Spec coverage: Task 1 provides structured runs and cancellation; Task 2 supplies authoritative source validation and safe candidates; Task 3 provides confirmation, member mapping, placement, idempotency, and snapshot installation; Task 4 provides the approved interface; Task 5 records the deferred validation state.
- Type consistency: `AiTaskCandidate.assigneeId` remains an ID over the wire and is mapped to `Block.assignee` display text only within the server commit transaction. Both extraction and confirmation use `AiTaskSource` and an explicit document revision.
- Scope control: the plan excludes semantic search, vectors, audio transcription, automatic assignment, notifications, arbitrary task insertion points, local-mode AI, and tests/build execution under the active user instruction.
