# M9.1 Incremental Document Saves Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace remote full-document/workspace rewrites with revision-checked, idempotent, block-level PostgreSQL synchronization that never overwrites a concurrent committed update.

**Architecture:** Add a server-owned `editor_documents.revision` and a workspace/document-scoped idempotency table. The document repository sends `{ document, expectedRevision, requestId }`; PostgreSQL locks the document, rejects stale revisions with `409`, and diffs normalized blocks, relationships, comments, and metadata inside one transaction. The legacy workspace save path uses the same diff routines for compatibility while the remote editor stores revision baselines per document.

**Tech Stack:** Next.js route handlers, TypeScript, PostgreSQL/pg, pg-mem migration tests, Vitest, React Testing Library, Playwright.

---

## File Map

- Modify `src/server/database/migrations.ts` and `src/server/database/migrations.test.ts` for the revision column and idempotency table.
- Modify `src/server/postgresDocumentStore.ts` and `src/server/postgresDocumentStore.test.ts` for normalized SQL diffing, revision conflicts, idempotent replay, and revision-bearing snapshots.
- Modify `src/app/api/documents/handlers.ts`, `src/app/api/documents/handlers.test.ts`, and the document route tests for request validation and `409` mapping.
- Modify `src/shared/workspaceApi.ts`, `src/features/editor/persistence/apiClient.ts`, and `src/features/editor/persistence/apiClient.test.ts` for typed conflict details.
- Modify `src/features/editor/persistence/documentRepository.ts` and its tests for the conditional save contract.
- Modify `src/shared/workspace.ts`, `src/server/postgresWorkspaceStore.ts`, `src/features/editor/session/useWorkspaceSession.ts`, and `src/features/editor/session/useWorkspaceSession.test.tsx` for per-document revision baselines and legacy workspace diff saves.
- Modify `src/app/documents/[documentId]/DocumentRouteClient.tsx` and its tests for conflict-safe save state.
- Add `e2e/document-incremental-save.spec.ts` for the remote two-client stale-write scenario when the configured database service is available.

### Task 1: Add the persistence schema

**Files:**
- Modify: `src/server/database/migrations.ts`
- Test: `src/server/database/migrations.test.ts`

- [ ] **Step 1: Write failing migration assertions.** Add tests that migrate a fresh pg-mem pool and query:

```ts
await expect(pool.query(
  "SELECT revision FROM editor_documents WHERE workspace_id = $1 AND id = $2",
  ["workspace-1", "document-1"],
)).resolves.toMatchObject({ rows: [{ revision: 1 }] });

await expect(pool.query(
  "SELECT column_name FROM information_schema.columns WHERE table_name = 'document_write_requests'",
)).resolves.toMatchObject({
  rows: expect.arrayContaining([
    { column_name: "request_id" },
    { column_name: "resulting_revision" },
    { column_name: "response" },
  ]),
});
```

- [ ] **Step 2: Run the migration test to verify it fails.**

Run: `pnpm exec vitest run src/server/database/migrations.test.ts`

Expected: FAIL because `editor_documents.revision` and `document_write_requests` do not exist.

- [ ] **Step 3: Implement the migration.** Add migration ID `2026-07-24-incremental-document-saves`, apply `ALTER TABLE editor_documents ADD COLUMN revision BIGINT NOT NULL DEFAULT 1`, create `document_write_requests` with workspace/document foreign keys, and insert the migration marker only after all statements succeed. Use the existing migration lock and transaction pattern so rerunning `migrateDatabase(pool)` is a no-op.

- [ ] **Step 4: Run the migration test to verify it passes.**

Run: `pnpm exec vitest run src/server/database/migrations.test.ts`

Expected: PASS, including the existing migration suite.

- [ ] **Step 5: Commit the schema change.**

```powershell
git add src/server/database/migrations.ts src/server/database/migrations.test.ts
git commit -m "feat: add document save revision schema"
```

### Task 2: Implement revision-checked document diff persistence

**Files:**
- Modify: `src/server/postgresDocumentStore.ts`
- Test: `src/server/postgresDocumentStore.test.ts`

- [ ] **Step 1: Write failing store tests for the new contract.** Add tests that call:

```ts
const initial = await store.loadDocument("owner-1", "public-document-1");
const next = updateDocumentForTest(initial.document, "Updated body", 2000);

const saved = await store.saveDocument(
  "owner-1",
  "public-document-1",
  next,
  initial.revision,
  "save-request-1",
);

expect(saved.revision).toBe(initial.revision + 1);
await expect(store.saveDocument(
  "owner-1",
  "public-document-1",
  next,
  initial.revision,
  "save-request-1",
)).resolves.toEqual(saved);
```

Also add a stale writer test: load the same initial snapshot twice, save the first update, expect the second update with the old revision to reject with `DocumentRevisionConflictError`, then assert the first writer's block content remains in PostgreSQL and `document_versions` has only one new version.

- [ ] **Step 2: Run the focused store tests to verify they fail.**

Run: `pnpm exec vitest run src/server/postgresDocumentStore.test.ts`

Expected: FAIL because snapshots have no revision, `saveDocument` has no conditional arguments, and no conflict error exists.

- [ ] **Step 3: Add the store error and snapshot contract.** Export `DocumentRevisionConflictError` with `current: DocumentSnapshot`, add `revision` to `DocumentSnapshot`, and change `saveDocument` to accept `expectedRevision` and `requestId`. Update `loadDocument` and `createDocument` to read/return the database revision.

- [ ] **Step 4: Implement the transactional idempotency and conflict checks.** In `saveDocument`, authorize first, begin a transaction, lock the document row with `FOR UPDATE`, look up `(workspace_id, document_id, request_id)`, and return the stored response when present. If the locked revision differs from `expectedRevision`, load the current snapshot through the transaction executor, roll back, and throw `DocumentRevisionConflictError` without mutating any table.

- [ ] **Step 5: Implement normalized block and relationship diffing.** Read current blocks, comments, and relationships into maps. Normalize each incoming block with `normalizeBlockForStorage`, compare all persisted fields including rich text/data JSON, and issue only the needed `INSERT`/`UPDATE`/`DELETE` statements. For relationships, delete rows only for parents whose child list changed, then insert the new ordered children. For comments, upsert changed comments and delete IDs explicitly absent from an affected block. Update document metadata and revision in the same transaction, write the deduplicated history snapshot, load the committed snapshot, and insert the JSON response into `document_write_requests` before commit.

- [ ] **Step 6: Set server-owned timestamps.** Ensure the saved document and changed blocks use `Math.max(now(), currentUpdatedAt + 1)` and do not accept an older client `updatedAt` as the document timestamp. Preserve each existing block's `createdAt` when the block ID is unchanged.

- [ ] **Step 7: Run the focused store tests and the existing document store suite.**

Run: `pnpm exec vitest run src/server/postgresDocumentStore.test.ts`

Expected: PASS, including unchanged author/public ID behavior, rich text projection, history restore, and the new diff/idempotency/concurrency assertions.

- [ ] **Step 8: Commit the persistence implementation.**

```powershell
git add src/server/postgresDocumentStore.ts src/server/postgresDocumentStore.test.ts
git commit -m "feat: persist documents with optimistic revisions"
```

### Task 3: Expose the conditional save API

**Files:**
- Modify: `src/app/api/documents/handlers.ts`
- Modify: `src/app/api/documents/handlers.test.ts`
- Modify: `src/app/api/documents/[documentId]/route.ts` only if the handler export signature requires it
- Modify: `src/shared/workspaceApi.ts`

- [ ] **Step 1: Write failing route tests.** Add tests that require `expectedRevision` and a valid `requestId`, pass both values to `documentStore.saveDocument`, and map `DocumentRevisionConflictError` to:

```json
{
  "code": "document_revision_conflict",
  "error": "文档已被其他成员更新，请重新加载后再提交",
  "revision": 2,
  "snapshot": { "access": {}, "document": {}, "revision": 2 }
}
```

Add invalid cases for missing request ID, invalid request ID characters/length, and non-integer revision; each must return `400` without calling the store.

- [ ] **Step 2: Run the focused route tests to verify they fail.**

Run: `pnpm exec vitest run src/app/api/documents/handlers.test.ts`

Expected: FAIL because the handler currently accepts only `{ document }` and maps no revision conflict.

- [ ] **Step 3: Implement request parsing and error mapping.** Parse `expectedRevision` and `requestId`, validate them before `parseDocumentPayload`, call `saveDocument(user.id, publicId, document, expectedRevision, requestId)`, and return a stable `400` contract for malformed values. Map `DocumentRevisionConflictError` to status `409` with `code`, `error`, `revision`, and `snapshot`.

- [ ] **Step 4: Update shared error typing.** Extend `ApiErrorPayload` with optional `revision` and `snapshot` fields so the client can preserve conflict details without weakening existing error handling.

- [ ] **Step 5: Run the route and type checks.**

Run: `pnpm exec vitest run src/app/api/documents/handlers.test.ts && pnpm exec tsc --noEmit`

Expected: PASS with no TypeScript errors.

- [ ] **Step 6: Commit the API contract.**

```powershell
git add src/app/api/documents/handlers.ts src/app/api/documents/handlers.test.ts src/app/api/documents/[documentId]/route.ts src/shared/workspaceApi.ts
git commit -m "feat: expose conditional document save API"
```

### Task 4: Carry revision and idempotency through the client

**Files:**
- Modify: `src/features/editor/persistence/apiClient.ts`
- Modify: `src/features/editor/persistence/apiClient.test.ts`
- Modify: `src/features/editor/persistence/documentRepository.ts`
- Modify: `src/features/editor/persistence/documentRepository.test.ts`
- Modify: `src/shared/workspace.ts`
- Modify: `src/features/editor/session/useWorkspaceSession.ts`
- Modify: `src/features/editor/session/useWorkspaceSession.test.tsx`
- Modify: `src/app/documents/[documentId]/DocumentRouteClient.tsx`
- Modify: `src/app/documents/[documentId]/DocumentRouteClient.test.tsx`

- [ ] **Step 1: Write failing repository/client tests.** Update fixtures to include `revision: 1`. Assert that `repository.save(publicId, document, 1, "save-request-1")` sends:

```ts
JSON.stringify({ document, expectedRevision: 1, requestId: "save-request-1" })
```

Add an API client test that a `409` response exposes `code`, `status`, `revision`, and `snapshot` on `ApiRequestError`.

- [ ] **Step 2: Run the focused client tests to verify they fail.**

Run: `pnpm exec vitest run src/features/editor/persistence/apiClient.test.ts src/features/editor/persistence/documentRepository.test.ts`

Expected: FAIL because the repository still sends only `{ document }` and `ApiRequestError` discards conflict payload details.

- [ ] **Step 3: Implement typed conflict details and repository arguments.** Add `details?: { revision?: number; snapshot?: unknown }` to `ApiRequestError`, preserve those fields in `requestJson`, and change `DocumentRepository.save` to `(publicId, document, expectedRevision, requestId)`.

- [ ] **Step 4: Store revision baselines in remote workspace state.** Add optional `documentRevisions?: Record<string, number>` to `WorkspaceSnapshot` and `documentRevisions` to `CurrentWorkspaceState`. During remote hydration, copy the loaded active document revision into the map. On create, add the created revision; on delete, remove the deleted revision; on successful save, replace the active revision. Keep local repository snapshots valid by leaving the map optional.

- [ ] **Step 5: Reuse request IDs across retries.** In `useWorkspaceSession` and `DocumentRouteClient`, create a request ID when a save batch starts, pass the same ID through `repository.save`, and clear it only after a successful response or an explicit reload. Do not generate a new ID for a transport retry of the same revision.

- [ ] **Step 6: Preserve local edits on conflicts.** When `ApiRequestError.code === "document_revision_conflict"`, set save status to `failed`, keep the current document ref/content unchanged, and expose the existing error surface with a reload action. The conflict response snapshot must not be installed automatically.

- [ ] **Step 7: Run the focused client tests and type check.**

Run: `pnpm exec vitest run src/features/editor/persistence/apiClient.test.ts src/features/editor/persistence/documentRepository.test.ts src/app/documents/[documentId]/DocumentRouteClient.test.tsx src/features/editor/session/useWorkspaceSession.test.tsx; pnpm exec tsc --noEmit`

Expected: PASS and no type errors. Existing local-mode tests must continue to pass without a revision map.

- [ ] **Step 8: Commit the client protocol changes.**

```powershell
git add src/features/editor/persistence/apiClient.ts src/features/editor/persistence/apiClient.test.ts src/features/editor/persistence/documentRepository.ts src/features/editor/persistence/documentRepository.test.ts src/shared/workspace.ts src/features/editor/session/useWorkspaceSession.ts src/features/editor/session/useWorkspaceSession.test.tsx src/app/documents/[documentId]/DocumentRouteClient.tsx src/app/documents/[documentId]/DocumentRouteClient.test.tsx
git commit -m "feat: carry document revisions through remote saves"
```

### Task 5: Replace the legacy workspace full rewrite

**Files:**
- Modify: `src/server/postgresWorkspaceStore.ts`
- Test: `src/server/postgresWorkspaceStore.test.ts`
- Modify: `src/app/api/workspaces/handlers.ts` only if the response contract needs an explicit conflict mapping

- [ ] **Step 1: Write the failing compatibility test.** Seed two documents, save a workspace payload that changes one block and omits no unchanged document, then assert the unchanged document's block row ID, author, public ID, and content remain unchanged. Add a second test where an input document is removed and assert only that document and its dependent blocks/relationships/comments are deleted.

- [ ] **Step 2: Run the focused workspace store tests to verify the current regression.**

Run: `pnpm exec vitest run src/server/postgresWorkspaceStore.test.ts`

Expected: the new unchanged-document assertion fails because `saveWorkspace` currently executes `DELETE FROM editor_documents WHERE workspace_id = ...`.

- [ ] **Step 3: Extract a shared normalized document synchronizer.** Move the block/comment/relationship comparison and SQL writes from `PostgresDocumentStore` into a private helper module with an executor, workspace ID, current document row, incoming normalized document, and server timestamp. Both `saveDocument` and `saveWorkspace` must call this helper; the helper must not perform authorization or commit/rollback.

- [ ] **Step 4: Rewrite `saveWorkspace` as a transaction over document IDs.** Lock the workspace and visible documents, preserve existing `created_by`/`public_id`, update or insert only changed documents, delete only input-missing documents, repair member active-document preferences, and insert history snapshots only for changed documents. Remove the workspace-wide document delete and reinsert loop.

- [ ] **Step 5: Run the complete workspace store suite.**

Run: `pnpm exec vitest run src/server/postgresWorkspaceStore.test.ts`

Expected: PASS for existing workspace creation, permissions, private-document filtering, history restore, deletion, and the new no-full-rewrite assertions.

- [ ] **Step 6: Commit the compatibility path.**

```powershell
git add src/server/postgresWorkspaceStore.ts src/server/postgresWorkspaceStore.test.ts src/app/api/workspaces/handlers.ts
git commit -m "feat: diff legacy workspace saves"
```

### Task 6: Add end-to-end concurrency coverage and finish verification

**Files:**
- Create: `e2e/document-incremental-save.spec.ts`
- Modify: `docs/m8-status-zh.md` only if the final verification record needs the M9 start boundary documented

- [ ] **Step 1: Write the E2E scenario.** Using the existing `e2e/support.ts` helpers, create two authenticated browser contexts for the same writable workspace/document, load the same revision, save a change in context A, then submit context B's stale revision and assert the response is `409`, the UI still shows B's unsaved content, and a reload shows A's content.

- [ ] **Step 2: Run the new E2E test against the configured service.**

Run: `$env:E2E_BASE_URL='http://localhost:3001'; pnpm exec playwright test e2e/document-incremental-save.spec.ts`

Expected: PASS when PostgreSQL, web, and collaboration services are running; otherwise report the missing service explicitly without changing application code.

- [ ] **Step 3: Run the full verification suite.**

Run: `pnpm test --run; pnpm exec tsc --noEmit; pnpm build; git diff --check`

Expected: all Vitest tests pass, TypeScript exits 0, production build completes, and `git diff --check` reports no whitespace errors.

- [ ] **Step 4: Review the final diff and preserve unrelated work.** Confirm `src/features/editor/components/BlockList.tsx` remains the only pre-existing uncommitted file unless an implementation task explicitly touched it. Do not stage or revert that file.

- [ ] **Step 5: Commit verification/documentation changes.**

```powershell
git add e2e/document-incremental-save.spec.ts docs/m8-status-zh.md
git commit -m "test: verify incremental document save workflow"
```

## Plan Self-Review

- Spec coverage: schema, HTTP protocol, transaction ordering, SQL diffing, legacy workspace compatibility, client conflict behavior, migration rollback notes, and all specified tests are represented in Tasks 1-6.
- Placeholder scan: every implementation step has a concrete file, assertion, command, and expected result.
- Type consistency: `DocumentSnapshot.revision`, `DocumentRepository.save(publicId, document, expectedRevision, requestId)`, `ApiRequestError.details`, and `documentRevisions` are introduced once and used consistently across the server, repository, and session tasks.
- Scope check: background jobs, automatic merge, Yjs redesign, and local persistence remain explicitly out of scope, so the plan is one independently testable M9.1 slice.
