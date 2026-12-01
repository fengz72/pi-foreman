/** 主区空态：没有会话 → 按环境新建；有会话但没选中 → 列出最近的几个 */
import { PlusIcon } from "lucide-react";
import { useApp } from "@/state/app-store";
import { StatusDot } from "@/components/common/status";

export function NoConversation() {
  const { envRows, conversations, openConversation, openNewConv } = useApp();
  const recent = [...conversations].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)).slice(0, 6);
  const none = conversations.length === 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-6 px-8">
      <div className="flex flex-col items-center gap-2 text-center">
        <span className="border-line-strong bg-surface-2 flex size-11 items-center justify-center rounded-xl border">
          <PlusIcon className="size-5" />
        </span>
        <h2 className="text-foreground mt-1 text-[15px] font-semibold tracking-tight">
          {none ? "还没有会话" : "选一个会话继续"}
        </h2>
        <p className="text-muted-foreground max-w-[46ch] text-[12px] leading-relaxed">
          {none ? "选一个环境开始；会话发出第一条消息时会自动起名。" : "从左栏选，或从下面最近的会话开始。"}
        </p>
      </div>

      {!none && (
        <ul className="border-line divide-line w-full max-w-xl divide-y overflow-hidden rounded-md border">
          {recent.map((c) => (
            <li key={c.conversationId}>
              <button
                type="button"
                onClick={() => openConversation(c)}
                className="bg-surface-2/40 hover:bg-surface-2 flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors"
              >
                <span className="text-foreground/90 min-w-0 flex-1 truncate text-[11.5px]">{c.title || `会话 #${c.conversationId}`}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {envRows.length > 0 && (
        <div className="flex flex-wrap justify-center gap-1.5">
          {envRows.map((env) => {
            const offline = env.status ? !env.status.ok : false;
            return (
              <button
                key={env.name}
                type="button"
                onClick={() => openNewConv(env.name)}
                className="border-line bg-surface-2/60 hover:border-line-strong hover:bg-surface-2 flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[11.5px] transition-all duration-150"
              >
                <StatusDot tone={env.status === undefined ? "muted" : offline ? "bad" : "ok"} size="sm" />
                <span className="text-foreground/90">{env.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
