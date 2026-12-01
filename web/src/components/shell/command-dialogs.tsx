import { useEffect, useState } from "react";
import { LoaderIcon, RotateCcwIcon, TerminalIcon, TriangleAlertIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { COMMAND_SPECS, THINKING_LEVELS, type CommandSpec } from "@/chat/slash-commands";
import { useApp } from "@/state/app-store";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { FieldHint, FieldLabel } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";

const KIND_LABEL: Record<CommandSpec["kind"], string> = {
  immediate: "直接执行",
  prefix: "带参数",
  picker: "键盘 Picker",
};

export function HelpDialog() {
  const { helpOpen, setHelpOpen, prompts } = useApp();

  return (
    <Dialog open={helpOpen} onOpenChange={(o) => setHelpOpen(o)}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <TerminalIcon className="text-brand size-4" />
            斜杠命令（原生 Pi 体验）
          </DialogTitle>
          <DialogDescription className="text-[11.5px] leading-relaxed">
            输入 <code className="pg-num bg-surface-3 rounded px-1 font-mono">/命令</code> 或按{" "}
            <code className="pg-num bg-surface-3 rounded px-1 font-mono">/</code> 弹出菜单；{" "}
            <code className="pg-num bg-surface-3 rounded px-1 font-mono">!ls -la</code> 执行并带入模型上下文，{" "}
            <code className="pg-num bg-surface-3 rounded px-1 font-mono">!!ls -la</code> 仅在聊天流中展示输出。
          </DialogDescription>
        </DialogHeader>

        <div className="border-line -mx-1 max-h-[52vh] overflow-y-auto rounded-md border">
          <table className="w-full border-separate border-spacing-0 text-[11.5px]">
            <tbody>
              {COMMAND_SPECS.map((c) => (
                <tr key={c.name}>
                  <td className="border-line w-44 border-b px-2.5 py-1.5 align-top">
                    <span className={cn("pg-num font-mono font-medium", c.destructive ? "text-bad" : "text-brand")}>
                      /{c.name}
                      {c.args ? <span className="text-muted-foreground/70"> {c.args}</span> : ""}
                    </span>
                  </td>
                  <td className="border-line border-b px-2.5 py-1.5 align-top">
                    <span className="text-foreground/85">{c.summary}</span>
                    <span className="text-muted-foreground/55 ml-1.5 text-[10px]">
                      {KIND_LABEL[c.kind]}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <p className="text-muted-foreground text-[10.5px] leading-relaxed">
          <b className="text-foreground/80 font-semibold">/thinking</b> 档位按当前模型真实能力过滤（全集：
          <span className="pg-num ml-1 font-mono">{THINKING_LEVELS.join(" · ")}</span>）。
          {prompts.length > 0 && ` 已自动加载 ${prompts.length} 个 ~/.pi/agent/prompts/*.md 模板。`}
        </p>

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => setHelpOpen(false)}>知道了</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ResetConfirmDialog() {
  const { resetRequest, cancelReset, runReset, resetting } = useApp();
  const [handoff, setHandoff] = useState("");

  useEffect(() => {
    if (resetRequest) setHandoff(resetRequest.handoff ?? "");
  }, [resetRequest]);

  return (
    <Dialog open={resetRequest !== null} onOpenChange={(o) => { if (!o && !resetting) cancelReset(); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-bad flex items-center gap-2">
            <TriangleAlertIcon className="size-4" />
            清空会话上下文
          </DialogTitle>
          <DialogDescription className="text-[11.5px] leading-relaxed">
            即将重置 {resetRequest && <><b className="text-foreground/90">{resetRequest.envLabel}</b> 的会话 <span className="pg-num">#{resetRequest.conversationId}</span></>}。
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-2.5">
          <p className="text-bad bg-bad/8 border-bad/25 flex items-start gap-2 rounded border px-2.5 py-2 text-[11.5px] leading-relaxed">
            <RotateCcwIcon className="mt-px size-3.5 shrink-0" />
            <span>这个操作不可撤销。模型会失去这个会话里的全部上下文；磁盘上的文件不受影响。</span>
          </p>
          <div>
            <FieldLabel htmlFor="reset-handoff" hint="（可选）">交接摘要</FieldLabel>
            <Textarea
              id="reset-handoff"
              value={handoff}
              onChange={(e) => setHandoff(e.target.value)}
              rows={4}
              placeholder="填了就会作为重置后的第一条上下文交给 agent 继续干；留空从零开始。"
              className="min-h-20 text-[12px]"
            />
            <FieldHint>可用 /reset &lt;摘要&gt; 预填。</FieldHint>
          </div>
        </div>

        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={cancelReset} disabled={resetting}>取消</Button>
          <Button variant="destructive" size="sm" onClick={() => void runReset(handoff)} disabled={resetting} className="gap-1.5">
            {resetting ? <LoaderIcon className="size-3.5 animate-spin" /> : <RotateCcwIcon className="size-3.5" />}
            {resetting ? "清空中" : "确认清空"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
