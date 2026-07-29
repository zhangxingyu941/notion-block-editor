import type { Pool, PoolClient } from "pg";

export interface AiDocumentEmbeddingInput {
  blockId: string;
  chunkOrder: number;
  contentHash: string;
  documentId: string;
  documentRevision: number;
  embedding: number[];
  embeddingModel: string;
  endCodePoint: number;
  startCodePoint: number;
  workspaceId: string;
}

export interface AiDocumentEmbeddingCandidate extends AiDocumentEmbeddingInput {
  createdAt: number;
}

export interface StaleAiDocument {
  documentId: string;
  revision: number;
  userId: string;
  workspaceId: string;
}

interface ReplaceAiDocumentRevisionInput {
  documentId: string;
  documentRevision: number;
  embeddingModel: string;
  entries: AiDocumentEmbeddingInput[];
  workspaceId: string;
}

export class PostgresAiDocumentIndexStore {
  constructor(private readonly pool: Pool) {}

  async replaceCurrentRevision(input: ReplaceAiDocumentRevisionInput): Promise<boolean> {
    const client = await this.pool.connect();
    let inTransaction = false;
    try {
      await client.query("BEGIN");
      inTransaction = true;
      const revision = await currentRevision(client, input.workspaceId, input.documentId);
      if (revision !== input.documentRevision) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return false;
      }

      await client.query(
        `DELETE FROM ai_document_embeddings
         WHERE workspace_id = $1 AND document_id = $2`,
        [input.workspaceId, input.documentId],
      );
      await client.query(
        `DELETE FROM ai_document_index_states
         WHERE workspace_id = $1 AND document_id = $2`,
        [input.workspaceId, input.documentId],
      );
      const createdAt = Date.now();
      for (const entry of input.entries) {
        assertEntryMatchesRevision(entry, input);
        await client.query(
          `INSERT INTO ai_document_embeddings (
             workspace_id, document_id, document_revision, embedding_model, block_id,
             start_code_point, end_code_point, content_hash, chunk_order, embedding, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            entry.workspaceId,
            entry.documentId,
            entry.documentRevision,
            entry.embeddingModel,
            entry.blockId,
            entry.startCodePoint,
            entry.endCodePoint,
            entry.contentHash,
            entry.chunkOrder,
            entry.embedding,
            createdAt,
          ],
        );
      }
      await client.query(
        `INSERT INTO ai_document_index_states (
           workspace_id, document_id, document_revision, embedding_model, indexed_at
         ) VALUES ($1, $2, $3, $4, $5)`,
        [
          input.workspaceId,
          input.documentId,
          input.documentRevision,
          input.embeddingModel,
          createdAt,
        ],
      );
      await client.query("COMMIT");
      inTransaction = false;
      return true;
    } catch (error) {
      if (inTransaction) await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async listCurrentCandidates(
    workspaceId: string,
    embeddingModel: string,
  ): Promise<AiDocumentEmbeddingCandidate[]> {
    const result = await this.pool.query(
      `SELECT embeddings.workspace_id, embeddings.document_id, embeddings.document_revision,
              embeddings.embedding_model, embeddings.block_id, embeddings.start_code_point,
              embeddings.end_code_point, embeddings.content_hash, embeddings.chunk_order,
              embeddings.embedding, embeddings.created_at
       FROM ai_document_embeddings embeddings
       INNER JOIN editor_documents documents
         ON documents.workspace_id = embeddings.workspace_id
        AND documents.id = embeddings.document_id
        AND documents.revision = embeddings.document_revision
       INNER JOIN ai_document_index_states states
         ON states.workspace_id = embeddings.workspace_id
        AND states.document_id = embeddings.document_id
        AND states.embedding_model = embeddings.embedding_model
        AND states.document_revision = embeddings.document_revision
       WHERE embeddings.workspace_id = $1 AND embeddings.embedding_model = $2
       ORDER BY embeddings.document_id, embeddings.block_id, embeddings.chunk_order`,
      [workspaceId, embeddingModel],
    );
    return result.rows.map((row) => embeddingFromRow(row));
  }

  async listStaleDocuments(embeddingModel: string, limit = 100): Promise<StaleAiDocument[]> {
    const result = await this.pool.query(
      `SELECT documents.workspace_id, documents.id AS document_id,
              documents.revision, documents.created_by
       FROM editor_documents documents
       INNER JOIN editor_workspaces workspaces
         ON workspaces.id = documents.workspace_id
       LEFT JOIN ai_document_index_states states
         ON states.workspace_id = documents.workspace_id
        AND states.document_id = documents.id
        AND states.embedding_model = $1
        AND states.document_revision = documents.revision
       WHERE workspaces.deleted_at IS NULL AND states.document_id IS NULL
       ORDER BY documents.updated_at, documents.workspace_id, documents.id
       LIMIT $2`,
      [embeddingModel, boundedLimit(limit)],
    );
    return result.rows.map((row) => ({
      documentId: String(row.document_id),
      revision: Number(row.revision),
      userId: String(row.created_by),
      workspaceId: String(row.workspace_id),
    }));
  }

  async hasStaleDocuments(workspaceId: string, embeddingModel: string): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1
       FROM editor_documents documents
       LEFT JOIN ai_document_index_states states
         ON states.workspace_id = documents.workspace_id
        AND states.document_id = documents.id
        AND states.embedding_model = $2
        AND states.document_revision = documents.revision
       WHERE documents.workspace_id = $1 AND states.document_id IS NULL
       LIMIT 1`,
      [workspaceId, embeddingModel],
    );
    return result.rowCount === 1;
  }
}

async function currentRevision(client: PoolClient, workspaceId: string, documentId: string) {
  const result = await client.query(
    `SELECT revision
     FROM editor_documents
     WHERE workspace_id = $1 AND id = $2
     FOR UPDATE`,
    [workspaceId, documentId],
  );
  return result.rows[0] ? Number(result.rows[0].revision) : null;
}

function assertEntryMatchesRevision(
  entry: AiDocumentEmbeddingInput,
  input: ReplaceAiDocumentRevisionInput,
) {
  if (entry.workspaceId !== input.workspaceId || entry.documentId !== input.documentId
    || entry.documentRevision !== input.documentRevision
    || entry.embeddingModel !== input.embeddingModel || entry.embedding.length === 0) {
    throw new Error("invalid_document_embedding_entry");
  }
}

function embeddingFromRow(row: Record<string, unknown>): AiDocumentEmbeddingCandidate {
  const embedding = Array.isArray(row.embedding) ? row.embedding.map(Number) : [];
  if (embedding.length === 0 || embedding.some((value) => !Number.isFinite(value))) {
    throw new Error("invalid_document_embedding_row");
  }
  return {
    blockId: String(row.block_id),
    chunkOrder: Number(row.chunk_order),
    contentHash: String(row.content_hash),
    createdAt: Number(row.created_at),
    documentId: String(row.document_id),
    documentRevision: Number(row.document_revision),
    embedding,
    embeddingModel: String(row.embedding_model),
    endCodePoint: Number(row.end_code_point),
    startCodePoint: Number(row.start_code_point),
    workspaceId: String(row.workspace_id),
  };
}

function boundedLimit(value: number) {
  if (!Number.isSafeInteger(value) || value <= 0) return 1;
  return Math.min(value, 100);
}
