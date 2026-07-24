import ReactMarkdown from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { normalizeRichTextLink } from "@/shared/richText";

interface MarkdownPreviewProps {
  source: string;
}

export function MarkdownPreview({ source }: MarkdownPreviewProps) {
  return (
    <div className="markdown-preview" data-testid="markdown-preview">
      <ReactMarkdown
        rehypePlugins={[rehypeKatex]}
        remarkPlugins={[remarkGfm, remarkMath, [remarkFrontmatter, ["yaml", "toml"]]]}
        skipHtml
        components={{
          a: ({ children, href }) => {
            const safeHref = href ? normalizeRichTextLink(href) : null;
            return safeHref ? (
              <a href={safeHref} rel="noreferrer" target="_blank">{children}</a>
            ) : (
              <span>{children}</span>
            );
          },
          img: ({ alt, src }) => {
            const safeHref = src ? normalizeRichTextLink(src) : null;
            return safeHref ? (
              <a href={safeHref} rel="noreferrer" target="_blank">{alt || safeHref}</a>
            ) : (
              <span>{alt || "图片"}</span>
            );
          },
        }}
      >
        {source}
      </ReactMarkdown>
    </div>
  );
}
