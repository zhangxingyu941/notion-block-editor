import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { MarkdownBlockData } from "../../model/block";
import { MarkdownPreview } from "./MarkdownPreview";
import { MermaidPreview } from "./MermaidPreview";

interface MarkdownBlockEditorProps {
  content: string;
  data: MarkdownBlockData;
  isReadOnly: boolean;
  onChange: (content: string) => void;
}

export function MarkdownBlockEditor({ content, data, isReadOnly, onChange }: MarkdownBlockEditorProps) {
  return (
    <Tabs className="markdown-block-editor" defaultValue="preview">
      <TabsList aria-label="Markdown 视图" className="markdown-block-tabs" variant="line">
        <TabsTrigger value="preview">预览</TabsTrigger>
        <TabsTrigger value="source">源码</TabsTrigger>
      </TabsList>
      <TabsContent value="preview">
        {data.flavor === "mermaid" ? <MermaidPreview source={content} /> : renderPreview(content, data)}
      </TabsContent>
      <TabsContent value="source">
        <Textarea
          aria-label="Markdown 源码"
          className="markdown-source-editor"
          disabled={isReadOnly}
          onChange={(event) => onChange(event.currentTarget.value)}
          spellCheck={false}
          value={content}
          wrap="soft"
        />
      </TabsContent>
    </Tabs>
  );
}

function renderPreview(content: string, data: MarkdownBlockData) {
  if (data.flavor === "rawHtml" || data.flavor === "frontmatter" || data.flavor === "footnote") {
    return <pre className="markdown-source-preview"><code>{content}</code></pre>;
  }
  return <MarkdownPreview source={content} />;
}
