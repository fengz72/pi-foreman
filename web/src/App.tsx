/**
 * 应用外壳：左栏（导航）+ 主区（当前会话，可选右侧分屏）+ 右侧 Dock（文件）。
 *
 * 没有顶栏、没有标签行：左栏就是导航，模型 / 连接状态 / 主题在左栏底部。
 * 🔴 <ConversationStreams> 给当前 + 分屏 + 切走后仍在运行的会话保持流，
 *    而 <ConversationPane> 只渲染正在显示的那一两个。
 */
import { useEffect, useRef } from "react";
import { PanelLeftOpenIcon } from "lucide-react";
import { NowProvider } from "@/state/now";
import { AppStoreProvider, useApp } from "@/state/app-store";
import { cn } from "@/lib/utils";
import { NewConversationDialog } from "@/components/shell/new-conversation-dialog";
import { AddEnvDialog } from "@/components/shell/add-env-dialog";
import { WorkspaceSettingsDialog } from "@/components/shell/workspace-settings-dialog";
import { IntercomDialog } from "@/components/shell/intercom-dialog";
import { HelpDialog, ResetConfirmDialog } from "@/components/shell/command-dialogs";
import { NoticeStack } from "@/components/shell/notice-stack";
import { EnvList } from "@/components/rail/env-list";
import { SidebarFooter } from "@/components/rail/sidebar-footer";
import { NoConversation } from "@/components/chat/empty-state";
import { ConversationStreams } from "@/components/chat/conversation-streams";
import { ConversationPane } from "@/components/chat/conversation-pane";
import { Dock } from "@/components/dock/dock";
import {
  LoginDialog, ModelPickerDialog, ResumePickerDialog, ThinkingPickerDialog,
} from "@/components/shell/pi-pickers";

function Shell() {
  const {
    bootstrap, bootstrapError, conversations, activeConvId, splitConvId, backgroundConvIds,
    openConversation, closeConversation, notify,
    railOpen, setRailOpen, dockOpen, setDockOpen,
    openNewConv, intercomOpen, setIntercomOpen,
  } = useApp();

  // 窄屏首屏：先把侧栏收起来，把宽度留给会话（用户可以随时展开）
  useEffect(() => {
    const w = window.innerWidth;
    if (w < 1180) setDockOpen(false);
    if (w < 900) setRailOpen(false);
    // 只在挂载时判断一次，之后完全交给用户
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 引导快照失败走通知栈，不占布局
  const lastBootError = useRef<string | null>(null);
  useEffect(() => {
    if (bootstrapError && bootstrapError !== lastBootError.current) {
      lastBootError.current = bootstrapError;
      notify({ tone: "bad", title: "引导快照失败", detail: bootstrapError });
    }
  }, [bootstrapError, notify]);

  // 记住的会话不存在了 → 清掉；一个都没选 → 打开最近的一个
  const autoOpened = useRef(false);
  useEffect(() => {
    if (!bootstrap) return;
    if (activeConvId !== null && !conversations.some((c) => c.conversationId === activeConvId)) {
      closeConversation(activeConvId);
      return;
    }
    if (activeConvId === null && !autoOpened.current && conversations.length > 0) {
      autoOpened.current = true;
      const latest = [...conversations].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))[0];
      openConversation(latest);
    }
  }, [bootstrap, conversations, activeConvId, closeConversation, openConversation]);

  // 键盘快捷键：Alt+1 文件面板，Alt+N 新建会话，Cmd/Ctrl+Shift+M Intercom 面板
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && (e.key === "m" || e.key === "M")) {
        e.preventDefault();
        setIntercomOpen(!intercomOpen);
        return;
      }
      if (!e.altKey || e.metaKey || e.ctrlKey) return;
      if (e.key === "n" || e.key === "N") {
        e.preventDefault();
        openNewConv(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openNewConv, intercomOpen, setIntercomOpen]);

  const streamIds = [...new Set([activeConvId, splitConvId, ...backgroundConvIds].filter((id): id is number => id !== null))];
  const split = splitConvId !== null && splitConvId !== activeConvId ? splitConvId : null;

  return (
    <div className="bg-background relative flex h-screen flex-col overflow-hidden">
      {/* 颗粒质感垫在内容下面，不盖在文字上 */}
      <div aria-hidden className="pg-noise pointer-events-none absolute inset-0 z-0" />

      <div className="relative z-10 flex min-h-0 flex-1">
        {/* 左栏：新建会话 / 环境与会话 / 模型与状态 */}
        {railOpen && (
          <aside
            className={cn(
              "border-line bg-sidebar flex shrink-0 flex-col border-r",
              "w-[224px] xl:w-[264px]",
            )}
            aria-label="环境栏"
          >
            <div className="pg-scroll-y min-h-0 flex-1">
              <EnvList />
            </div>
            <SidebarFooter />
          </aside>
        )}

        {/* 主区：当前会话（可选右侧分屏） */}
        <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
          {!railOpen && (
            <button
              type="button"
              onClick={() => setRailOpen(true)}
              title="展开侧栏"
              aria-label="展开侧栏"
              className="text-muted-foreground hover:bg-surface-2 hover:text-foreground bg-surface/80 border-line absolute top-2 left-2 z-10 flex size-6 items-center justify-center rounded-md border"
            >
              <PanelLeftOpenIcon className="size-3.5" />
            </button>
          )}

          <ConversationStreams ids={streamIds} />

          {activeConvId !== null ? (
            split !== null ? (
              <div className="divide-line grid min-h-0 flex-1 grid-cols-1 divide-y lg:grid-cols-2 lg:divide-x lg:divide-y-0">
                <ConversationPane key={activeConvId} conversationId={activeConvId} />
                <ConversationPane key={split} conversationId={split} isSplit />
              </div>
            ) : (
              <ConversationPane key={activeConvId} conversationId={activeConvId} />
            )
          ) : (
            <NoConversation />
          )}
        </main>

        <Dock />
      </div>

      <NewConversationDialog />
      <AddEnvDialog />
      <WorkspaceSettingsDialog />
      <IntercomDialog />
      <HelpDialog />
      <ResetConfirmDialog />
      <LoginDialog />
      <ModelPickerDialog />
      <ThinkingPickerDialog />
      <ResumePickerDialog />
      <NoticeStack />

      {/* 收起状态下的快捷提示 */}
      {!dockOpen && !railOpen && (
        <span className="text-muted-foreground/40 pointer-events-none fixed bottom-2 left-1/2 z-20 -translate-x-1/2 text-[10px]">
          Alt+1 文件面板 · Alt+N 新建会话
        </span>
      )}
    </div>
  );
}

export default function App() {
  return (
    <NowProvider>
      <AppStoreProvider>
        <Shell />
      </AppStoreProvider>
    </NowProvider>
  );
}
