import { createHash } from "node:crypto";
import type { Block, EditorDocument } from "../../features/editor/model/block";
import { projectRichTextContent } from "../../shared/richText";

export const AI_INDEX_CHUNK_CHARS = 1_200;
export const AI_INDEX_CHUNK_OVERLAP = 160;

export interface AiDocumentChunk {
  blockId: string;
  chunkOrder: number;
  endCodePoint: number;
  startCodePoint: number;
  text: string;
}

export function projectAiDocumentChunks(document: EditorDocument): AiDocumentChunk[] {
  const title = document.title.trim();
  const chunks: AiDocumentChunk[] = [];

  for (const block of document.blocks) {
    const content = projectBlockText(block);
    if (!content.trim()) continue;

    for (const [chunkOrder, chunk] of splitCodePointText(
      content,
      AI_INDEX_CHUNK_CHARS,
      AI_INDEX_CHUNK_OVERLAP,
    ).entries()) {
      chunks.push({
        blockId: block.id,
        chunkOrder,
        endCodePoint: chunk.endCodePoint,
        startCodePoint: chunk.startCodePoint,
        text: title ? `${title}\n${chunk.text}` : chunk.text,
      });
    }
  }

  return chunks;
}

export function splitCodePointText(
  text: string,
  maxCharacters: number,
  overlapCharacters: number,
): Array<{ endCodePoint: number; startCodePoint: number; text: string }> {
  if (!Number.isSafeInteger(maxCharacters) || maxCharacters <= 0
    || !Number.isSafeInteger(overlapCharacters) || overlapCharacters < 0
    || overlapCharacters >= maxCharacters) {
    throw new Error("invalid_chunk_limits");
  }

  const points = Array.from(text);
  const chunks: Array<{ endCodePoint: number; startCodePoint: number; text: string }> = [];
  let startCodePoint = 0;

  while (startCodePoint < points.length) {
    const endCodePoint = Math.min(startCodePoint + maxCharacters, points.length);
    chunks.push({
      endCodePoint,
      startCodePoint,
      text: points.slice(startCodePoint, endCodePoint).join(""),
    });
    if (endCodePoint === points.length) break;
    startCodePoint = endCodePoint - overlapCharacters;
  }

  return chunks;
}

export function hashAiDocumentChunk(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function normalizeEmbedding(vector: number[]) {
  if (vector.length === 0 || vector.some((value) => !Number.isFinite(value))) {
    throw new Error("invalid_embedding");
  }
  const magnitude = Math.hypot(...vector);
  if (!Number.isFinite(magnitude) || magnitude === 0) throw new Error("invalid_embedding");
  return vector.map((value) => value / magnitude);
}

export function cosineSimilarity(left: number[], right: number[]): number | null {
  if (left.length === 0 || left.length !== right.length) return null;

  let leftMagnitude = 0;
  let rightMagnitude = 0;
  let dotProduct = 0;
  for (let index = 0; index < left.length; index += 1) {
    const leftValue = left[index];
    const rightValue = right[index];
    if (!Number.isFinite(leftValue) || !Number.isFinite(rightValue)) return null;
    leftMagnitude += leftValue * leftValue;
    rightMagnitude += rightValue * rightValue;
    dotProduct += leftValue * rightValue;
  }

  const denominator = Math.sqrt(leftMagnitude) * Math.sqrt(rightMagnitude);
  return denominator > 0 && Number.isFinite(denominator)
    ? dotProduct / denominator
    : null;
}

function projectBlockText(block: Block) {
  if (block.type === "image" || block.type === "file" || block.type === "divider") return "";
  if (block.richText) return projectRichTextContent(block.richText);

  const data = block.data;
  if (!data) return block.content;

  switch (data.kind) {
    case "table":
      return [
        data.columns.map((column) => column.name).join("\t"),
        ...data.rows.map((row) => data.columns.map((column) => row.cells[column.id] ?? "").join("\t")),
      ].join("\n");
    case "kanban":
      return data.columns.map((column) => [
        column.title,
        ...column.cards.map((card) => card.title),
      ].join("\n")).join("\n");
    case "formula":
      return data.latex;
    case "linkCard":
      return [data.title, data.description, data.url].filter(Boolean).join("\n");
    default:
      return block.content;
  }
}
