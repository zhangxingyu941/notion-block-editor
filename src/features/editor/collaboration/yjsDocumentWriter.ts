import { prosemirrorJSONToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import type * as Y from "yjs";
import type { EditorDocument } from "../model/block";
import { isRichTextBlockType } from "../model/documentBlockOperations";
import {
  createRichTextFromPlainText,
  normalizeRichText,
  type RichTextDocument,
} from "../../../shared/richText";
import { richTextSchema } from "../../../shared/richTextSchema";
import type {
  BlockContentRecord,
  DocumentStructureRecord,
} from "./collaborationTypes";
import { BLOCK_CONTENT_MAP, DOCUMENT_STRUCTURE_MAP } from "./materializeYjsDocument";
import {
  createBlockContentRecords,
  createDocumentStructureRecord,
  getBlockCollaborationField,
} from "./yjsWorkspaceMapping";

export {
  BLOCK_CONTENT_MAP,
  DOCUMENT_STRUCTURE_MAP,
};

type DocumentStructureBlock = DocumentStructureRecord["blocks"][number];
type DocumentStructureComment = DocumentStructureBlock["comments"][number];

function areStringArraysEqual(left: string[], right: string[]) {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function areCommentsEqual(left: DocumentStructureComment[], right: DocumentStructureComment[]) {
  return (
    left.length === right.length &&
    left.every((comment, index) => {
      const other = right[index];

      return (
        other &&
        comment.author === other.author &&
        comment.body === other.body &&
        comment.createdAt === other.createdAt &&
        comment.id === other.id &&
        comment.resolved === other.resolved
      );
    })
  );
}

function hasSameBlockStructure(left: DocumentStructureBlock, right: DocumentStructureBlock) {
  return (
    left.assignee === right.assignee &&
    left.createdAt === right.createdAt &&
    JSON.stringify(left.data) === JSON.stringify(right.data) &&
    left.dueDate === right.dueDate &&
    left.headingLevel === right.headingLevel &&
    left.id === right.id &&
    left.parentId === right.parentId &&
    left.status === right.status &&
    left.type === right.type &&
    areStringArraysEqual(left.children, right.children) &&
    areCommentsEqual(left.comments, right.comments)
  );
}

function hasSameDocumentStructure(left: DocumentStructureRecord, right: DocumentStructureRecord) {
  return (
    left.pinned === right.pinned &&
    left.templateId === right.templateId &&
    left.title === right.title &&
    left.blocks.length === right.blocks.length &&
    left.blocks.every((block, index) => hasSameBlockStructure(block, right.blocks[index]))
  );
}

/**
 * 把 BlockContentRecord 列表写入 block-content Y.Map，按 updatedAt LWW 覆盖。
 * 已存在且 updatedAt 更新或字段全等的记录跳过，避免无谓的 update 事件。
 */
export function writeRecordsToMap(map: Y.Map<BlockContentRecord>, records: BlockContentRecord[]) {
  records.forEach((record) => {
    const current = map.get(record.blockId);

    if (
      current?.content === record.content &&
      current.documentId === record.documentId &&
      JSON.stringify(current.richText ?? null) === JSON.stringify(record.richText ?? null) &&
      current.updatedAt === record.updatedAt
    ) {
      return;
    }

    if (current && current.updatedAt > record.updatedAt) {
      return;
    }

    map.set(record.blockId, record);
  });
}

/**
 * 把 DocumentStructureRecord 写入 document-structure Y.Map，按 updatedAt LWW 覆盖。
 * 结构全等或已存在更 updatedAt 时跳过。
 */
export function writeDocumentStructureToMap(
  map: Y.Map<DocumentStructureRecord>,
  record: DocumentStructureRecord,
) {
  const current = map.get(record.documentId);

  if (current && hasSameDocumentStructure(current, record)) {
    return;
  }

  if (current && current.updatedAt >= record.updatedAt) {
    return;
  }

  map.set(record.documentId, record);
}

/**
 * 把 EditorDocument 的正向映射写入 Y.Doc 的 block-content / document-structure Y.Map。
 * 服务端（协同服 apply 路由）与客户端（useDocumentCollaboration 初始/快照推送）共用此函数。
 *
 * 注意：客户端调用时需自行管理 isApplyingLocalRecords 守卫以抑制 echo 回调；
 * 客户端不写 XmlFragment（由 TipTap Collaboration 扩展按字符级维护），
 * 只有服务端 apply（overwriteRichText: true，如 AI 提交/版本恢复）才覆盖写 fragment，
 * 否则客户端看不到、服务端物化也读不到这些内容。
 */
export function applyDocumentToYDoc(
  ydoc: Y.Doc,
  document: EditorDocument,
  options?: { overwriteRichText?: boolean },
) {
  const blockContentMap = ydoc.getMap<BlockContentRecord>(BLOCK_CONTENT_MAP);
  const documentStructureMap = ydoc.getMap<DocumentStructureRecord>(DOCUMENT_STRUCTURE_MAP);

  writeRecordsToMap(blockContentMap, createBlockContentRecords(document));
  writeDocumentStructureToMap(documentStructureMap, createDocumentStructureRecord(document));
  if (options?.overwriteRichText) {
    writeRichTextFragments(ydoc, document);
  }
}

function normalizedBlockRichText(block: EditorDocument["blocks"][number]): RichTextDocument {
  try {
    return normalizeRichText(block.richText ?? createRichTextFromPlainText(block.content));
  } catch {
    return createRichTextFromPlainText(block.content);
  }
}

function writeRichTextFragments(ydoc: Y.Doc, document: EditorDocument) {
  for (const block of document.blocks) {
    if (!isRichTextBlockType(block.type)) {
      continue;
    }
    const fragment = ydoc.getXmlFragment(getBlockCollaborationField(block.id));
    const richText = normalizedBlockRichText(block);
    if (hasSameRichText(fragment, richText)) {
      continue;
    }
    prosemirrorJSONToYXmlFragment(richTextSchema, richText, fragment);
  }
}

function hasSameRichText(fragment: Y.XmlFragment, richText: RichTextDocument) {
  if (fragment.length === 0) {
    return false;
  }

  try {
    const current = yXmlFragmentToProseMirrorRootNode(fragment, richTextSchema).toJSON();
    return JSON.stringify(normalizeRichText(current)) === JSON.stringify(richText);
  } catch {
    return false;
  }
}
