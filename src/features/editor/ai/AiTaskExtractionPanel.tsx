import { CheckSquare, RotateCcw, Square, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { EditorDocument } from "../model/block";
import { ApiRequestError } from "../persistence/apiClient";
import type { DocumentSnapshot } from "../persistence/documentRepository";
import type { DatabaseWorkspaceMember } from "../session/sessionTypes";
import { hashAiText, type AiGenerationBaseline, type AiTextSelectionSnapshot } from "./aiTextSelection";
import {
  createAiTaskExtractionClient,
  taskDocumentHashInput,
  type AiTaskCandidate,
  type AiTaskSource,
} from "./aiTaskExtractionClient";

interface AiTaskExtractionPanelProps {
  document: EditorDocument;
  isAvailable: boolean;
  isReadOnly: boolean;
  onPrepareGeneration?: () => Promise<AiGenerationBaseline | null>;
  onTaskCommitted: (snapshot: DocumentSnapshot) => void;
  selection: AiTextSelectionSnapshot | null;
  workspaceId: string;
  workspaceMembers: DatabaseWorkspaceMember[];
}

type TaskScope = "selection" | "document";
type PanelStatus = "idle" | "extracting" | "result" | "committing" | "committed" | "conflict" | "error";

interface EditableCandidate extends AiTaskCandidate {
  id: string;
  selected: boolean;
}

interface ExtractionSnapshot {
  baseline: AiGenerationBaseline;
  source: AiTaskSource;
}

export function AiTaskExtractionPanel({
  document,
  isAvailable,
  isReadOnly,
  onPrepareGeneration,
  onTaskCommitted,
  selection,
  workspaceId,
  workspaceMembers,
}: AiTaskExtractionPanelProps) {
  const client = useMemo(() => createAiTaskExtractionClient(), []);
  const controllerRef = useRef<AbortController | null>(null);
  const runIdRef = useRef<string | null>(null);
  const [scope, setScope] = useState<TaskScope>(selection ? "selection" : "document");
  const [status, setStatus] = useState<PanelStatus>("idle");
  const [candidates, setCandidates] = useState<EditableCandidate[]>([]);
  const [error, setError] = useState("");
  const [extraction, setExtraction] = useState<ExtractionSnapshot | null>(null);

  const canExtract = isAvailable && !isReadOnly && Boolean(onPrepareGeneration)
    && status !== "extracting" && status !== "committing"
    && (scope === "document" || Boolean(selection));
  const selectedCount = candidates.filter((candidate) => candidate.selected).length;

  useEffect(() => () => {
    controllerRef.current?.abort();
    const runId = runIdRef.current;
    if (runId) void client.cancel(runId).catch(() => undefined);
    controllerRef.current = null;
    runIdRef.current = null;
  }, [client]);

  const start = async () => {
    if (!canExtract || !onPrepareGeneration) return;
    const capturedSelection = selection;
    const capturedDocument = document;
    if (scope === "selection" && !capturedSelection) return;

    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    runIdRef.current = null;
    setCandidates([]);
    setError("");
    setExtraction(null);
    setStatus("extracting");
    try {
      const baseline = await onPrepareGeneration();
      if (controller.signal.aborted) return;
      if (!baseline) {
        setError("source_changed");
        setStatus("error");
        return;
      }
      const source: AiTaskSource = scope === "selection"
        ? {
          blockId: capturedSelection!.blockId,
          endCodePoint: capturedSelection!.endCodePoint,
          kind: "selection",
          startCodePoint: capturedSelection!.startCodePoint,
          textHash: await hashAiText(capturedSelection!.text),
        }
        : {
          documentHash: await hashAiText(taskDocumentHashInput(capturedDocument)),
          kind: "document",
        };
      if (controller.signal.aborted) return;
      const nextExtraction = { baseline, source };
      setExtraction(nextExtraction);
      let receivedResult = false;
      for await (const event of client.extract({
        documentId: capturedDocument.id,
        documentRevision: baseline.documentRevision,
        source,
        workspaceId,
      }, controller.signal)) {
        if (controllerRef.current !== controller) return;
        if (event.type === "run") {
          runIdRef.current = event.runId;
        } else if (event.type === "task_result") {
          receivedResult = true;
          setCandidates(event.tasks.map((candidate, index) => ({
            ...candidate,
            id: `${Date.now()}-${index}`,
            selected: true,
          })));
        } else if (event.type === "error") {
          setError(event.code);
          setStatus("error");
          return;
        } else if (event.type === "done") {
          if (!receivedResult) {
            setError("invalid_model_output");
            setStatus("error");
          } else {
            setStatus("result");
          }
        }
      }
    } catch (generationError) {
      if (!controller.signal.aborted && controllerRef.current === controller) {
        setError(generationError instanceof Error ? generationError.message : "provider_unavailable");
        setStatus("error");
      }
    } finally {
      if (controllerRef.current === controller) {
        controllerRef.current = null;
        runIdRef.current = null;
      }
    }
  };

  const stop = () => {
    controllerRef.current?.abort();
    const runId = runIdRef.current;
    if (runId) void client.cancel(runId).catch(() => undefined);
    controllerRef.current = null;
    runIdRef.current = null;
    setStatus("idle");
  };

  const changeScope = (nextScope: TaskScope) => {
    if (nextScope === scope || status === "extracting" || status === "committing") return;
    setScope(nextScope);
    setCandidates([]);
    setError("");
    setExtraction(null);
    setStatus("idle");
  };

  const commit = async () => {
    if (!extraction || selectedCount === 0 || !onPrepareGeneration || status === "committing") {
      return;
    }
    setError("");
    setStatus("committing");
    try {
      const latest = await onPrepareGeneration();
      if (!latest || latest.documentRevision !== extraction.baseline.documentRevision) {
        setError("source_changed");
        setStatus("conflict");
        return;
      }
      const snapshot = await client.commit({
        documentId: document.id,
        documentRevision: extraction.baseline.documentRevision,
        source: extraction.source,
        tasks: candidates.filter((candidate) => candidate.selected).map(toTaskCandidate),
        workspaceId,
      });
      onTaskCommitted(snapshot);
      setStatus("committed");
    } catch (commitError) {
      const code = commitError instanceof ApiRequestError
        ? commitError.code
        : commitError instanceof Error
          ? commitError.message
          : "provider_unavailable";
      setError(code);
      setStatus(code === "source_changed" ? "conflict" : "result");
    }
  };

  const updateCandidate = (id: string, update: Partial<EditableCandidate>) => {
    setCandidates((current) => current.map((candidate) => candidate.id === id
      ? { ...candidate, ...update }
      : candidate));
  };

  return (
    <section aria-label="AI task extraction" className="ai-task-extraction">
      <div aria-label="提取范围" className="ai-task-scope" role="tablist">
        <Button
          aria-selected={scope === "selection"}
          disabled={!selection || status === "extracting" || status === "committing"}
          onClick={() => changeScope("selection")}
          role="tab"
          size="sm"
          type="button"
          variant={scope === "selection" ? "secondary" : "ghost"}
        >
          选区
        </Button>
        <Button
          aria-selected={scope === "document"}
          disabled={status === "extracting" || status === "committing"}
          onClick={() => changeScope("document")}
          role="tab"
          size="sm"
          type="button"
          variant={scope === "document" ? "secondary" : "ghost"}
        >
          整篇文档
        </Button>
      </div>

      <Button className="w-full" disabled={!canExtract} onClick={() => void start()} type="button">
        <CheckSquare aria-hidden="true" className="size-4" />
        提取任务
      </Button>

      {status === "extracting" ? (
        <Button className="w-full" onClick={stop} type="button" variant="secondary">
          <Square aria-hidden="true" className="size-4" />
          停止
        </Button>
      ) : null}

      {status === "result" || status === "committing" || status === "conflict" ? (
        <>
          <div className="ai-task-result-toolbar">
            <Button
              disabled={status === "committing" || candidates.length === 0}
              onClick={() => setCandidates((current) => current.map((candidate) => ({ ...candidate, selected: true })))}
              size="sm"
              type="button"
              variant="ghost"
            >
              全选
            </Button>
            <Button
              disabled={status === "committing" || candidates.length === 0}
              onClick={() => setCandidates((current) => current.map((candidate) => ({ ...candidate, selected: false })))}
              size="sm"
              type="button"
              variant="ghost"
            >
              清空
            </Button>
          </div>
          <div aria-label="任务候选" className="ai-task-candidate-list">
            {candidates.length === 0 ? <p className="ai-task-empty">没有可写入的候选任务</p> : null}
            {candidates.map((candidate) => (
              <div className="ai-task-candidate" key={candidate.id}>
                <input
                  aria-label={`写入任务 ${candidate.title}`}
                  checked={candidate.selected}
                  disabled={status === "committing"}
                  onChange={(event) => updateCandidate(candidate.id, { selected: event.target.checked })}
                  type="checkbox"
                />
                <textarea
                  aria-label="任务标题"
                  disabled={status === "committing"}
                  onChange={(event) => updateCandidate(candidate.id, { title: event.target.value })}
                  rows={2}
                  value={candidate.title}
                />
                <div className="ai-task-candidate-fields">
                  <input
                    aria-label="截止日期"
                    disabled={status === "committing"}
                    onChange={(event) => updateCandidate(candidate.id, { dueDate: event.target.value || null })}
                    type="date"
                    value={candidate.dueDate ?? ""}
                  />
                  <select
                    aria-label="负责人"
                    disabled={status === "committing"}
                    onChange={(event) => updateCandidate(candidate.id, { assigneeId: event.target.value || null })}
                    value={candidate.assigneeId ?? ""}
                  >
                    <option value="">未分配</option>
                    {workspaceMembers.map((member) => (
                      <option key={member.id} value={member.id}>{member.displayName || member.email}</option>
                    ))}
                  </select>
                  <Button
                    aria-label={`删除任务 ${candidate.title}`}
                    disabled={status === "committing"}
                    onClick={() => setCandidates((current) => current.filter((item) => item.id !== candidate.id))}
                    size="icon"
                    type="button"
                    variant="ghost"
                  >
                    <Trash2 aria-hidden="true" className="size-4" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
          {error ? <p className="ai-task-error" role="alert">{error}</p> : null}
          <Button
            className="w-full"
            disabled={status === "committing" || selectedCount === 0}
            onClick={() => void commit()}
            type="button"
          >
            {status === "committing" ? "写入中" : `写入 ${selectedCount} 项`}
          </Button>
        </>
      ) : null}

      {status === "committed" ? <p className="ai-task-success">已写入任务</p> : null}

      {status === "error" ? (
        <div className="ai-text-tools-error" role="alert">
          <p>{error}</p>
          <Button onClick={() => void start()} type="button" variant="ghost">
            <RotateCcw aria-hidden="true" className="size-4" />
            重试
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function toTaskCandidate(candidate: EditableCandidate): AiTaskCandidate {
  return {
    assigneeId: candidate.assigneeId,
    dueDate: candidate.dueDate,
    title: candidate.title,
  };
}
