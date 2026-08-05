import { yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import type { Block, EditorDocument } from "../model/block";
import { isRichTextBlockType } from "../model/documentBlockOperations";
import { richTextSchema } from "../../../shared/richTextSchema";
import {
  createRichTextFromPlainText,
  normalizeRichText,
  projectRichTextContent,
  type RichTextDocument,
} from "../../../shared/richText";
import { getBlockCollaborationField } from "./yjsWorkspaceMapping";
import type * as Y from "yjs";

export const BLOCK_CONTENT_MAP = "block-content";
export const DOCUMENT_STRUCTURE_MAP = "document-structure";

interface MaterializeBlockContent {
  checked?: boolean;
  content?: string;
  richText?: RichTextDocument | null;
  updatedAt?: number;
}

function normalizeBlockRichText(block: Block, content: string, richText: RichTextDocument | null | undefined): RichTextDocument | null {
  if (!isRichTextBlockType(block.type)) {
    return null;
  }

  try {
    return richText ? normalizeRichText(richText) : createRichTextFromPlainText(content);
  } catch {
    return createRichTextFromPlainText(content);
  }
}

/**
 * 从 block-content:<blockId> XmlFragment 精确还原富文本（字符级 CRDT 合并结果）。
 * 空 fragment 或转换失败返回 null，由调用方回退到 map 的整块 LWW 记录。
 */
function readFragmentRichText(ydoc: Y.Doc, blockId: string): RichTextDocument | null {
  const fragment = ydoc.getXmlFragment(getBlockCollaborationField(blockId));
  if (fragment.length === 0) {
    return null;
  }

  try {
    return normalizeRichText(yXmlFragmentToProseMirrorRootNode(fragment, richTextSchema).toJSON());
  } catch {
    return null;
  }
}

function mergeBlockContent(ydoc: Y.Doc, block: Block, content: MaterializeBlockContent): Block {
  const updatedAt = content.updatedAt ?? block.updatedAt;
  const fallbackContent = content.content ?? block.content;
  let richText = normalizeBlockRichText(block, fallbackContent, content.richText ?? block.richText);
  let resolvedContent = fallbackContent;

  if (isRichTextBlockType(block.type)) {
    const fragmentRichText = readFragmentRichText(ydoc, block.id);
    if (fragmentRichText) {
      richText = fragmentRichText;
      resolvedContent = projectRichTextContent(fragmentRichText);
    }
  }

  return {
    ...block,
    checked: content.checked ?? block.checked,
    content: resolvedContent,
    richText,
    updatedAt: Math.max(block.updatedAt, updatedAt),
  };
}

/**
 * 把已合并的 Yjs 文档物化成 EditorDocument，用于服务端落库。
 * 以 document-structure map 为骨架（含块的元数据），用 block-content map
 * 按字段覆盖 checked（LWW）；富文本优先从 XmlFragment 字符级还原，
 * fragment 为空或无法解析时回退 block-content map 的整块 LWW 记录。
 * 任一 map 缺失或文档从未同步时返回 null。
 */
export function materializeDocumentFromYDoc(
  ydoc: Y.Doc,
  documentId: string,
): EditorDocument | null {
  const structureMap = ydoc.getMap<{
    blocks: Block[];
    documentId: string;
    pinned?: boolean;
    templateId?: string;
    title: string;
    updatedAt: number;
  }>(DOCUMENT_STRUCTURE_MAP);
  const structure = structureMap.get(documentId);
  if (!structure || structure.documentId !== documentId) {
    return null;
  }

  const contentMap = ydoc.getMap<MaterializeBlockContent>(BLOCK_CONTENT_MAP);
  if (contentMap.size === 0) {
    return null;
  }

  const blocks = structure.blocks.map((block) => {
    const record = contentMap.get(block.id);
    return record ? mergeBlockContent(ydoc, block, record) : block;
  });

  return {
    blocks,
    id: structure.documentId,
    pinned: structure.pinned,
    templateId: structure.templateId,
    title: structure.title,
    updatedAt: structure.updatedAt,
  };
}
