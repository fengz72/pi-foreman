/**
 * 右侧停靠区：文件 / git / Skills / 协作 四个视图，标题行用四个图标切换。
 * 收起时只留一条竖把手。
 */
import { FolderIcon, GitBranchIcon, MessagesSquareIcon, PanelRightCloseIcon, PanelRightOpenIcon, SparklesIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { useApp, type FilesMode } from "@/state/app-store";
import { FilesPanel } from "./files-panel";

const VIEWS: { id: FilesMode; label: string; icon: typeof FolderIcon }[] = [
  { id: "files", label: "文件", icon: FolderIcon },
  { id: "git", label: "git", icon: GitBranchIcon },
  { id: "skills", label: "Skills", icon: SparklesIcon },
  { id: "asks", label: "协作", icon: MessagesSquareIcon },
];;

function ViewButtons({ collapsed }: { collapsed?: boolean }) {
  const { filesMode, setFilesMode } = useApp();
  return (
    <>
      {VIEWS.map((v) => {
        const active = filesMode === v.id;
        const Icon = v.icon;
        return (
          <button
            key={v.id}
            type="button"
            onClick={() => setFilesMode(v.id)}
            title={v.label}
            aria-label={v.label}
            aria-current={active}
            className={cn(
              "flex items-center justify-center rounded transition-colors",
              collapsed ? "size-6" : "h-6 gap-1 px-2 whitespace-nowrap",
              active ? "bg-surface-3 text-foreground" : "text-muted-foreground hover:bg-surface-3 hover:text-foreground",
            )}
          >
            <Icon className="size-3.5" />
            {!collapsed && <span className="text-[11px]">{v.label}</span>}
          </button>
        );
      })}
    </>
  );
}

export function Dock() {
  const { setDockOpen, dockOpen } = useApp();

  return (
    <>
      {!dockOpen && (
        <div className="border-line bg-surface/60 flex w-9 shrink-0 flex-col items-center gap-1 border-l py-2">
          <button
            type="button"
            onClick={() => setDockOpen(true)}
            title="展开侧栏"
            aria-label="展开侧栏"
            className="text-muted-foreground hover:bg-surface-3 hover:text-foreground flex size-6 items-center justify-center rounded transition-colors"
          >
            <PanelRightOpenIcon className="size-3.5" />
          </button>
          <span className="bg-line my-1 h-px w-4" />
          <ViewButtons collapsed />
        </div>
      )}

      {dockOpen && (
        <aside
          className={cn(
            "border-line bg-surface relative z-10 flex shrink-0 flex-col border-l",
            "w-[340px] xl:w-[380px] 2xl:w-[420px]",
          )}
          aria-label="侧栏面板"
        >
          <div className="border-line flex h-9 shrink-0 items-center gap-1 border-b pr-0 pl-2">
            <ViewButtons />
            <span className="flex-1" />
            <button
              type="button"
              onClick={() => setDockOpen(false)}
              title="收起侧栏"
              aria-label="收起侧栏"
              className="border-line text-muted-foreground hover:bg-surface-2 hover:text-foreground flex w-8 shrink-0 items-center justify-center self-stretch border-l transition-colors"
            >
              <PanelRightCloseIcon className="size-3.5" />
            </button>
          </div>

          <div className="flex min-h-0 flex-1 flex-col">
            <FilesPanel />
          </div>
        </aside>
      )}
    </>
  );
}
