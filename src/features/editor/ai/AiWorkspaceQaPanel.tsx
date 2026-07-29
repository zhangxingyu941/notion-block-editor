import { ExternalLink, RotateCcw, Send, Square } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  createAiWorkspaceQaClient,
  type AiWorkspaceQaSource,
} from "./aiWorkspaceQaClient";

interface AiWorkspaceQaPanelProps {
  isAvailable: boolean;
  onOpenSource: (source: Pick<AiWorkspaceQaSource, "blockId" | "documentId">) => void;
  workspaceId: string;
}

type PanelStatus = "idle" | "asking" | "answer" | "indexing" | "no_grounding" | "error";

export function AiWorkspaceQaPanel({ isAvailable, onOpenSource, workspaceId }: AiWorkspaceQaPanelProps) {
  const client = useMemo(() => createAiWorkspaceQaClient(), []);
  const controllerRef = useRef<AbortController | null>(null);
  const runIdRef = useRef<string | null>(null);
  const [answer, setAnswer] = useState("");
  const [error, setError] = useState("");
  const [lastQuestion, setLastQuestion] = useState("");
  const [question, setQuestion] = useState("");
  const [sources, setSources] = useState<AiWorkspaceQaSource[]>([]);
  const [status, setStatus] = useState<PanelStatus>("idle");

  useEffect(() => () => {
    controllerRef.current?.abort();
    const runId = runIdRef.current;
    if (runId) void client.cancel(runId).catch(() => undefined);
  }, [client]);

  const ask = async (requestedQuestion = question) => {
    const normalizedQuestion = requestedQuestion.trim();
    if (!isAvailable || !normalizedQuestion || status === "asking") return;

    const controller = new AbortController();
    controllerRef.current = controller;
    runIdRef.current = null;
    setAnswer("");
    setError("");
    setLastQuestion(normalizedQuestion);
    setSources([]);
    setStatus("asking");

    try {
      for await (const event of client.ask({ question: normalizedQuestion, workspaceId }, controller.signal)) {
        if (controller.signal.aborted || controllerRef.current !== controller) return;
        if (event.type === "run") {
          runIdRef.current = event.runId;
        } else if (event.type === "sources") {
          setSources(event.sources);
        } else if (event.type === "delta") {
          setAnswer((current) => current + event.text);
        } else if (event.type === "disposition") {
          setStatus(event.disposition);
          return;
        } else if (event.type === "error") {
          setError(event.code);
          setStatus("error");
          return;
        } else if (event.type === "done") {
          setStatus("answer");
        }
      }
    } catch (requestError) {
      if (!controller.signal.aborted && controllerRef.current === controller) {
        setError(requestError instanceof Error ? requestError.message : "provider_unavailable");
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
    const controller = controllerRef.current;
    const runId = runIdRef.current;
    controller?.abort();
    if (runId) void client.cancel(runId).catch(() => undefined);
    controllerRef.current = null;
    runIdRef.current = null;
    setStatus("idle");
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void ask();
  };

  const canAsk = isAvailable && question.trim().length > 0 && status !== "asking";

  return (
    <section aria-label="工作区问答" className="ai-workspace-qa">
      <form className="ai-workspace-qa-form" onSubmit={submit}>
        <textarea
          aria-label="问题"
          disabled={!isAvailable || status === "asking"}
          onChange={(event) => setQuestion(event.target.value)}
          placeholder="输入问题"
          rows={3}
          value={question}
        />
        <Button disabled={!canAsk} type="submit">
          <Send aria-hidden="true" className="size-4" />
          提问
        </Button>
      </form>

      {status === "asking" ? (
        <Button className="w-full" onClick={stop} type="button" variant="secondary">
          <Square aria-hidden="true" className="size-4" />
          停止
        </Button>
      ) : null}

      {status === "indexing" ? <p className="ai-workspace-qa-status" role="status">正在建立文档索引，请稍后重试。</p> : null}
      {status === "no_grounding" ? <p className="ai-workspace-qa-status" role="status">未在可访问文档中找到可用于回答的问题依据。</p> : null}

      {answer ? <article aria-live="polite" className="ai-workspace-qa-answer">{answer}</article> : null}

      {sources.length > 0 ? (
        <section aria-label="来源" className="ai-workspace-qa-sources">
          {sources.map((source) => (
            <article className="ai-workspace-qa-source" key={source.id}>
              <Button
                aria-label={`打开来源 ${source.documentTitle}`}
                onClick={() => onOpenSource({ blockId: source.blockId, documentId: source.documentId })}
                size="sm"
                type="button"
                variant="ghost"
              >
                <ExternalLink aria-hidden="true" className="size-4" />
                {source.documentTitle}
              </Button>
              <p>{source.summary}</p>
            </article>
          ))}
        </section>
      ) : null}

      {status === "error" ? (
        <div className="ai-text-tools-error" role="alert">
          <p>{error}</p>
          {lastQuestion ? (
            <Button onClick={() => void ask(lastQuestion)} type="button" variant="ghost">
              <RotateCcw aria-hidden="true" className="size-4" />
              重试
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
