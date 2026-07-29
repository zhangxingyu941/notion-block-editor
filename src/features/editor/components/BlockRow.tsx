import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { CSSProperties, FocusEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { searchEditorCommands } from "../commands/editorCommands";
import type { EditorCommandDefinition } from "../commands/editorCommands";
import type { CollaborationDocument } from "../collaboration/collaborationTypes";
import type { Block, BlockData, BlockStatus, BlockType, HeadingLevel, MoveDirection } from "../model/block";
import type { ChangeBlockTypeOptions } from "../model/documentBlockOperations";
import type { BlockSelectionMode } from "../model/blockSelection";
import { createRichTextFromPlainText, type RichTextUpdate } from "@/shared/richText";
import type { EditorSessionUser } from "../session/sessionTypes";
import { getCursorColor } from "../collaboration/remoteCursorColors";
import { useMentionSearchContext } from "./MentionSearchContext";
import { AttachmentBlockEditor } from "./blocks/AttachmentBlockEditor";
import { BlockActionBar } from "./blocks/BlockActionBar";
import { BlockCollabPopover } from "./blocks/BlockCollabPopover";
import { BlockCommentsPopover } from "./blocks/BlockCommentsPopover";
import { BlockControls } from "./blocks/BlockControls";
import { BlockMetaStrip } from "./blocks/BlockMetaStrip";
import { KanbanBlockEditor } from "./blocks/KanbanBlockEditor";
import { MarkdownBlockEditor } from "./blocks/MarkdownBlockEditor";
import { TableBlockEditor } from "./blocks/TableBlockEditor";
import {
  DividerEditor,
  FormulaBlockEditor,
  LinkCardBlockEditor,
  ListBlockEditor,
  ToggleBlockEditor,
} from "./blocks/ExtraBlockEditors";
import { EditorCommandPopover } from "./commands/EditorCommandPopover";
import type { EditorPopoverAnchor } from "./commands/EditorCommandPopover";
import { MentionPopover } from "./commands/MentionPopover";
import type { MentionTab } from "./commands/MentionPopover";
import type { MentionItem } from "./commands/useMentionSearch";
import { RichTextBlockEditor } from "./RichTextBlockEditor";
import { TodoBlockEditor } from "./TodoBlockEditor";
import type { AiTextEditorController, AiTextSelectionSnapshot } from "../ai/aiTextSelection";

interface BlockRowProps {
  block: Block;
  canIndent: boolean;
  canOutdent: boolean;
  collaborationDocument: CollaborationDocument | null;
  depth: number;
  documentId: string;
  focusRequest: boolean;
  isDraggable?: boolean;
  isFirst: boolean;
  isLast: boolean;
  isReadOnly: boolean;
  isSelected?: boolean;
  isSelectionActive?: boolean;
  onAddAfter: (blockId: string, type?: BlockType) => void;
  onAiEditorController?: (blockId: string, controller: AiTextEditorController | null) => void;
  onAiSelectionChange?: (selection: AiTextSelectionSnapshot | null) => void;
  onAddBlockComment: (blockId: string, body: string) => void;
  onChangeBlockAssignee: (blockId: string, assignee: string) => void;
  onChangeBlockDueDate: (blockId: string, dueDate: string) => void;
  onChangeBlockStatus: (blockId: string, status: BlockStatus) => void;
  onChangeBlockData: (blockId: string, data: BlockData | null) => void;
  onChangeContent: (blockId: string, content: string) => void;
  onChangeRichText: (blockId: string, update: RichTextUpdate) => void;
  onChangeType: (blockId: string, type: BlockType, options?: ChangeBlockTypeOptions) => void;
  onDelete: (blockId: string) => void;
  onFocused: () => void;
  onIndent: (blockId: string) => void;
  onMove: (blockId: string, direction: MoveDirection) => void;
  onOutdent: (blockId: string) => void;
  onResolveBlockComment: (blockId: string, commentId: string) => void;
  onSelectBlock?: (blockId: string, mode: BlockSelectionMode) => void;
  onToggleTodo: (blockId: string) => void;
  sessionUser: EditorSessionUser | null;
  showBlockActions: boolean;
  workspaceId: string;
}

type OpenMenu = "block" | "slash" | "collab" | "comments" | "mention" | null;

export function BlockRow({
  block,
  canIndent,
  canOutdent,
  collaborationDocument,
  depth,
  documentId,
  focusRequest,
  isDraggable = false,
  isFirst,
  isLast,
  isReadOnly,
  isSelected = false,
  isSelectionActive = false,
  onAddAfter,
  onAiEditorController,
  onAiSelectionChange,
  onAddBlockComment,
  onChangeBlockAssignee,
  onChangeBlockDueDate,
  onChangeBlockStatus,
  onChangeBlockData,
  onChangeContent,
  onChangeRichText,
  onChangeType,
  onDelete,
  onFocused,
  onIndent,
  onMove,
  onOutdent,
  onResolveBlockComment,
  onSelectBlock,
  onToggleTodo,
  sessionUser,
  showBlockActions,
  workspaceId,
}: BlockRowProps) {
  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const [activeSlashIndex, setActiveSlashIndex] = useState(0);
  const [commentDraft, setCommentDraft] = useState("");
  const [isActive, setIsActive] = useState(false);
  const [restoreEditorFocus, setRestoreEditorFocus] = useState(false);
  const [slashAnchor, setSlashAnchor] = useState<EditorPopoverAnchor | null>(null);
  const [slashQuery, setSlashQuery] = useState("");
  const [mentionAnchor, setMentionAnchor] = useState<EditorPopoverAnchor | null>(null);
  const [mentionQuery, setMentionQuery] = useState("");
  const [mentionTab, setMentionTab] = useState<MentionTab>("all");
  const [activeMentionIndex, setActiveMentionIndex] = useState(0);
  const mentionApiRef = useRef<{ insertMention: (item: MentionItem) => void } | null>(null);
  const rowRef = useRef<HTMLElement | null>(null);
  const {
    attributes: dragAttributes,
    isDragging,
    listeners: dragListeners,
    setActivatorNodeRef,
    setNodeRef,
    transform,
    transition,
  } = useSortable({ disabled: !isDraggable, id: block.id });
  const slashCommands = useMemo(() => searchEditorCommands(slashQuery), [slashQuery]);
  const searchMentionItems = useMentionSearchContext();
  const mentionItems = useMemo(() => searchMentionItems(mentionQuery), [searchMentionItems, mentionQuery]);
  const cursorUser = useMemo(
    () => sessionUser
      ? { id: sessionUser.id, name: sessionUser.displayName || sessionUser.email, color: getCursorColor(sessionUser.id) }
      : undefined,
    [sessionUser],
  );

  // 从编辑器光标前的文本解析 @query，用于驱动提及菜单显隐与过滤。
  const syncMentionFromText = (text: string, caret: number) => {
    const before = text.slice(0, caret);
    const match = /@([^\s@]*)$/.exec(before);

    if (!match) {
      if (openMenu === "mention") {
        setOpenMenu(null);
      }
      return;
    }

    setMentionQuery(match[1]);
    setActiveMentionIndex(0);
    if (openMenu !== "mention") {
      const rowBounds = rowRef.current?.getBoundingClientRect();
      setMentionAnchor({
        bottom: rowBounds?.bottom ?? 40,
        left: (rowBounds?.left ?? 0) + 38,
        top: rowBounds?.top ?? 20,
      });
      setOpenMenu("mention");
    }
  };

  useEffect(() => {
    if (openMenu !== "slash" && openMenu !== "mention") {
      return;
    }

    function handlePointerDown(event: PointerEvent) {
      if (!rowRef.current?.contains(event.target as Node)) {
        setOpenMenu(null);
      }
    }

    function handleKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") {
        setOpenMenu(null);
      }
    }

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);

    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [openMenu]);

  const handleChangeType = (type: BlockType, options: ChangeBlockTypeOptions = {}) => {
    setOpenMenu(null);
    setRestoreEditorFocus(
      type === "paragraph" || type === "heading" || type === "todo" || type === "quote" || type === "code",
    );
    onChangeType(block.id, type, options);
  };

  const openSlashMenu = (anchor?: EditorPopoverAnchor) => {
    const rowBounds = rowRef.current?.getBoundingClientRect();
    setActiveSlashIndex(0);
    setSlashQuery("");
    setSlashAnchor(anchor ?? {
      bottom: rowBounds?.bottom ?? 40,
      left: (rowBounds?.left ?? 0) + 38,
      top: rowBounds?.top ?? 20,
    });
    setOpenMenu("slash");
  };

  const handleSelectCommand = (command: EditorCommandDefinition) => {
    handleChangeType(command.type, {
      ...(command.headingLevel ? { headingLevel: command.headingLevel } : {}),
      ...(command.initialContent !== undefined ? { content: command.initialContent } : {}),
      ...(command.initialData ? { data: structuredClone(command.initialData) } : {}),
    });
  };

  const handleSlashMenuKeyDown = (event: ReactKeyboardEvent) => {
    if (openMenu !== "slash") {
      return;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      if (slashCommands.length > 0) {
        setActiveSlashIndex((current) => (current + 1) % slashCommands.length);
      }
      return;
    }

    if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      if (slashCommands.length > 0) {
        setActiveSlashIndex((current) => (current - 1 + slashCommands.length) % slashCommands.length);
      }
      return;
    }

    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      const command = slashCommands[activeSlashIndex];
      if (command) {
        handleSelectCommand(command);
      }
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpenMenu(null);
      return;
    }

    if (event.key === "Backspace") {
      event.preventDefault();
      event.stopPropagation();
      setActiveSlashIndex(0);
      setSlashQuery((current) => current.slice(0, -1));
      return;
    }

    if (event.key.length === 1 && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      event.stopPropagation();
      setActiveSlashIndex(0);
      setSlashQuery((current) => `${current}${event.key}`);
    }
  };

  const handleEditorFocused = () => {
    setRestoreEditorFocus(false);
    onFocused();
  };

  const openMentionMenu = (anchor?: EditorPopoverAnchor) => {
    const rowBounds = rowRef.current?.getBoundingClientRect();
    setActiveMentionIndex(0);
    setMentionQuery("");
    setMentionTab("all");
    setMentionAnchor(anchor ?? {
      bottom: rowBounds?.bottom ?? 40,
      left: (rowBounds?.left ?? 0) + 38,
      top: rowBounds?.top ?? 20,
    });
    setOpenMenu("mention");
  };

  const mentionItemsVisible = useMemo(
    () => mentionTab === "all" ? mentionItems : mentionItems.filter((item) => item.kind === mentionTab),
    [mentionItems, mentionTab],
  );

  const handleSelectMention = (item: MentionItem) => {
    setOpenMenu(null);
    mentionApiRef.current?.insertMention(item);
  };

  const handleMentionMenuKeyDown = (event: ReactKeyboardEvent) => {
    if (openMenu !== "mention") {
      return;
    }

    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      if (mentionItemsVisible.length > 0) {
        setActiveMentionIndex((current) => (current + 1) % mentionItemsVisible.length);
      }
      return;
    }

    if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      if (mentionItemsVisible.length > 0) {
        setActiveMentionIndex((current) => (current - 1 + mentionItemsVisible.length) % mentionItemsVisible.length);
      }
      return;
    }

    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      const item = mentionItemsVisible[activeMentionIndex];
      if (item) {
        handleSelectMention(item);
      }
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpenMenu(null);
      return;
    }
  };

  const handleBlur = (event: FocusEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setIsActive(false);
    }
  };

  const handleMove = (direction: MoveDirection) => {
    setOpenMenu(null);
    onMove(block.id, direction);
  };

  const handleDelete = () => {
    setOpenMenu(null);
    onDelete(block.id);
  };

  const handleSubmitComment = () => {
    const body = commentDraft.trim();

    if (!body) {
      return;
    }

    onAddBlockComment(block.id, body);
    setCommentDraft("");
  };

  return (
    <article
      className={`block-row block-row-${block.type}${openMenu ? " block-row-menu-open" : ""}${isDragging ? " block-row-dragging" : ""}`}
      data-active={isActive || openMenu !== null}
      data-block-depth={depth}
      data-draggable={isDraggable ? "true" : "false"}
      data-dragging={isDragging ? "true" : "false"}
      data-heading-level={block.headingLevel}
      data-selected={isSelected ? "true" : "false"}
      data-testid={`block-row-${block.id}`}
      aria-selected={isSelected}
      onBlurCapture={handleBlur}
      onFocusCapture={(event) => {
        setIsActive(true);
        const target = event.target as HTMLElement;
        if (target.isContentEditable || target.matches("input, textarea, [contenteditable='true']")) {
          onFocused();
        }
      }}
      onKeyDownCapture={(event) => {
        handleSlashMenuKeyDown(event);
        handleMentionMenuKeyDown(event);
      }}
      ref={(element) => {
        rowRef.current = element;
        setNodeRef(element);
      }}
      style={{
        "--block-depth": Math.min(depth, 6),
        transform: CSS.Transform.toString(transform),
        transition,
      } as CSSProperties}
    >
      <BlockControls
        blockId={block.id}
        canIndent={canIndent}
        canOutdent={canOutdent}
        dragHandleAttributes={isDraggable ? dragAttributes : undefined}
        dragHandleListeners={isDraggable ? dragListeners : undefined}
        dragHandleRef={isDraggable ? setActivatorNodeRef : undefined}
        isFirst={isFirst}
        isLast={isLast}
        isMenuOpen={openMenu === "block"}
        isReadOnly={isReadOnly}
        isSelected={isSelected}
        isSelectionActive={isSelectionActive}
        onAddAfter={onAddAfter}
        onChangeType={handleChangeType}
        onDelete={handleDelete}
        onIndent={() => onIndent(block.id)}
        onMenuOpenChange={(open) => setOpenMenu(open ? "block" : null)}
        onMove={handleMove}
        onOutdent={() => onOutdent(block.id)}
        onSelect={(mode) => onSelectBlock?.(block.id, mode)}
      />

      <div className="block-editor-shell">
        {showBlockActions ? (
          <BlockActionBar
            block={block}
            collabContent={(
              <BlockCollabPopover
                block={block}
                onChangeAssignee={onChangeBlockAssignee}
                onChangeDueDate={onChangeBlockDueDate}
                onChangeStatus={onChangeBlockStatus}
              />
            )}
            commentsContent={(
              <BlockCommentsPopover
                block={block}
                commentDraft={commentDraft}
                isReadOnly={isReadOnly}
                onChangeCommentDraft={setCommentDraft}
                onResolveComment={onResolveBlockComment}
                onSubmitComment={handleSubmitComment}
              />
            )}
            isReadOnly={isReadOnly}
            isCollabOpen={openMenu === "collab"}
            isCommentsOpen={openMenu === "comments"}
            onCollabOpenChange={(open) => setOpenMenu(open ? "collab" : null)}
            onCommentsOpenChange={(open) => setOpenMenu(open ? "comments" : null)}
          />
        ) : null}

        <div className="block-editor-content">
          {block.type === "markdown" && block.data?.kind === "markdown" ? (
            <MarkdownBlockEditor
              content={block.content}
              data={block.data}
              isReadOnly={isReadOnly}
              onChange={(content) => onChangeContent(block.id, content)}
            />
          ) : block.type === "image" || block.type === "file" ? (
            <AttachmentBlockEditor
              content={block.content}
              data={block.data?.kind === block.type ? block.data : null}
              documentId={documentId}
              isReadOnly={isReadOnly}
              kind={block.type}
              onChangeContent={(content) => onChangeContent(block.id, content)}
              onChangeData={(data) => onChangeBlockData(block.id, data)}
              workspaceId={workspaceId}
            />
          ) : block.type === "table" ? (
            block.data?.kind === "table" ? (
              <TableBlockEditor
                data={block.data}
                isReadOnly={isReadOnly}
                onChange={(data) => onChangeBlockData(block.id, data)}
              />
            ) : null
          ) : block.type === "kanban" ? (
            block.data?.kind === "kanban" ? (
              <KanbanBlockEditor
                data={block.data}
                isReadOnly={isReadOnly}
                onChange={(data) => onChangeBlockData(block.id, data)}
              />
            ) : null
          ) : block.type === "divider" ? (
            <DividerEditor isReadOnly={isReadOnly} />
          ) : block.type === "bulletedList" || block.type === "numberedList" ? (
            <ListBlockEditor
              content={block.content}
              isReadOnly={isReadOnly}
              onChange={(content) => onChangeContent(block.id, content)}
              onEnter={(type) => onAddAfter(block.id, type)}
              type={block.type}
            />
          ) : block.type === "toggle" ? (
            <ToggleBlockEditor
              content={block.content}
              data={block.data}
              isReadOnly={isReadOnly}
              onChange={(content) => onChangeContent(block.id, content)}
              onChangeData={(data) => onChangeBlockData(block.id, data)}
            />
          ) : block.type === "formula" ? (
            <FormulaBlockEditor
              content={block.content}
              isReadOnly={isReadOnly}
              onChange={(content) => onChangeContent(block.id, content)}
            />
          ) : block.type === "linkCard" ? (
            <LinkCardBlockEditor
              content={block.content}
              data={block.data}
              isReadOnly={isReadOnly}
              onChange={(content) => onChangeContent(block.id, content)}
              onChangeData={(data) => onChangeBlockData(block.id, data)}
            />
          ) : block.type === "todo" ? (
            <TodoBlockEditor
              blockId={block.id}
              checked={block.checked}
              collaborationDocument={collaborationDocument}
              content={block.content}
              focusRequest={focusRequest || restoreEditorFocus}
              isReadOnly={isReadOnly}
              onChange={(update) => {
                syncMentionFromText(update.content, update.content.length);
                onChangeRichText(block.id, update);
              }}
              onEnter={() => onAddAfter(block.id)}
              onFocused={handleEditorFocused}
              onMarkdownShortcut={(type, headingLevel) => handleChangeType(type, headingLevel ? { headingLevel } : {})}
              onOpenCommandMenu={openSlashMenu}
              onOpenMentionMenu={openMentionMenu}
              onMentionApiReady={(api) => { mentionApiRef.current = api; }}
              onAiEditorController={(controller) => onAiEditorController?.(block.id, controller)}
              onAiSelectionChange={onAiSelectionChange}
              onToggle={() => onToggleTodo(block.id)}
              richText={block.richText ?? createRichTextFromPlainText(block.content)}
              sessionUser={cursorUser}
            />
          ) : block.type === "code" ? (
            <RichTextBlockEditor
              blockId={block.id}
              collaborationDocument={collaborationDocument}
              content={block.content}
              focusRequest={focusRequest || restoreEditorFocus}
              isReadOnly={isReadOnly}
              onChange={(content) => onChangeContent(block.id, content)}
              onEnter={() => onAddAfter(block.id)}
              onFocused={handleEditorFocused}
              onMarkdownShortcut={(type, headingLevel) => handleChangeType(type, headingLevel ? { headingLevel } : {})}
              onOpenCommandMenu={openSlashMenu}
              onComment={(selectedText) => {
                if (!selectedText) {
                  return;
                }
                setCommentDraft(selectedText);
                setOpenMenu("comments");
              }}
              richText={null}
              sessionUser={cursorUser}
              variant="code"
            />
          ) : block.type === "paragraph" || block.type === "heading" || block.type === "quote" ? (
            <RichTextBlockEditor
              blockId={block.id}
              collaborationDocument={collaborationDocument}
              content={block.content}
              focusRequest={focusRequest || restoreEditorFocus}
              isReadOnly={isReadOnly}
              onChange={(update) => {
                syncMentionFromText(update.content, update.content.length);
                onChangeRichText(block.id, update);
              }}
              onEnter={() => onAddAfter(block.id)}
              onFocused={handleEditorFocused}
              onMarkdownShortcut={(type, headingLevel) => handleChangeType(type, headingLevel ? { headingLevel } : {})}
              onOpenCommandMenu={openSlashMenu}
              onOpenMentionMenu={openMentionMenu}
              onMentionApiReady={(api) => { mentionApiRef.current = api; }}
              onAiEditorController={(controller) => onAiEditorController?.(block.id, controller)}
              onAiSelectionChange={onAiSelectionChange}
              onComment={(selectedText) => {
                if (!selectedText) {
                  return;
                }
                setCommentDraft(selectedText);
                setOpenMenu("comments");
              }}
              richText={block.richText ?? createRichTextFromPlainText(block.content)}
              sessionUser={cursorUser}
              variant={block.type}
            />
          ) : null}

          {block.type === "code" ? <span className="code-block-label">代码片段</span> : null}

          <BlockMetaStrip block={block} />
        </div>

        {openMenu === "slash" && slashAnchor ? (
          <EditorCommandPopover
            activeIndex={activeSlashIndex}
            anchor={slashAnchor}
            commands={slashCommands}
            onSelect={handleSelectCommand}
            query={slashQuery}
          />
        ) : null}

        {openMenu === "mention" && mentionAnchor ? (
          <MentionPopover
            activeIndex={activeMentionIndex}
            activeTab={mentionTab}
            anchor={mentionAnchor}
            items={mentionItems}
            onSelect={handleSelectMention}
            onTabChange={(tab) => {
              setMentionTab(tab);
              setActiveMentionIndex(0);
            }}
            query={mentionQuery}
          />
        ) : null}
      </div>
    </article>
  );
}
