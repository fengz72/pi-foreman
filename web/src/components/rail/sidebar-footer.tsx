/**
 * 左栏底部：与 foreman serve 的连接状态 + 主题切换。
 * 正常时只有一个绿点；断开 / 重连时才出文字。默认模型不在这里——输入框底部的模型芯片已经有。
 */
import { MonitorIcon, MoonIcon, SunIcon, WifiIcon, WifiOffIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { useTheme } from "@/lib/theme";
import { useApp } from "@/state/app-store";

export function SidebarFooter() {
  const { globalStatus } = useApp();
  const { theme, cycleTheme } = useTheme();
  const down = globalStatus === "error";
  const connecting = globalStatus === "connecting";
  const ThemeIcon = theme === "light" ? SunIcon : theme === "dark" ? MoonIcon : MonitorIcon;
  const statusTitle = down ? "与 foreman serve 断开" : connecting ? "正在重连 foreman serve" : "已连接 foreman serve";

  return (
    <div className="border-line flex items-center gap-1 border-t px-2 py-1.5">
      <span className="flex min-w-0 flex-1 items-center gap-1.5 px-1" title={statusTitle}>
        {down ? (
          <WifiOffIcon className="size-3 shrink-0 text-bad" />
        ) : (
          <WifiIcon className={cn("size-3 shrink-0", connecting ? "text-warn" : "text-ok")} />
        )}
        {(down || connecting) && (
          <span className={cn("truncate text-[10.5px]", down ? "text-bad" : "text-warn")}>
            {down ? "断开" : "重连中"}
          </span>
        )}
      </span>
      <button
        type="button"
        onClick={cycleTheme}
        title={theme === "system" ? "主题：跟随系统" : theme === "light" ? "主题：浅色" : "主题：深色"}
        aria-label="切换主题"
        className="text-muted-foreground hover:bg-surface-2 hover:text-foreground flex size-6 shrink-0 items-center justify-center rounded transition-colors"
      >
        <ThemeIcon className="size-3.5" />
      </button>
    </div>
  );
}
