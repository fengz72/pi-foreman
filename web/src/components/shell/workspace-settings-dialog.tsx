import { useEffect, useMemo, useState } from "react";
import { ChevronRightIcon, CpuIcon, FolderIcon } from "lucide-react";
import { api } from "@/api/client";
import type { RoleName, WorkspaceConfig } from "@/api/types";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { FieldHint, FieldLabel, Select, TextInput } from "@/components/ui/field";
import { THINKING_LEVELS } from "@/chat/slash-commands";
import { roleOptions } from "@/lib/roles";
import { useApp } from "@/state/app-store";

export function WorkspaceSettingsDialog() {
  const {
    workspaceModalTarget, closeWorkspaceSettings, envLabel, models, bootstrap,
    reloadBootstrap, notify,
  } = useApp();

  const open = !!workspaceModalTarget;
  const envName = workspaceModalTarget?.env ?? "";
  const editingWs = workspaceModalTarget?.workspace;
  const isAdd = !editingWs;
  const isNew = !editingWs || editingWs.implicit === true;

  const [cwd, setCwd] = useState("");
  const [name, setName] = useState("");
  const [modelKey, setModelKey] = useState(""); // "" 表示继承全局默认
  const [thinkingLevel, setThinkingLevel] = useState("");
  const [role, setRole] = useState<"" | RoleName>("");
  const [instructions, setInstructions] = useState("");
  const [applyToOpen, setApplyToOpen] = useState(false);
  const [createIfMissing, setCreateIfMissing] = useState(false);

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!workspaceModalTarget) return;
    const ws = workspaceModalTarget.workspace;
    setError(null);
    setApplyToOpen(false);
    setCreateIfMissing(false);
    setCwd(ws?.cwd ?? "");
    setName(ws?.name ?? "");
    setModelKey(ws?.model?.provider && ws?.model?.modelId ? `${ws.model.provider}::${ws.model.modelId}` : "");
    setThinkingLevel(ws?.thinkingLevel ?? "");
    setRole(ws?.role ?? "");
    setInstructions(ws?.instructions ?? "");
  }, [workspaceModalTarget]);

  const modelOptions = useMemo(() => models?.models ?? [], [models?.models]);
  const roles = useMemo(() => roleOptions(bootstrap?.roles), [bootstrap?.roles]);
  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!envName || !cwd.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const [provider, ...rest] = modelKey.split("::");
      const modelId = rest.join("::");
      const ws: WorkspaceConfig & { applyToOpen?: boolean; createIfMissing?: boolean } = {
        cwd: cwd.trim(),
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(provider && modelId ? { model: { provider, modelId } } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        // 角色预设（scout / worker / reviewer）；选「未预设」即清除
        ...(role ? { role } : {}),
        // Skills 在右侧 Dock 的 Skills 页里管理；这里原样保留
        ...(editingWs?.skills?.length ? { skills: editingWs.skills } : {}),
        ...(editingWs?.disabledSkills?.length ? { disabledSkills: editingWs.disabledSkills } : {}),
        ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
        applyToOpen,
        ...(isAdd && createIfMissing ? { createIfMissing: true } : {}),
      };
      await api.saveWorkspace(envName, ws);
      reloadBootstrap();
      notify({ tone: "ok", title: `已保存目录配置 ${ws.name || ws.cwd}` });
      closeWorkspaceSettings();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteWorkspace = async () => {
    if (!envName || !editingWs || editingWs.implicit) return;
    setSaving(true);
    try {
      await api.deleteWorkspace(envName, editingWs.cwd);
      reloadBootstrap();
      notify({ tone: "warn", title: `已移除目录 ${editingWs.name || editingWs.cwd}` });
      closeWorkspaceSettings();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && closeWorkspaceSettings()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FolderIcon className="text-brand size-4" />
            {isAdd ? `在 ${envLabel(envName)} 添加目录` : `目录设置 · ${editingWs?.name || editingWs?.cwd}`}
          </DialogTitle>
          <DialogDescription>
            配置该目录的默认角色、模型、思考强度与系统指令。Skills 在右侧 Dock 的「Skills」页里管理。
          </DialogDescription>
        </DialogHeader>

        {error && (
          <div className="border-bad/35 bg-bad/10 text-bad rounded-lg border px-3 py-2 text-xs break-all">
            {error}
          </div>
        )}

        <form onSubmit={handleSave} className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <FieldLabel>目录路径 (cwd)</FieldLabel>
              <TextInput
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
                placeholder="/workspace/project"
                required
                disabled={Boolean(editingWs && !editingWs.implicit)}
                className="font-mono"
              />
            </div>
            <div>
              <FieldLabel>显示名称（选填）</FieldLabel>
              <TextInput
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如 api / web"
              />
            </div>
          </div>

          {isAdd && (
            <label className="text-muted-foreground flex cursor-pointer items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={createIfMissing}
                onChange={(e) => setCreateIfMissing(e.target.checked)}
              />
              若目录在环境中不存在，自动创建（mkdir -p）
            </label>
          )}

          <div>
            <FieldLabel>默认角色</FieldLabel>
            <Select value={role} onChange={(e) => setRole(e.target.value as "" | RoleName)}>
              {roles.map((r) => (
                <option key={r.value} value={r.value}>{r.label}</option>
              ))}
            </Select>
            <FieldHint>
              该目录下的新会话自动套用角色的模型 / 思考强度 / 指令；scout 与 reviewer 为只读角色，会话里不提供 write / edit。
            </FieldHint>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <FieldLabel className="flex items-center gap-1">
                <CpuIcon className="size-3" /> 目录默认模型
              </FieldLabel>
              <Select value={modelKey} onChange={(e) => setModelKey(e.target.value)}>
                <option value="">继承全局默认模型</option>
                {modelOptions.map((m) => (
                  <option key={`${m.provider}::${m.id}`} value={`${m.provider}::${m.id}`}>
                    {m.provider}/{m.id}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <FieldLabel>思考强度</FieldLabel>
              <Select value={thinkingLevel} onChange={(e) => setThinkingLevel(e.target.value)}>
                <option value="">默认</option>
                {THINKING_LEVELS.map((lv) => (
                  <option key={lv} value={lv}>{lv}</option>
                ))}
              </Select>
            </div>
          </div>

          {!isNew && (modelKey || thinkingLevel) && (
            <label className="text-muted-foreground flex cursor-pointer items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={applyToOpen}
                onChange={(e) => setApplyToOpen(e.target.checked)}
              />
              同时把新模型/思考强度应用到该目录下当前已打开的会话
            </label>
          )}

          <details className="group border-line rounded-lg border px-3 py-2 text-xs">
            <summary className="text-muted-foreground hover:text-foreground flex cursor-pointer list-none items-center gap-1.5 font-medium">
              <ChevronRightIcon className="size-3.5 transition-transform group-open:rotate-90" />
              目录专属系统指令（选填）
            </summary>
            <div className="mt-2">
              <textarea
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                rows={3}
                placeholder="例如：此目录为 Go 核心服务，修改后必须运行 go test ./..."
                className="border-input text-foreground focus-visible:border-ring focus-visible:ring-ring/35 w-full rounded-md border bg-transparent px-2.5 py-1.5 text-xs outline-none focus-visible:ring-2 dark:bg-input/25"
              />
              <FieldHint>会注入本目录下所有会话的上下文中。</FieldHint>
            </div>
          </details>

          <div className="flex items-center justify-between gap-2 pt-1">
            {editingWs && !editingWs.implicit ? (
              <Button type="button" size="sm" variant="destructive" onClick={() => void handleDeleteWorkspace()} disabled={saving}>
                移除目录
              </Button>
            ) : <span />}
            <div className="flex gap-2">
              <Button type="button" variant="ghost" onClick={closeWorkspaceSettings}>取消</Button>
              <Button type="submit" variant="default" disabled={saving || !cwd.trim()}>
                {saving ? "保存中…" : isAdd ? "添加目录" : "保存目录设置"}
              </Button>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
