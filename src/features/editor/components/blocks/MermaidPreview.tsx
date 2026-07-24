import { useEffect, useState } from "react";

interface MermaidPreviewProps {
  source: string;
}

type MermaidState =
  | { status: "loading" }
  | { status: "ready"; svg: string }
  | { status: "error" };

export function MermaidPreview({ source }: MermaidPreviewProps) {
  const [state, setState] = useState<MermaidState>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    const renderId = `nexus-mermaid-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const diagramSource = extractMermaidSource(source);

    setState({ status: "loading" });
    void (async () => {
      try {
        const mermaid = (await import("mermaid")).default;
        mermaid.initialize({ securityLevel: "strict", startOnLoad: false, theme: "neutral" });
        const { svg } = await mermaid.render(renderId, diagramSource);
        if (!cancelled) setState({ status: "ready", svg });
      } catch {
        if (!cancelled) setState({ status: "error" });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [source]);

  return (
    <div aria-live="polite" className="mermaid-preview" data-testid="mermaid-preview">
      {state.status === "loading" ? <span>正在生成图表…</span> : null}
      {state.status === "error" ? <span role="alert">图表语法错误</span> : null}
      {state.status === "ready" ? <div dangerouslySetInnerHTML={{ __html: state.svg }} /> : null}
    </div>
  );
}

function extractMermaidSource(source: string) {
  const match = source.match(/^```(?:mermaid)?\s*\n([\s\S]*?)\n```\s*$/i);
  return match?.[1] ?? source;
}
