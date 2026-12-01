/**
 * 表单小件。
 *
 * CLI 只生成了 button / dialog / textarea / tooltip / skeleton，
 * 但「新建会话」和「询问其他环境」两个弹窗需要 label / text input / select。
 * 这里补上，风格与既有 shadcn 件保持一致（同样走 --input / --ring 令牌）。
 *
 * select 用原生元素而不是 Base UI 的下拉：这是个密集开发者工具，
 * 原生 select 有键盘/读屏/系统级滚动的完整支持，也不额外引依赖。
 */
import * as React from "react";
import { ChevronDownIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export function FieldLabel({
  children,
  htmlFor,
  hint,
  className,
}: {
  children: React.ReactNode;
  htmlFor?: string;
  hint?: React.ReactNode;
  className?: string;
}) {
  return (
    <label
      htmlFor={htmlFor}
      className={cn(
        "text-muted-foreground mb-1 flex items-baseline gap-1.5 text-[10.5px] font-semibold tracking-[0.1em] uppercase",
        className,
      )}
    >
      {children}
      {hint && <span className="normal-case tracking-normal opacity-70">{hint}</span>}
    </label>
  );
}

const controlBase =
  "w-full rounded-md border border-input bg-transparent px-2.5 py-1.5 text-[12.5px] " +
  "text-foreground transition-colors outline-none " +
  "placeholder:text-muted-foreground/55 " +
  "focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/35 " +
  "disabled:cursor-not-allowed disabled:opacity-50 dark:bg-input/25";

export const TextInput = React.forwardRef<HTMLInputElement, React.ComponentProps<"input">>(
  function TextInput({ className, ...props }, ref) {
    return <input ref={ref} className={cn(controlBase, className)} {...props} />;
  },
);

export function Select({
  className,
  children,
  ...props
}: React.ComponentProps<"select">) {
  return (
    <div className="relative">
      <select
        className={cn(
          controlBase,
          "bg-surface-2 dark:bg-input/40 cursor-pointer appearance-none pr-7",
          className,
        )}
        {...props}
      >
        {children}
      </select>
      <ChevronDownIcon className="text-muted-foreground pointer-events-none absolute top-1/2 right-2 size-3.5 -translate-y-1/2" />
    </div>
  );
}

export function FieldHint({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <p className={cn("text-muted-foreground/75 mt-1 text-[10.5px] leading-snug", className)}>
      {children}
    </p>
  );
}
