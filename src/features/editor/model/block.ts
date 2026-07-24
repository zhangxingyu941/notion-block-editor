import type { RichTextDocument } from "../../../shared/richText";

export type BlockType =
  | "paragraph"
  | "heading"
  | "todo"
  | "quote"
  | "code"
  | "image"
  | "file"
  | "table"
  | "kanban"
  | "divider"
  | "bulletedList"
  | "numberedList"
  | "toggle"
  | "formula"
  | "linkCard"
  | "markdown";

export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

export type BlockStatus = "unset" | "todo" | "in-progress" | "review" | "done";

export interface BlockComment {
  id: string;
  author: string;
  body: string;
  time: string;
  createdAt: number;
  resolved: boolean;
  resolvedAt?: number;
}

export interface AttachmentBlockData {
  kind: "image" | "file";
  key: string;
  mimeType: string;
  name: string;
  size: number;
  url: string;
}

export interface TableBlockData {
  kind: "table";
  columns: Array<{ id: string; name: string }>;
  rows: Array<{ id: string; cells: Record<string, string> }>;
}

export interface KanbanBlockData {
  kind: "kanban";
  columns: Array<{
    id: string;
    title: string;
    cards: Array<{ id: string; title: string }>;
  }>;
}

export interface ToggleBlockData {
  kind: "toggle";
  collapsed: boolean;
}

export interface FormulaBlockData {
  kind: "formula";
  latex: string;
}

export interface LinkCardBlockData {
  kind: "linkCard";
  url: string;
  title: string;
  description: string;
}

export const MARKDOWN_BLOCK_FLAVORS = [
  "footnote",
  "frontmatter",
  "mermaid",
  "rawHtml",
  "unknownExtension",
] as const;

export type MarkdownBlockFlavor = typeof MARKDOWN_BLOCK_FLAVORS[number];

export interface MarkdownBlockData {
  kind: "markdown";
  flavor: MarkdownBlockFlavor;
  language: string;
}

export type BlockData =
  | AttachmentBlockData
  | TableBlockData
  | KanbanBlockData
  | ToggleBlockData
  | FormulaBlockData
  | LinkCardBlockData
  | MarkdownBlockData;

export function isMarkdownBlockData(value: unknown): value is MarkdownBlockData {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }

  const data = value as Record<string, unknown>;
  return data.kind === "markdown"
    && typeof data.language === "string"
    && MARKDOWN_BLOCK_FLAVORS.includes(data.flavor as MarkdownBlockFlavor);
}

export interface Block {
  id: string;
  type: BlockType;
  headingLevel: HeadingLevel;
  content: string;
  richText: RichTextDocument | null;
  data: BlockData | null;
  checked: boolean;
  comments: BlockComment[];
  assignee: string;
  dueDate: string;
  status: BlockStatus;
  parentId: string | null;
  children: string[];
  createdAt: number;
  updatedAt: number;
}

export interface EditorDocument {
  id: string;
  title: string;
  templateId?: string;
  pinned?: boolean;
  blocks: Block[];
  updatedAt: number;
}

export interface EditorWorkspace {
  documents: EditorDocument[];
  activeDocumentId: string;
  updatedAt: number;
}

export type MoveDirection = "up" | "down";
