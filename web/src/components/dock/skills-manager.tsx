/**
 * Skills 管理：扫描目标目录（远端 AGENTS.md / .agents/skills/）、启停目录自带 Skill、
 * 从本机个人库安装、新建写入目录。目录设置弹窗和右侧 Dock 的「Skills」页共用。
 *
 * 启停状态由调用方持有（弹窗要随表单一起保存；Dock 页改即保存），这里只负责扫描与写入。
 */
import { useCallback, useEffect, useState } from "react";
import {
  CheckCircle2Icon, ChevronRightIcon, PlusIcon, RefreshCwIcon, SparklesIcon, Trash2Icon, UploadCloudIcon,
} from "lucide-react";
import { api } from "@/api/client";
import type { LocalSkillInfo, WorkspaceSkillsResponse } from "@/api/types";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app-store";
import { Button } from "@/components/ui/button";
import { TextInput } from "@/components/ui/field";

export function SkillsManager({
  env,
  cwd,
  enabledLocalSkills,
  disabledRemoteSkills,
  onEnabledLocalSkillsChange,
  onDisabledRemoteSkillsChange,
  fallbackLocalSkills = [],
  compact = false,
}: {
  env: string;
  cwd: string;
  enabledLocalSkills: string[];
  disabledRemoteSkills: string[];
  onEnabledLocalSkillsChange: (next: string[]) => void;
  onDisabledRemoteSkillsChange: (next: string[]) => void;
  /** 还没扫描到远端时用的本机列表（bootstrap 里的） */
  fallbackLocalSkills?: LocalSkillInfo[];
  /** Dock 里用：更紧的留白 */
  compact?: boolean;
}) {
  const { notify } = useApp();
  const [scan, setScan] = useState<WorkspaceSkillsResponse | null>(null);
  const [scanning, setScanning] = useState(false);
  const [busySkill, setBusySkill] = useState<string | null>(null);
  const [newSkillName, setNewSkillName] = useState("");
  const [newSkillContent, setNewSkillContent] = useState("");
  const [filter, setFilter] = useState("");

  const fetchSkills = useCallback(async (refresh = false) => {
    if (!env || !cwd.trim()) return;
    setScanning(true);
    try {
      const res = await api.workspaceSkills(env, cwd.trim(), refresh);
      setScan(res);
    } catch {
      setScan(null);
    } finally {
      setScanning(false);
    }
  }, [env, cwd]);

  // 换目录就重新扫一次
  useEffect(() => {
    setScan(null);
    setNewSkillName("");
    setNewSkillContent("");
    void fetchSkills(false);
  }, [fetchSkills]);

  const q = filter.trim().toLowerCase();
  const keep = (sk: { name: string; description?: string }) =>
    !q || sk.name.toLowerCase().includes(q) || (sk.description ?? "").toLowerCase().includes(q);
  const allLocal = scan?.localSkills ?? fallbackLocalSkills;
  const allRemote = scan?.remoteSkills ?? [];
  const localSkills = allLocal.filter(keep);
  const remoteSkills = allRemote.filter(keep);
  // 当前生效：目录自带且未被停用 + 勾选的本机 Skill
  const activeCount = allRemote.filter((r) => !disabledRemoteSkills.includes(r.name)).length + enabledLocalSkills.length;

  const toggleLocalSkill = (skillName: string) => {
    onEnabledLocalSkillsChange(
      enabledLocalSkills.includes(skillName) ? enabledLocalSkills.filter((x) => x !== skillName) : [...enabledLocalSkills, skillName],
    );
  };

  const toggleRemoteSkill = (skillName: string) => {
    onDisabledRemoteSkillsChange(
      disabledRemoteSkills.includes(skillName) ? disabledRemoteSkills.filter((x) => x !== skillName) : [...disabledRemoteSkills, skillName],
    );
  };

  const handleInstallLocalToRemote = async (skillName: string) => {
    if (!env || !cwd.trim()) return;
    setBusySkill(`push:${skillName}`);
    try {
      await api.installWorkspaceSkill(env, { cwd: cwd.trim(), name: skillName, fromLocal: skillName });
      // 已写入远端目录，取消本地逻辑重复勾选
      onEnabledLocalSkillsChange(enabledLocalSkills.filter((x) => x !== skillName));
      notify({ tone: "ok", title: `已安装 Skill "${skillName}" 到目标目录` });
      await fetchSkills(true);
    } catch (e) {
      notify({ tone: "bad", title: "安装 Skill 失败", detail: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusySkill(null);
    }
  };

  const handleCreateRemoteSkill = async () => {
    if (!env || !cwd.trim() || !newSkillName.trim() || !newSkillContent.trim()) return;
    setBusySkill("create-new");
    try {
      await api.installWorkspaceSkill(env, { cwd: cwd.trim(), name: newSkillName.trim(), content: newSkillContent });
      setNewSkillName("");
      setNewSkillContent("");
      notify({ tone: "ok", title: "已写入新 SKILL.md 到目标目录" });
      await fetchSkills(true);
    } catch (e) {
      notify({ tone: "bad", title: "创建 Skill 失败", detail: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusySkill(null);
    }
  };

  const handleRemoveRemoteSkill = async (skillName: string) => {
    if (!env || !cwd.trim()) return;
    setBusySkill(`rm:${skillName}`);
    try {
      await api.removeWorkspaceSkill(env, cwd.trim(), skillName);
      notify({ tone: "warn", title: `已从目录移除 Skill "${skillName}"` });
      await fetchSkills(true);
    } catch (e) {
      notify({ tone: "bad", title: "移除 Skill 失败", detail: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusySkill(null);
    }
  };

  return (
    <div className={cn("border-line bg-surface/50 space-y-3 rounded-lg border", compact ? "p-2.5" : "p-3")}>
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5 text-xs font-semibold">
          <SparklesIcon className="text-brand size-3.5" />
          <span>目录 Skills</span>
          <span className="text-muted-foreground shrink-0 text-[10px] font-normal">生效 {activeCount}</span>
          {scan?.agentsMd && (
            <span className="bg-ok/15 text-ok inline-flex items-center gap-1 rounded px-1.5 py-px text-[10px] font-normal">
              <CheckCircle2Icon className="size-2.5" /> 检测到 AGENTS.md
            </span>
          )}
        </div>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() => void fetchSkills(true)}
          disabled={scanning || !cwd.trim()}
        >
          <RefreshCwIcon className={cn("size-3", scanning && "animate-spin")} />
          扫描目录
        </Button>
      </div>

      {(allLocal.length > 6 || allRemote.length > 6) && (
        <TextInput
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="过滤 Skill…"
          aria-label="过滤 Skill"
          className="h-6 py-0 text-[11px]"
        />
      )}

      {scan?.remoteError && (
        <div className="border-warn/35 bg-warn/10 text-warn rounded border px-2 py-1 text-[11px]">
          远端扫描未完成：{scan.remoteError}（仍可勾选本地个人 Skill）
        </div>
      )}

      {/* 远端目录自带 Skills */}
      <div className="space-y-1">
        <div className="text-muted-foreground text-[10.5px] font-medium">
          目标目录自带（<code>.agents/skills/</code> · <code>.pi/skills/</code>）
        </div>
        {remoteSkills.length === 0 ? (
          <div className="text-muted-foreground text-[11px]">
            {scanning ? "正在扫描…" : q ? "没有匹配的 Skill" : "该目录下暂未发现项目级 Skill"}
          </div>
        ) : (
          <div className="space-y-1">
            {remoteSkills.map((s) => {
              const enabled = !disabledRemoteSkills.includes(s.name);
              return (
                <div
                  key={s.path}
                  className="border-line bg-background/60 flex items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-xs"
                >
                  <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2">
                    <input
                      type="checkbox"
                      checked={enabled}
                      onChange={() => toggleRemoteSkill(s.name)}
                      className="mt-0.5"
                    />
                    <div className="min-w-0">
                      <div className="font-mono text-[11.5px] font-medium">{s.name}</div>
                      {s.description && (
                        <div className="text-muted-foreground truncate text-[10.5px]">{s.description}</div>
                      )}
                    </div>
                  </label>
                  <button
                    type="button"
                    onClick={() => void handleRemoveRemoteSkill(s.name)}
                    disabled={busySkill === `rm:${s.name}`}
                    className="text-muted-foreground hover:text-bad shrink-0 p-1"
                    title="从目标目录删除此 Skill"
                  >
                    <Trash2Icon className="size-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 本地个人 Skill 库 */}
      <div className="border-line space-y-1 border-t pt-2">
        <div className="text-muted-foreground text-[10.5px] font-medium">
          本机个人 Skill 库（勾选即零侵入启用，含脚本可点击“安装到目录”）
        </div>
        {localSkills.length === 0 ? (
          <div className="text-muted-foreground text-[11px]">
            本机 <code>~/.agents/skills</code> 与 <code>~/.pi/agent/skills</code> 暂无 Skill
          </div>
        ) : (
          <div className={cn("space-y-1 overflow-y-auto", compact ? "max-h-72" : "max-h-40")}>
            {localSkills.map((s) => {
              const checked = enabledLocalSkills.includes(s.name);
              const alreadyInRemote = allRemote.some((r) => r.name === s.name);
              return (
                <div
                  key={s.name}
                  className="border-line bg-background/60 flex items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-xs"
                >
                  <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2">
                    <input
                      type="checkbox"
                      checked={checked || alreadyInRemote}
                      disabled={alreadyInRemote}
                      onChange={() => toggleLocalSkill(s.name)}
                      className="mt-0.5"
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono text-[11.5px] font-medium">{s.name}</span>
                        {s.hasScripts && (
                          <span className="bg-warn/15 text-warn rounded px-1 py-px text-[9.5px]">含脚本</span>
                        )}
                        {alreadyInRemote && (
                          <span className="bg-ok/15 text-ok rounded px-1 py-px text-[9.5px]">已在目录中</span>
                        )}
                      </div>
                      {s.description && (
                        <div className="text-muted-foreground truncate text-[10.5px]">{s.description}</div>
                      )}
                    </div>
                  </label>
                  {!alreadyInRemote && cwd.trim() && (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => void handleInstallLocalToRemote(s.name)}
                      disabled={busySkill === `push:${s.name}`}
                      title="复制到目标目录 .agents/skills/ 以便直接运行脚本"
                    >
                      <UploadCloudIcon className="size-3" />
                      {busySkill === `push:${s.name}` ? "推送中…" : "安装到目录"}
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 新建自定义 Skill 写入目录 */}
      <details className="group border-line border-t pt-2 text-xs">
        <summary className="text-muted-foreground hover:text-foreground flex cursor-pointer list-none items-center gap-1 text-[11px] font-medium">
          <ChevronRightIcon className="size-3 transition-transform group-open:rotate-90" />
          <PlusIcon className="size-3" /> 新建 Skill 到目标目录
        </summary>
        <div className="mt-2 space-y-2">
          <TextInput
            value={newSkillName}
            onChange={(e) => setNewSkillName(e.target.value)}
            placeholder="Skill 名称（如 deploy-check）"
            className="font-mono"
          />
          <textarea
            value={newSkillContent}
            onChange={(e) => setNewSkillContent(e.target.value)}
            rows={4}
            placeholder={`---\nname: deploy-check\ndescription: 检查服务部署前置条件\n---\n\n具体执行步骤…`}
            className="border-input text-foreground focus-visible:border-ring focus-visible:ring-ring/35 w-full rounded-md border bg-transparent px-2.5 py-1.5 font-mono text-xs outline-none focus-visible:ring-2 dark:bg-input/25"
          />
          <div className="flex justify-end">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busySkill === "create-new" || !newSkillName.trim() || !newSkillContent.trim() || !cwd.trim()}
              onClick={() => void handleCreateRemoteSkill()}
            >
              {busySkill === "create-new" ? "写入中…" : "写入 .agents/skills/"}
            </Button>
          </div>
        </div>
      </details>
    </div>
  );
}
