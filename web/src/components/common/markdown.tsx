/**
 * 静态 Markdown 渲染（不依赖 assistant-ui 的消息上下文）。
 *
 * 🔴 为什么不用现成的 <MarkdownText />：
 *    它内部走 MarkdownTextPrimitive → useMessagePartText()，
 *    必须挂在某个 message part 的 context 里才能取到文本。
 *    而消息流的答案、工具结果这些是【裸字符串】，没有 part context。
 *
 *    这里直接用 react-markdown —— 它已经是 @assistant-ui/react-markdown 的
 *    传递依赖（node_modules 里就有，lockfile 也锁了版本），
 *    但没有出现在 package.json 的 dependencies 里。见交付报告。
 */
import { memo, useMemo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "@/lib/utils";

export interface MarkdownProps {
  text: string;
  className?: string;
  /** 紧凑模式：缩小标题与段落间距，用于侧栏面板 */
  dense?: boolean;
}

const MarkdownImpl = ({ text, className, dense = false }: MarkdownProps) => {
  const plugins = useMemo(() => [remarkGfm], []);

  return (
    <div
      className={cn(
        "text-foreground/90 text-[12.5px] leading-relaxed",
        "[&_h1]:text-[15px] [&_h1]:font-semibold [&_h2]:text-[13.5px] [&_h2]:font-semibold [&_h3]:text-[12.5px] [&_h3]:font-semibold",
        "[&_h1]:mt-3 [&_h1]:mb-1.5 [&_h2]:mt-3 [&_h2]:mb-1.5 [&_h3]:mt-2.5 [&_h3]:mb-1",
        "[&_h1]:first:mt-0 [&_h2]:first:mt-0 [&_h3]:first:mt-0",
        "[&_p]:my-1.5 [&_p]:first:mt-0 [&_p]:last:mb-0",
        "[&_ul]:my-1.5 [&_ul]:ms-4 [&_ul]:list-disc [&_ol]:my-1.5 [&_ol]:ms-4 [&_ol]:list-decimal",
        "[&_li]:my-0.5 [&_li]:marker:text-muted-foreground",
        "[&_a]:text-brand [&_a]:underline [&_a]:underline-offset-2 [&_a]:hover:opacity-80",
        "[&_strong]:text-foreground [&_strong]:font-semibold",
        "[&_blockquote]:border-line-strong [&_blockquote]:text-muted-foreground [&_blockquote]:my-2 [&_blockquote]:border-s-2 [&_blockquote]:ps-3",
        "[&_hr]:border-line [&_hr]:my-3",
        "[&_code]:bg-surface-3 [&_code]:rounded [&_code]:px-1 [&_code]:py-px [&_code]:font-mono [&_code]:text-[0.92em]",
        "[&_pre]:bg-background/60 [&_pre]:border-line [&_pre]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:border [&_pre]:p-2.5",
        "[&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_pre_code]:text-[11.5px] [&_pre_code]:leading-relaxed",
        "[&_table]:border-line [&_table]:my-2 [&_table]:w-full [&_table]:border-collapse [&_table]:text-[11.5px]",
        "[&_th]:bg-surface-2 [&_th]:border-line [&_th]:border [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:font-semibold",
        "[&_td]:border-line [&_td]:border [&_td]:px-2 [&_td]:py-1",
        dense && "text-[12px] [&_pre_code]:text-[11px]",
        className,
      )}
    >
      <ReactMarkdown remarkPlugins={plugins}>{text}</ReactMarkdown>
    </div>
  );
};

export const Markdown = memo(MarkdownImpl);
