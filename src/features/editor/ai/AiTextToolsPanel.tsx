import { Copy, RotateCcw, Sparkles, Square, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  createAiTextTransformClient,
  type AiTextTransformOperation,
} from "./aiTextTransformClient";
import {
  hashAiText,
  type AiGenerationBaseline,
  type AiTextSelectionSnapshot,
} from "./aiTextSelection";
export type { AiGenerationBaseline } from "./aiTextSelection";

interface AiTextToolsPanelProps {
  documentId: string;
  isOpen: boolean;
  onApplyResult: (
    selection: AiTextSelectionSnapshot,
    result: string,
    baseline: AiGenerationBaseline,
  ) => boolean;
  onClose: () => void;
  onPrepareGeneration?: () => Promise<AiGenerationBaseline | null>;
  onReplaceCurrentSelection: (result: string) => boolean;
  selection: AiTextSelectionSnapshot | null;
  workspaceId: string;
}

type PanelStatus = "idle" | "streaming" | "result" | "conflict" | "error" | "applied";

const OPERATIONS: Array<{ label: string; operation: AiTextTransformOperation }> = [
  { label: "Rewrite", operation: "rewrite" },
  { label: "Shorten", operation: "shorten" },
  { label: "Expand", operation: "expand" },
  { label: "Summarize", operation: "summarize" },
  { label: "Translate", operation: "translate" },
];

const LANGUAGES = [
  ["en", "English"],
  ["zh-Hans", "Simplified Chinese"],
  ["ja", "Japanese"],
  ["ko", "Korean"],
  ["fr", "French"],
  ["de", "German"],
  ["es", "Spanish"],
] as const;

export function AiTextToolsPanel({
  documentId,
  isOpen,
  onApplyResult,
  onClose,
  onPrepareGeneration,
  onReplaceCurrentSelection,
  selection,
  workspaceId,
}: AiTextToolsPanelProps) {
  const client = useMemo(() => createAiTextTransformClient(), []);
  const controllerRef = useRef<AbortController | null>(null);
  const runIdRef = useRef<string | null>(null);
  const resultRef = useRef("");
  const stoppedRef = useRef(false);
  const [status, setStatus] = useState<PanelStatus>("idle");
  const [preview, setPreview] = useState("");
  const [result, setResult] = useState("");
  const [error, setError] = useState("");
  const [lastOperation, setLastOperation] = useState<AiTextTransformOperation | null>(null);
  const [targetLanguage, setTargetLanguage] = useState<"" | (typeof LANGUAGES)[number][0]>("");
  const [isTranslationOpen, setIsTranslationOpen] = useState(false);
  const [isAvailable, setIsAvailable] = useState<boolean | null>(null);

  useEffect(() => {
    if (!isOpen || !onPrepareGeneration) {
      setIsAvailable(false);
      return;
    }
    let current = true;
    setIsAvailable(null);
    void client.capabilities().then(
      (capabilities) => {
        if (current) setIsAvailable(capabilities.enabled);
      },
      () => {
        if (current) setIsAvailable(false);
      },
    );
    return () => {
      current = false;
    };
  }, [client, isOpen, onPrepareGeneration]);

  useEffect(() => () => controllerRef.current?.abort(), []);

  const start = async (operation: AiTextTransformOperation) => {
    if (!selection || !onPrepareGeneration || status === "streaming"
      || (operation === "translate" && !targetLanguage)) {
      return;
    }
    stoppedRef.current = false;
    setError("");
    setPreview("");
    setResult("");
    resultRef.current = "";
    setLastOperation(operation);
    setStatus("streaming");

    try {
      const baseline = await onPrepareGeneration();
      if (!baseline) {
        setStatus("error");
        setError("Source changed");
        return;
      }
      const capturedSelection = selection;
      const controller = new AbortController();
      controllerRef.current = controller;
      for await (const event of client.transform({
        blockId: capturedSelection.blockId,
        documentId,
        documentRevision: baseline.documentRevision,
        operation,
        selection: {
          endCodePoint: capturedSelection.endCodePoint,
          startCodePoint: capturedSelection.startCodePoint,
          textHash: await hashAiText(capturedSelection.text),
        },
        ...(operation === "translate" ? { targetLanguage: targetLanguage as Exclude<typeof targetLanguage, ""> } : {}),
        workspaceId,
      }, controller.signal)) {
        if (event.type === "run") {
          runIdRef.current = event.runId;
        } else if (event.type === "delta") {
          setPreview((current) => current + event.text);
        } else if (event.type === "result") {
          resultRef.current = event.text;
          setResult(event.text);
        } else if (event.type === "error") {
          setStatus("error");
          setError(event.code);
          return;
        } else if (event.type === "done") {
          const nextResult = resultRef.current;
          if (!nextResult) {
            setStatus("error");
            setError("invalid_model_output");
          } else if (onApplyResult(capturedSelection, nextResult, baseline)) {
            setStatus("applied");
          } else {
            setStatus("conflict");
          }
        }
      }
    } catch (generationError) {
      if (!stoppedRef.current) {
        setStatus("error");
        setError(generationError instanceof Error ? generationError.message : "provider_unavailable");
      }
    } finally {
      controllerRef.current = null;
      runIdRef.current = null;
    }
  };

  const stop = () => {
    stoppedRef.current = true;
    controllerRef.current?.abort();
    const runId = runIdRef.current;
    if (runId) void client.cancel(runId).catch(() => undefined);
    setStatus("idle");
  };

  const copyResult = () => {
    if (result) void navigator.clipboard?.writeText(result).catch(() => undefined);
  };

  if (!isOpen) return null;

  const disabled = !selection || !onPrepareGeneration || isAvailable !== true || status === "streaming";
  const canReplaceCurrent = Boolean(result && selection && status === "conflict");

  return (
    <aside aria-label="AI tools" className="ai-text-tools-panel">
      <header className="ai-text-tools-header">
        <div className="flex items-center gap-2">
          <Sparkles aria-hidden="true" className="size-4" />
          <h2>AI Edit</h2>
        </div>
        <Button aria-label="Close AI tools" onClick={onClose} size="icon" type="button" variant="ghost">
          <X aria-hidden="true" className="size-4" />
        </Button>
      </header>

      <section className="ai-text-tools-actions" aria-label="AI text actions">
        {OPERATIONS.map(({ label, operation }) => (
          <Button
            disabled={disabled}
            key={operation}
            onClick={() => {
              if (operation === "translate") {
                setIsTranslationOpen(true);
                return;
              }
              void start(operation);
            }}
            type="button"
            variant={operation === "rewrite" ? "secondary" : "ghost"}
          >
            {label}
          </Button>
        ))}
      </section>

      <label className="ai-text-tools-language" hidden={!isTranslationOpen}>
        <span>Target language</span>
        <select
          disabled={status === "streaming"}
          onChange={(event) => setTargetLanguage(event.target.value as (typeof LANGUAGES)[number][0])}
          value={targetLanguage}
        >
          <option disabled value="">Choose language</option>
          {LANGUAGES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <Button
          disabled={disabled || !targetLanguage}
          onClick={() => void start("translate")}
          type="button"
          variant="secondary"
        >
          Translate
        </Button>
      </label>

      <section aria-label="AI preview" className="ai-text-tools-preview">
        {preview || result || ""}
      </section>

      {status === "streaming" ? (
        <Button className="w-full" onClick={stop} type="button" variant="secondary">
          <Square aria-hidden="true" className="size-4" />
          Stop
        </Button>
      ) : null}

      {status === "error" ? (
        <div className="ai-text-tools-error" role="alert">
          <p>{error}</p>
          {lastOperation ? (
            <Button onClick={() => void start(lastOperation)} type="button" variant="ghost">
              <RotateCcw aria-hidden="true" className="size-4" />
              Retry
            </Button>
          ) : null}
        </div>
      ) : null}

      {status === "conflict" ? (
        <div className="ai-text-tools-result-actions">
          <Button onClick={copyResult} type="button" variant="secondary">
            <Copy aria-hidden="true" className="size-4" />
            Copy result
          </Button>
          <Button
            disabled={!canReplaceCurrent}
            onClick={() => {
              if (onReplaceCurrentSelection(result)) setStatus("applied");
            }}
            type="button"
          >
            Replace current selection
          </Button>
        </div>
      ) : null}
    </aside>
  );
}
