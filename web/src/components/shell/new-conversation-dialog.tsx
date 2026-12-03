/**
 * 「新建会话」弹窗：选环境 → 可选覆盖 cwd → 可选标题 → 建。
 *
 * 服务端 POST /api/conversations 接受 env / cwd / title / role（可选角色预设），
 * cwd 留空就用该环境配置里的默认工作目录，role 留空则沿用所选目录的默认角色。
 */
import { useEffect, useState } from "react";
import { LoaderIcon, PlusIcon, TriangleAlertIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import type { RoleName } from "@/api/types";
import { useApp } from "@/state/app-store";
import { StatusDot } from "@/components/common/status";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { FieldHint, FieldLabel, Select, TextInput } from "@/components/ui/field";
import { roleOptions } from "@/lib/roles";

export function NewConversationDialog() {
  const {
    newConvOpen, setNewConvOpen, newConvEnv, newConvCwd, envRows, createConversation,
    creating, createError, conversations, bootstrap,
  } = useApp();

  const [env, setEnv] = useState("");
  const [cwd, setCwd] = useState("");
  const [title, setTitle] = useState("");
  // null = 跟随所选目录的默认角色；用户手动选择后以选择为准
  const [roleOverride, setRoleOverride] = useState<"" | RoleName | null>(null);

  useEffect(() => {
    if (!newConvOpen) return;
    const initial = newConvEnv ?? envRows[0]?.name ?? "";
    setEnv(initial);
    setCwd(newConvCwd ?? "");
    setTitle("");
    setRoleOverride(null);
  }, [newConvOpen, newConvEnv, newConvCwd, envRows]);

  const row = envRows.find((e) => e.name === env);
  const workspaces = row?.workspaces ?? [];
  const defaultCwd = row?.cwd ?? row?.status?.cwd ?? "";
  const effectiveCwd = cwd.trim() || defaultCwd;
  const matchedWs = workspaces.find((w) => w.cwd === effectiveCwd.replace(/\/+$/, "")) ?? workspaces[0];
  const offline = row?.status ? !row.status.ok : false;
  const existing = conversations.filter((c) => c.env === env).length;
  const role = roleOverride ?? matchedWs?.role ?? "";
  const roleSelectId = "nc-role";

  const submit = async () => {
    if (!env || creating) return;
    const id = await createConversation(env, cwd.trim() || undefined, title.trim() || undefined, role || undefined);
    if (id !== null) setNewConvOpen(false);
  };

  return (
    <Dialog open={newConvOpen} onOpenChange={(o) => setNewConvOpen(o)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <PlusIcon className="text-brand size-4" />
            新建会话
          </DialogTitle>
          <DialogDescription className="text-[11.5px] leading-relaxed">
            每个会话绑定一个环境，agent 的工具调用全部在那个环境里执行。
            在别的会话里跑着的任务切走后也会继续，左栏会显示运行中。
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3">
          <div>
            <FieldLabel htmlFor="nc-env">环境</FieldLabel>
            <Select id="nc-env" value={env} onChange={(e) => setEnv(e.target.value)}>
              {envRows.length === 0 && <option value="">没有可用环境</option>}
              {envRows.map((e) => (
                <option key={e.name} value={e.name}>
                  {e.label} · {e.runtime === "docker" ? "容器" : "主机"}
                  {e.status && !e.status.ok ? "（离线）" : ""}
                </option>
              ))}
            </Select>
            {row && (
              <FieldHint className="flex items-center gap-1.5">
                <StatusDot tone={offline ? "bad" : row.status ? "ok" : "warn"} size="sm" />
                {offline ? (
                  <span className="text-bad">{row.status?.error ?? "离线"}</span>
                ) : row.status?.opMs !== undefined ? (
                  <span className="pg-num">
                    往返 {Math.round(row.status.opMs)}ms
                    {row.status.latencyGrade ? ` · ${row.status.latencyGrade}` : ""}
                    {row.status.os ? ` · ${row.status.os}/${row.status.arch ?? "?"}` : ""}
                  </span>
                ) : (
                  <span>尚未探测</span>
                )}
                {existing > 0 && <span className="opacity-70">· 已有 {existing} 个会话</span>}
              </FieldHint>
            )}
          </div>

          <div>
            <FieldLabel htmlFor="nc-cwd" hint="（可选）">
              工作目录
            </FieldLabel>
            {workspaces.length > 0 && (
              <div className="mb-1.5 flex flex-wrap gap-1">
                {workspaces.map((w) => {
                  const selected = (cwd.trim() || defaultCwd) === w.cwd;
                  return (
                    <button
                      type="button"
                      key={w.cwd}
                      onClick={() => setCwd(w.cwd)}
                      className={cn(
                        "rounded border px-2 py-0.5 font-mono text-[10.5px] transition-colors",
                        selected
                          ? "border-brand bg-brand/12 text-foreground"
                          : "border-line bg-surface-2/60 text-muted-foreground hover:text-foreground",
                      )}
                      title={w.cwd}
                    >
                      {w.name || w.cwd}
                    </button>
                  );
                })}
              </div>
            )}
            <TextInput
              id="nc-cwd"
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
              placeholder={defaultCwd || "/path/on/remote"}
              className="pg-num font-mono"
            />
            <FieldHint>
              {matchedWs?.model ? (
                <>
                  将继承目录默认模型 <code className="pg-num text-foreground/80">{matchedWs.model.provider}/{matchedWs.model.modelId}</code>
                  {matchedWs.thinkingLevel ? ` (${matchedWs.thinkingLevel})` : ""}
                </>
              ) : defaultCwd ? (
                <>留空则用默认目录 <code className="pg-num text-foreground/70">{defaultCwd}</code></>
              ) : (
                "该环境没有配置默认目录，建议填一个绝对路径"
              )}
            </FieldHint>
          </div>

          <div>
            <FieldLabel htmlFor={roleSelectId}>角色</FieldLabel>
            <Select
              id={roleSelectId}
              value={role}
              onChange={(e) => setRoleOverride(e.target.value as "" | RoleName)}
            >
              {roleOptions(bootstrap?.roles).map((r) => (
                <option key={r.value} value={r.value}>{r.label}</option>
              ))}
            </Select>
            <FieldHint>
              {matchedWs?.role && roleOverride === null
                ? <>沿用目录 <code className="pg-num text-foreground/70">{matchedWs.name || matchedWs.cwd}</code> 的默认角色</>
                : "套用角色的模型 / 思考强度 / 指令；scout 与 reviewer 为只读（没有 write / edit）。"}
            </FieldHint>
          </div>

          <div>
            <FieldLabel htmlFor="nc-title" hint="（可选）">
              标签标题
            </FieldLabel>
            <TextInput
              id="nc-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={row?.label ?? "环境名"}
            />
            <FieldHint>留空则发出第一条消息时自动起名；之后可用 /name 改。</FieldHint>
          </div>

          {offline && (
            <p className="text-warn bg-warn/8 border-warn/25 flex items-start gap-1.5 rounded border px-2 py-1.5 text-[11px] leading-snug">
              <TriangleAlertIcon className="mt-px size-3 shrink-0" />
              这个环境现在探测不通。会话还是能建，但发出去的消息不会有回应，
              直到远端恢复。
            </p>
          )}

          {createError && (
            <p className="text-bad bg-bad/8 border-bad/25 flex items-start gap-1.5 rounded border px-2 py-1.5 text-[11px] leading-snug">
              <TriangleAlertIcon className="mt-px size-3 shrink-0" />
              {createError}
            </p>
          )}
        </div>

        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={() => setNewConvOpen(false)} disabled={creating}>
            取消
          </Button>
          <Button
            size="sm"
            onClick={submit}
            disabled={!env || creating}
            className={cn("gap-1.5", !env || creating ? "" : "bg-brand text-primary-foreground hover:bg-brand/85")}
          >
            {creating ? <LoaderIcon className="size-3.5 animate-spin" /> : <PlusIcon className="size-3.5" />}
            {creating ? "创建中" : "创建并打开"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
