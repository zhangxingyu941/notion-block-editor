import type { PoolClient } from "pg";
import type { Block, BlockComment, EditorDocument } from "../features/editor/model/block";
import { normalizeDocumentForStorage } from "./richTextBlockStorage";

type QueryExecutor = Pick<PoolClient, "query">;

interface StoredBlockRow {
  id: string;
  type: string;
  heading_level: number;
  content: string;
  rich_text: unknown;
  data: unknown;
  checked: boolean;
  assignee: string;
  due_date: string;
  status: string;
  parent_id: string | null;
  position: number;
  created_at: number;
  updated_at: number;
}

interface StoredCommentRow extends BlockComment {
  block_id: string;
  resolved_at: number | null;
}

interface StoredRelationshipRow {
  parent_block_id: string;
  child_block_id: string;
  position: number;
}

export interface SyncDocumentResult {
  changed: boolean;
  document: EditorDocument;
}

export async function syncDocumentContents(
  executor: QueryExecutor,
  workspaceId: string,
  document: EditorDocument,
  serverUpdatedAt: number,
): Promise<EditorDocument> {
  return (await syncDocumentContentsWithChange(
    executor,
    workspaceId,
    document,
    serverUpdatedAt,
  )).document;
}

export async function syncDocumentContentsWithChange(
  executor: QueryExecutor,
  workspaceId: string,
  document: EditorDocument,
  serverUpdatedAt: number,
): Promise<SyncDocumentResult> {
  const normalized = normalizeDocumentForStorage(document);
  const [blockResult, commentResult, relationshipResult] = await Promise.all([
    executor.query(
      `SELECT id, type, heading_level, content, rich_text, data, checked, assignee, due_date,
              status, parent_id, position, created_at, updated_at
       FROM editor_blocks
       WHERE workspace_id = $1 AND document_id = $2`,
      [workspaceId, document.id],
    ),
    executor.query(
      `SELECT comments.id, comments.block_id, comments.author, comments.body,
              comments.time_label, comments.created_at, comments.resolved, comments.resolved_at
       FROM block_comments comments
       INNER JOIN editor_blocks blocks
         ON blocks.workspace_id = comments.workspace_id AND blocks.id = comments.block_id
       WHERE comments.workspace_id = $1 AND blocks.document_id = $2`,
      [workspaceId, document.id],
    ),
    executor.query(
      `SELECT relationships.parent_block_id, relationships.child_block_id, relationships.position
       FROM block_relationships relationships
       INNER JOIN editor_blocks blocks
         ON blocks.workspace_id = relationships.workspace_id
        AND blocks.id = relationships.parent_block_id
       WHERE relationships.workspace_id = $1 AND blocks.document_id = $2`,
      [workspaceId, document.id],
    ),
  ]);

  const currentBlocks = new Map<string, StoredBlockRow>(
    blockResult.rows.map((row) => [String(row.id), {
      assignee: String(row.assignee),
      checked: Boolean(row.checked),
      content: String(row.content),
      created_at: Number(row.created_at),
      data: row.data ?? null,
      due_date: String(row.due_date),
      heading_level: Number(row.heading_level),
      id: String(row.id),
      parent_id: row.parent_id === null ? null : String(row.parent_id),
      position: Number(row.position),
      rich_text: row.rich_text ?? null,
      status: String(row.status),
      type: String(row.type),
      updated_at: Number(row.updated_at),
    }]),
  );
  const currentComments = new Map<string, StoredCommentRow>();
  for (const row of commentResult.rows) {
    currentComments.set(String(row.id), {
      author: String(row.author),
      block_id: String(row.block_id),
      body: String(row.body),
      createdAt: Number(row.created_at),
      id: String(row.id),
      resolved: Boolean(row.resolved),
      resolvedAt: row.resolved_at === null ? undefined : Number(row.resolved_at),
      resolved_at: row.resolved_at === null ? null : Number(row.resolved_at),
      time: String(row.time_label),
    });
  }
  const currentChildren = new Map<string, string[]>();
  for (const row of relationshipResult.rows) {
    const parentId = String(row.parent_block_id);
    currentChildren.set(parentId, [
      ...(currentChildren.get(parentId) ?? []),
      String(row.child_block_id),
    ]);
  }

  const incomingIds = new Set(normalized.blocks.map((block) => block.id));
  let changed = false;
  for (const current of currentBlocks.values()) {
    if (!incomingIds.has(current.id)) {
      changed = true;
      await executor.query(
        "DELETE FROM editor_blocks WHERE workspace_id = $1 AND id = $2",
        [workspaceId, current.id],
      );
    }
  }

  const persistedBlocks: Block[] = [];
  for (const [position, block] of normalized.blocks.entries()) {
    const current = currentBlocks.get(block.id);
    const blockChanged = !current || !samePersistedBlock(current, block, position);
    if (blockChanged) {
      changed = true;
    }
    const persistedBlock: Block = {
      ...block,
      createdAt: current?.created_at ?? block.createdAt,
      updatedAt: blockChanged
        ? Math.max(serverUpdatedAt, block.updatedAt)
        : current.updated_at,
    };
    persistedBlocks.push(persistedBlock);

    if (!current) {
      await insertBlock(executor, workspaceId, document.id, persistedBlock, position);
    } else if (blockChanged) {
      await updateBlock(executor, workspaceId, persistedBlock, position);
    }

    if (await syncBlockComments(executor, workspaceId, persistedBlock, currentComments)) {
      changed = true;
    }
    if (await syncBlockRelationships(executor, workspaceId, persistedBlock, currentChildren)) {
      changed = true;
    }
  }

  return {
    changed,
    document: {
      ...normalized,
      blocks: persistedBlocks,
      updatedAt: serverUpdatedAt,
    },
  };
}

function samePersistedBlock(
  current: StoredBlockRow,
  block: Block,
  position: number,
) {
  return current.type === block.type
    && current.heading_level === block.headingLevel
    && current.content === block.content
    && sameJson(current.rich_text, block.richText)
    && sameJson(current.data, block.data)
    && current.checked === block.checked
    && current.assignee === block.assignee
    && current.due_date === block.dueDate
    && current.status === block.status
    && current.parent_id === block.parentId
    && current.position === position
    && current.updated_at === block.updatedAt;
}

async function insertBlock(
  executor: QueryExecutor,
  workspaceId: string,
  documentId: string,
  block: Block,
  position: number,
) {
  await executor.query(
    `INSERT INTO editor_blocks
     (workspace_id, id, document_id, type, heading_level, content, rich_text, data, checked, assignee, due_date,
      status, parent_id, position, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11, $12, $13, $14, $15, $16)`,
    [
      workspaceId,
      block.id,
      documentId,
      block.type,
      block.headingLevel,
      block.content,
      block.richText ? JSON.stringify(block.richText) : null,
      block.data ? JSON.stringify(block.data) : null,
      block.checked,
      block.assignee,
      block.dueDate,
      block.status,
      block.parentId,
      position,
      block.createdAt,
      block.updatedAt,
    ],
  );
}

async function updateBlock(
  executor: QueryExecutor,
  workspaceId: string,
  block: Block,
  position: number,
) {
  await executor.query(
    `UPDATE editor_blocks
     SET type = $1, heading_level = $2, content = $3, rich_text = $4::jsonb, data = $5::jsonb,
         checked = $6, assignee = $7, due_date = $8, status = $9, parent_id = $10,
         position = $11, updated_at = $12
     WHERE workspace_id = $13 AND id = $14`,
    [
      block.type,
      block.headingLevel,
      block.content,
      block.richText ? JSON.stringify(block.richText) : null,
      block.data ? JSON.stringify(block.data) : null,
      block.checked,
      block.assignee,
      block.dueDate,
      block.status,
      block.parentId,
      position,
      block.updatedAt,
      workspaceId,
      block.id,
    ],
  );
}

async function syncBlockComments(
  executor: QueryExecutor,
  workspaceId: string,
  block: Block,
  currentComments: Map<string, StoredCommentRow>,
) {
  let changed = false;
  const incomingIds = new Set(block.comments.map((comment) => comment.id));
  for (const current of currentComments.values()) {
    if (current.block_id === block.id && !incomingIds.has(current.id)) {
      changed = true;
      await executor.query(
        "DELETE FROM block_comments WHERE workspace_id = $1 AND id = $2",
        [workspaceId, current.id],
      );
    }
  }

  for (const comment of block.comments) {
    const current = currentComments.get(comment.id);
    const values = [
      comment.author,
      comment.body,
      comment.time,
      comment.createdAt,
      comment.resolved,
      comment.resolvedAt ?? null,
    ];
    if (!current) {
      changed = true;
      await executor.query(
        `INSERT INTO block_comments
         (workspace_id, id, block_id, author, body, time_label, created_at, resolved, resolved_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [workspaceId, comment.id, block.id, ...values],
      );
    } else if (!sameComment(current, comment)) {
      changed = true;
      await executor.query(
        `UPDATE block_comments
         SET author = $1, body = $2, time_label = $3, created_at = $4, resolved = $5, resolved_at = $6
         WHERE workspace_id = $7 AND id = $8`,
        [...values, workspaceId, comment.id],
      );
    }
  }
  return changed;
}

async function syncBlockRelationships(
  executor: QueryExecutor,
  workspaceId: string,
  block: Block,
  currentChildren: Map<string, string[]>,
) {
  const children = block.children;
  if (sameArray(currentChildren.get(block.id) ?? [], children)) {
    return false;
  }

  await executor.query(
    "DELETE FROM block_relationships WHERE workspace_id = $1 AND parent_block_id = $2",
    [workspaceId, block.id],
  );
  for (const [position, childId] of children.entries()) {
    await executor.query(
      `INSERT INTO block_relationships (workspace_id, parent_block_id, child_block_id, position)
       VALUES ($1, $2, $3, $4)`,
      [workspaceId, block.id, childId, position],
    );
  }
  return true;
}

function sameComment(current: StoredCommentRow, comment: BlockComment) {
  return current.author === comment.author
    && current.body === comment.body
    && current.time === comment.time
    && current.createdAt === comment.createdAt
    && current.resolved === comment.resolved
    && current.resolved_at === (comment.resolvedAt ?? null);
}

function sameArray(left: string[], right: string[]) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameJson(left: unknown, right: unknown) {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}
