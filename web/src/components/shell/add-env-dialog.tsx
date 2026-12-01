import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRightIcon, ContainerIcon, Laptop2Icon, ServerIcon, TerminalIcon } from "lucide-react";
import { api } from "@/api/client";
import type { EnvKind, EnvironmentConfig, HostConfig, SshConfigHost } from "@/api/types";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { FieldHint, FieldLabel, Select, TextInput } from "@/components/ui/field";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app-store";

const SSH_CFG_PREFIX = "sshcfg:";

function sanitizeId(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+|-+$/g, "")
    .slice(0, 32);
}

const SHAPES: { kind: EnvKind; title: string; subtitle: string; icon: typeof Laptop2Icon }[] = [
  { kind: "local-host", title: "本机宿主机", subtitle: "直接运行本地 Agent", icon: Laptop2Icon },
  { kind: "local-docker", title: "本机 Docker", subtitle: "进入本地容器", icon: ContainerIcon },
  { kind: "ssh-host", title: "远端 SSH 主机", subtitle: "SSH 免手动信任直连", icon: ServerIcon },
  { kind: "ssh-docker", title: "远端 Docker", subtitle: "通过 SSH 进入远端容器", icon: TerminalIcon },
];

function parseShellEnvText(raw: string, noSystemGit: boolean): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    const k = t.slice(0, eq).trim();
    const v = t.slice(eq + 1).trim();
    if (k) out[k] = v;
  }
  if (noSystemGit) out.GIT_CONFIG_NOSYSTEM = "1";
  return Object.keys(out).length > 0 ? out : undefined;
}

function formatShellEnvText(env?: Record<string, string>): { text: string; noSystemGit: boolean } {
  if (!env) return { text: "", noSystemGit: false };
  const noSystemGit = env.GIT_CONFIG_NOSYSTEM === "1";
  const lines = Object.entries(env)
    .filter(([k]) => k !== "GIT_CONFIG_NOSYSTEM")
    .map(([k, v]) => `${k}=${v}`);
  return { text: lines.join("\n"), noSystemGit };
}

export function AddEnvDialog() {
  const {
    addEnvOpen, setAddEnvOpen, editEnvTarget, addEnvInitialHost,
    hostRows, reloadBootstrap, setSelectedEnv, probeEnv, bootstrap, notify,
  } = useApp();

  const isEdit = !!editEnvTarget;
  const localOnly = bootstrap?.localOnly ?? true;

  const [shape, setShape] = useState<EnvKind>("ssh-host");
  const [name, setName] = useState("");
  const [hostChoice, setHostChoice] = useState<string>("__new__");
  const [newHostName, setNewHostName] = useState("");
  const [sshHost, setSshHost] = useState("");
  const [sshUser, setSshUser] = useState("");
  const [sshPort, setSshPort] = useState("");
  const [identityFile, setIdentityFile] = useState("");
  const [container, setContainer] = useState("");
  const [containerUser, setContainerUser] = useState("");
  const [cwd, setCwd] = useState("");
  const [binDir, setBinDir] = useState("");
  const [daemonPath, setDaemonPath] = useState("");
  const [fsGroup, setFsGroup] = useState("");
  const [description, setDescription] = useState("");
  const [shellEnvText, setShellEnvText] = useState("");
  const [noSystemGit, setNoSystemGit] = useState(false);

  const [sshConfigHosts, setSshConfigHosts] = useState<SshConfigHost[]>([]);
  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wasOpenRef = useRef(false);

  const sshHosts = useMemo(() => hostRows.filter((h) => h.type === "ssh"), [hostRows]);

  const selectedSshConfigHost = useMemo(() => {
    if (!hostChoice.startsWith(SSH_CFG_PREFIX)) return null;
    const alias = hostChoice.slice(SSH_CFG_PREFIX.length);
    return sshConfigHosts.find((c) => c.alias === alias) ?? { alias };
  }, [hostChoice, sshConfigHosts]);

  useEffect(() => {
    if (!addEnvOpen || !localOnly) {
      if (!addEnvOpen) setSshConfigHosts([]);
      return;
    }
    let cancelled = false;
    api.sshConfigHosts()
      .then((res) => {
        if (!cancelled) setSshConfigHosts(res.hosts ?? []);
      })
      .catch(() => {
        if (!cancelled) setSshConfigHosts([]);
      });
    return () => {
      cancelled = true;
    };
  }, [addEnvOpen, localOnly]);

  useEffect(() => {
    if (!addEnvOpen) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;

    setError(null);
    setStatusMsg(null);

    if (editEnvTarget) {
      setShape(editEnvTarget.kind);
      setName(editEnvTarget.name);
      const h = hostRows.find((r) => r.name === editEnvTarget.host);
      if (editEnvTarget.hostType === "ssh") {
        setHostChoice(h ? h.name : "__new__");
        setNewHostName(editEnvTarget.host);
        setSshHost(h?.config?.host ?? editEnvTarget.config?.host ?? "");
        setSshUser(h?.config?.user ?? editEnvTarget.config?.user ?? "");
        setSshPort(h?.config?.port ? String(h.config.port) : editEnvTarget.config?.port ? String(editEnvTarget.config.port) : "");
        setIdentityFile(h?.config?.identityFile ?? editEnvTarget.config?.identityFile ?? "");
      } else {
        setHostChoice("local");
        setNewHostName("");
        setSshHost("");
        setSshUser("");
        setSshPort("");
        setIdentityFile("");
      }
      setContainer(editEnvTarget.config?.container ?? "");
      setContainerUser(editEnvTarget.config?.containerUser ?? "");
      setCwd(editEnvTarget.cwd ?? editEnvTarget.config?.cwd ?? "");
      setBinDir(editEnvTarget.config?.binDir ?? "");
      setDaemonPath(editEnvTarget.config?.daemonPath ?? "");
      setFsGroup(editEnvTarget.fsGroup ?? editEnvTarget.config?.fsGroup ?? "");
      setDescription(editEnvTarget.description ?? editEnvTarget.config?.description ?? "");
      const parsed = formatShellEnvText(editEnvTarget.config?.shellEnv);
      setShellEnvText(parsed.text);
      setNoSystemGit(parsed.noSystemGit);
      return;
    }

    const initHost = addEnvInitialHost
      ? hostRows.find((h) => h.name === addEnvInitialHost)
      : undefined;
    if (initHost?.type === "local") {
      setShape("local-docker");
      setHostChoice("local");
    } else if (initHost?.type === "ssh") {
      setShape("ssh-docker");
      setHostChoice(initHost.name);
    } else {
      setShape("ssh-host");
      setHostChoice(sshHosts[0]?.name ?? "__new__");
    }
    setName("");
    setNewHostName("");
    setSshHost("");
    setSshUser("");
    setSshPort("");
    setIdentityFile("");
    setContainer("");
    setContainerUser("");
    setCwd("");
    setBinDir("");
    setDaemonPath("");
    setFsGroup("");
    setDescription("");
    setShellEnvText("");
    setNoSystemGit(false);
  }, [addEnvOpen, editEnvTarget, addEnvInitialHost, hostRows, sshHosts]);

  const ensureSshHost = async (fallbackEnvName?: string): Promise<string> => {
    if (hostChoice.startsWith(SSH_CFG_PREFIX)) {
      const alias = hostChoice.slice(SSH_CFG_PREFIX.length);
      const existing = sshHosts.find(
        (h) => h.config?.host === alias && !h.config?.user && !h.config?.port && !h.config?.identityFile,
      );
      if (existing) {
        setHostChoice(existing.name);
        return existing.name;
      }
      let base = sanitizeId(alias) || sanitizeId(fallbackEnvName ?? "") || "ssh-host";
      if (base === "local") base = "ssh-host";
      const used = new Set(hostRows.map((h) => h.name));
      let hostName = base;
      if (used.has(hostName)) {
        for (let i = 2; i < 100; i++) {
          const cand = `${base.slice(0, 28)}-${i}`;
          if (!used.has(cand)) {
            hostName = cand;
            break;
          }
        }
      }
      await api.saveHost(hostName, { type: "ssh", host: alias });
      setHostChoice(hostName);
      return hostName;
    }

    if (hostChoice === "__new__") {
      const addr = sshHost.trim();
      if (!addr) {
        throw new Error("请先填写新 SSH 主机地址（Host / IP / SSH Alias）");
      }
      const explicitAlias = newHostName.trim();
      let base = sanitizeId(explicitAlias || (fallbackEnvName ?? "") || addr) || "ssh-host";
      if (base === "local") base = "ssh-host";
      const used = new Set(hostRows.map((h) => h.name));
      let hostName = base;
      if (!explicitAlias && used.has(hostName)) {
        for (let i = 2; i < 100; i++) {
          const cand = `${base.slice(0, 28)}-${i}`;
          if (!used.has(cand)) {
            hostName = cand;
            break;
          }
        }
      }
      const hostCfg: HostConfig = {
        type: "ssh",
        host: addr,
        user: sshUser.trim() || undefined,
        port: sshPort.trim() ? Number(sshPort) : undefined,
        identityFile: identityFile.trim() || undefined,
      };
      await api.saveHost(hostName, hostCfg);
      setHostChoice(hostName);
      return hostName;
    }

    return hostChoice;
  };

  const saveForm = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSaving(true);
    setStatusMsg("正在保存配置…");
    try {
      const trimmedName = name.trim();
      const isSsh = shape === "ssh-host" || shape === "ssh-docker";
      const isDocker = shape === "local-docker" || shape === "ssh-docker";

      const hostName = isSsh ? await ensureSshHost(trimmedName) : "local";

      const cfg: EnvironmentConfig & { probe?: boolean; hostName?: string } = {
        hostName,
        runtime: isDocker ? "docker" : "host",
        container: isDocker ? container.trim() : undefined,
        containerUser: isDocker && containerUser.trim() ? containerUser.trim() : undefined,
        cwd: cwd.trim() || undefined,
        binDir: binDir.trim() || undefined,
        daemonPath: daemonPath.trim() || undefined,
        fsGroup: fsGroup.trim() || undefined,
        description: description.trim() || undefined,
        shellEnv: parseShellEnvText(shellEnvText, noSystemGit),
        probe: false,
      };

      await api.saveEnvironment(trimmedName, cfg);
      reloadBootstrap();
      setSelectedEnv(trimmedName);

      // 容器环境首次创建时自动完成部署，无需分步弹窗；SSH 主机 key 在首次连接时自动信任
      if (!isEdit && isDocker) {
        setStatusMsg("正在向容器部署 pi-env 守护进程…");
        try {
          await api.deployEnvironment(trimmedName);
        } catch (deployErr) {
          notify({
            tone: "warn",
            title: `环境 ${trimmedName} 已保存，但容器守护自动部署未完成`,
            detail: `${deployErr instanceof Error ? deployErr.message : String(deployErr)}（可在环境菜单中点击“部署”）`,
          });
        }
      }

      setStatusMsg(null);
      setAddEnvOpen(false);
      void probeEnv(trimmedName);
    } catch (err) {
      setStatusMsg(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const isSsh = shape === "ssh-host" || shape === "ssh-docker";
  const isDocker = shape === "local-docker" || shape === "ssh-docker";
  const resolvedSshSelectValue =
    isSsh &&
    (hostChoice === "__new__" ||
      hostChoice.startsWith(SSH_CFG_PREFIX) ||
      sshHosts.some((h) => h.name === hostChoice))
      ? hostChoice
      : "__new__";

  const selectShape = (nextShape: EnvKind) => {
    setShape(nextShape);
    if (nextShape === "local-host" || nextShape === "local-docker") {
      setHostChoice("local");
      return;
    }
    const isValidSshChoice =
      hostChoice === "__new__" ||
      hostChoice.startsWith(SSH_CFG_PREFIX) ||
      sshHosts.some((h) => h.name === hostChoice);
    if (!isValidSshChoice) {
      if (sshHosts.length > 0) {
        setHostChoice(sshHosts[0].name);
      } else if (sshConfigHosts.length > 0) {
        const alias = sshConfigHosts[0].alias;
        setHostChoice(`${SSH_CFG_PREFIX}${alias}`);
        if (!isEdit && !name.trim()) {
          const suggested = sanitizeId(alias);
          if (suggested) setName(suggested);
        }
      } else {
        setHostChoice("__new__");
      }
    }
  };

  const handleHostChoiceChange = (val: string) => {
    setHostChoice(val);
    if (!isEdit && val.startsWith(SSH_CFG_PREFIX) && !name.trim()) {
      const alias = val.slice(SSH_CFG_PREFIX.length);
      const suggested = sanitizeId(alias);
      if (suggested) setName(suggested);
    }
  };

  return (
    <Dialog open={addEnvOpen} onOpenChange={(o) => !o && setAddEnvOpen(false)}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{isEdit ? `编辑环境：${editEnvTarget?.name}` : "添加执行环境"}</DialogTitle>
          <DialogDescription>
            {isEdit
              ? "修改环境配置后将自动重新探测连通性"
              : "填写基本信息后即自动信任 SSH 主机（首次连接）并建立探测连接"}
          </DialogDescription>
        </DialogHeader>

        {!localOnly && (
          <div className="border-warn/40 bg-warn/10 text-warn rounded-lg border px-3 py-2 text-xs">
            当前服务不是以本机回环地址启动，写配置可能会被安全策略拒绝。
          </div>
        )}

        {error && (
          <div className="border-bad/35 bg-bad/10 text-bad rounded-lg border px-3 py-2 text-xs break-all">
            {error}
          </div>
        )}

        <form onSubmit={saveForm} className="space-y-3">
          {!isEdit && (
            <div>
              <FieldLabel>环境形态</FieldLabel>
              <div className="grid grid-cols-2 gap-2">
                {SHAPES.map((s) => {
                  const Icon = s.icon;
                  const active = shape === s.kind;
                  return (
                    <button
                      type="button"
                      key={s.kind}
                      onClick={() => selectShape(s.kind)}
                      className={cn(
                        "flex items-start gap-2 rounded-lg border p-2 text-left transition-colors",
                        active
                          ? "border-brand bg-brand/10 text-foreground"
                          : "border-line bg-surface-2/40 text-muted-foreground hover:border-line-strong",
                      )}
                    >
                      <Icon className={cn("mt-0.5 h-4 w-4 shrink-0", active ? "text-brand" : "text-muted-foreground")} />
                      <div className="min-w-0">
                        <div className="text-xs font-medium">{s.title}</div>
                        <div className="text-[10.5px] opacity-75">{s.subtitle}</div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <FieldLabel>环境代号（小写字母/数字/-/_）</FieldLabel>
              <TextInput
                value={name}
                onChange={(e) => setName(e.target.value.toLowerCase())}
                placeholder="例如 api-box / build-ctr"
                required
                disabled={isEdit}
                pattern="^[a-z0-9][a-z0-9_-]{0,31}$"
                title="仅限小写字母、数字、-、_，最多 32 位"
              />
            </div>
            <div>
              <FieldLabel>默认工作目录</FieldLabel>
              <TextInput
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
                placeholder="/workspace/app（选填）"
              />
            </div>
          </div>

          {isSsh && (
            <div className="border-line bg-surface/50 space-y-2 rounded-lg border p-3">
              <div className="flex items-center justify-between gap-2">
                <FieldLabel className="mb-0">所属 SSH 主机</FieldLabel>
                <Select
                  value={resolvedSshSelectValue}
                  onChange={(e) => handleHostChoiceChange(e.target.value)}
                  className="w-60"
                >
                  {sshHosts.length > 0 && (
                    <optgroup label="已保存的 SSH 主机">
                      {sshHosts.map((h) => (
                        <option key={h.name} value={h.name}>{h.label} ({h.name})</option>
                      ))}
                    </optgroup>
                  )}
                  {sshConfigHosts.length > 0 && (
                    <optgroup label="复用 ~/.ssh/config">
                      {sshConfigHosts.map((c) => {
                        const targetHint = `${c.user ? `${c.user}@` : ""}${c.hostName ?? ""}`;
                        return (
                          <option key={c.alias} value={`${SSH_CFG_PREFIX}${c.alias}`}>
                            {c.alias}{targetHint ? ` (${targetHint})` : ""}
                          </option>
                        );
                      })}
                    </optgroup>
                  )}
                  <option value="__new__">+ 手动新建 SSH 主机…</option>
                </Select>
              </div>

              {selectedSshConfigHost && (
                <div className="border-line bg-surface-2/60 space-y-1 rounded-md border px-2.5 py-2 text-[11px]">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11.5px]">
                    <span className="text-foreground font-medium">Host {selectedSshConfigHost.alias}</span>
                    {selectedSshConfigHost.hostName && (
                      <span className="text-muted-foreground">
                        {selectedSshConfigHost.user ? `${selectedSshConfigHost.user}@` : ""}
                        {selectedSshConfigHost.hostName}
                        {selectedSshConfigHost.port ? `:${selectedSshConfigHost.port}` : ""}
                      </span>
                    )}
                    {selectedSshConfigHost.proxyJump && (
                      <span className="text-muted-foreground">ProxyJump {selectedSshConfigHost.proxyJump}</span>
                    )}
                  </div>
                  <div className="text-muted-foreground">
                    直接复用 ~/.ssh/config 配置（连接参数、私钥与跳板机均由 ssh 自动解析）
                  </div>
                </div>
              )}

              {resolvedSshSelectValue === "__new__" && (
                <div className="space-y-2 pt-1">
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <FieldLabel>主机别名（选填）</FieldLabel>
                      <TextInput
                        value={newHostName}
                        onChange={(e) => setNewHostName(e.target.value)}
                        placeholder="留空则用环境代号"
                      />
                    </div>
                    <div>
                      <FieldLabel>Host / IP / SSH Alias</FieldLabel>
                      <TextInput
                        value={sshHost}
                        onChange={(e) => setSshHost(e.target.value)}
                        placeholder="10.0.1.25 或 ~/.ssh/config 别名"
                        required
                      />
                    </div>
                    <div>
                      <FieldLabel>用户名</FieldLabel>
                      <TextInput value={sshUser} onChange={(e) => setSshUser(e.target.value)} placeholder="ubuntu" />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <FieldLabel>端口</FieldLabel>
                        <TextInput value={sshPort} onChange={(e) => setSshPort(e.target.value)} placeholder="22" />
                      </div>
                      <div>
                        <FieldLabel>私钥</FieldLabel>
                        <TextInput value={identityFile} onChange={(e) => setIdentityFile(e.target.value)} placeholder="~/.ssh/id_ed25519" />
                      </div>
                    </div>
                  </div>
                  <FieldHint>可填 IP、域名或 ~/.ssh/config 中的 Host 别名（留空用户名/私钥则沿用 SSH config）</FieldHint>
                </div>
              )}
            </div>
          )}

          {isDocker && (
            <div className="border-line bg-surface/50 space-y-2 rounded-lg border p-3">
              <div>
                <FieldLabel>Docker 容器名称或 ID</FieldLabel>
                <TextInput
                  value={container}
                  onChange={(e) => setContainer(e.target.value)}
                  placeholder="my-dev-container"
                  required
                />
              </div>
            </div>
          )}

          {/* 折叠的高级选项 */}
          <details className="group border-line rounded-lg border px-3 py-2 text-xs">
            <summary className="text-muted-foreground hover:text-foreground flex cursor-pointer list-none items-center gap-1.5 font-medium select-none">
              <ChevronRightIcon className="size-3.5 transition-transform group-open:rotate-90" />
              高级选项（选填）
            </summary>
            <div className="mt-3 space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <FieldLabel>共享目录组 fsGroup</FieldLabel>
                  <TextInput
                    value={fsGroup}
                    onChange={(e) => setFsGroup(e.target.value)}
                    placeholder="如 local-repo（同组共享写锁）"
                  />
                </div>
                <div>
                  <FieldLabel>环境职责说明</FieldLabel>
                  <TextInput
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="供 Agent ask_peer 参考"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <FieldLabel>守护路径 daemonPath</FieldLabel>
                  <TextInput
                    value={daemonPath}
                    onChange={(e) => setDaemonPath(e.target.value)}
                    placeholder={isDocker ? "/opt/pi-gangway/pi-env" : "留空自动探测"}
                  />
                </div>
                <div>
                  <FieldLabel>附加 PATH binDir</FieldLabel>
                  <TextInput
                    value={binDir}
                    onChange={(e) => setBinDir(e.target.value)}
                    placeholder="/usr/local/bin"
                  />
                </div>
              </div>

              {isDocker && (
                <div>
                  <FieldLabel>容器内运行用户</FieldLabel>
                  <TextInput
                    value={containerUser}
                    onChange={(e) => setContainerUser(e.target.value)}
                    placeholder="例如 root 或 node"
                  />
                </div>
              )}

              <div>
                <div className="mb-1 flex items-center justify-between">
                  <FieldLabel className="mb-0">环境注入 shellEnv（每行 KEY=VALUE）</FieldLabel>
                  <label className="text-muted-foreground flex cursor-pointer items-center gap-1.5 text-[11px]">
                    <input
                      type="checkbox"
                      checked={noSystemGit}
                      onChange={(e) => setNoSystemGit(e.target.checked)}
                    />
                    忽略系统 Git 配置
                  </label>
                </div>
                <textarea
                  value={shellEnvText}
                  onChange={(e) => setShellEnvText(e.target.value)}
                  rows={2}
                  placeholder="NODE_ENV=development"
                  className="border-input text-foreground focus-visible:border-ring focus-visible:ring-ring/35 w-full rounded-md border bg-transparent px-2.5 py-1.5 font-mono text-xs outline-none focus-visible:ring-2 dark:bg-input/25"
                />
              </div>
            </div>
          </details>

          {statusMsg && <FieldHint className="text-brand">{statusMsg}</FieldHint>}

          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" onClick={() => setAddEnvOpen(false)}>取消</Button>
            <Button type="submit" variant="default" disabled={saving || !name.trim()}>
              {saving ? "处理中…" : isEdit ? "保存并探测" : "保存并连接"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
