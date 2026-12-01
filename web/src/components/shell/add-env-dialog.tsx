import { useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2Icon, ChevronRightIcon, CircleAlertIcon, InfoIcon, Laptop2Icon, LoaderIcon, ServerIcon, TerminalIcon } from "lucide-react";
import { api } from "@/api/client";
import type { EnvKind, EnvironmentConfig, HostConfig, SshConfigHost } from "@/api/types";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { FieldLabel, Select, TextInput } from "@/components/ui/field";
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
  { kind: "local-host", title: "本机", subtitle: "直接在这台机器上运行 agent", icon: Laptop2Icon },
  { kind: "ssh-host", title: "远端主机", subtitle: "通过 SSH 连接，agent 的工具在那台机器上执行", icon: ServerIcon },
  { kind: "ssh-docker", title: "远端容器", subtitle: "SSH 到主机后进入 Docker 容器执行", icon: TerminalIcon },
];

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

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

  // 容器名校验：失焦时真的去主机上 docker ps 看一眼
  const [containerCheck, setContainerCheck] = useState<{ state: "checking" | "ok" | "missing" | "error"; detail?: string } | null>(null);
  const probeContainer = async () => {
    const name = container.trim();
    if (!isDocker || !name) { setContainerCheck(null); return; }
    // 只对已保存的主机探测；sshconfig 别名 / 手动填写的主机要等保存后才能连
    if (hostChoice === "__new__" || hostChoice.startsWith(SSH_CFG_PREFIX) || hostChoice === "local") {
      setContainerCheck(null);
      return;
    }
    setContainerCheck({ state: "checking" });
    try {
      const res = await api.listContainers(hostChoice);
      const hit = res.containers.find((c) => c.name === name || c.id === name || c.id.startsWith(name));
      setContainerCheck(hit
        ? { state: "ok", detail: `${hit.name} · ${hit.status}` }
        : { state: "missing", detail: res.containers.map((c) => c.name).slice(0, 6).join(" / ") });
    } catch (e) {
      setContainerCheck({ state: "error", detail: e instanceof Error ? e.message : String(e) });
    }
  };
  useEffect(() => { setContainerCheck(null); }, [container, hostChoice, shape]);

  const sshHosts = useMemo(() => hostRows.filter((h) => h.type === "ssh"), [hostRows]);
  const isSsh = shape === "ssh-host" || shape === "ssh-docker";
  const isDocker = shape === "ssh-docker";
  const nameValid = NAME_RE.test(name.trim());
  const canSubmit = nameValid && (!isDocker || Boolean(container.trim())) && (isSsh ? Boolean(hostChoice) : true);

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
      setShape("local-host");
      setHostChoice("local");
    } else if (initHost?.type === "ssh") {
      setShape("ssh-docker");
      setHostChoice(initHost.name);
    } else {
      setShape("local-host");
      setHostChoice("local");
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

  const resolvedSshSelectValue =
    isSsh &&
    (hostChoice === "__new__" ||
      hostChoice.startsWith(SSH_CFG_PREFIX) ||
      sshHosts.some((h) => h.name === hostChoice))
      ? hostChoice
      : "__new__";

  const selectShape = (nextShape: EnvKind) => {
    setShape(nextShape);
    if (nextShape === "local-host") {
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
      <DialogContent className="flex max-h-[88vh] w-[560px] max-w-[calc(100vw-2rem)] flex-col gap-0 p-0 sm:max-w-[560px]">
        <DialogHeader className="border-line border-b px-5 py-3 text-left">
          <DialogTitle className="text-[15px] font-semibold">
            {isEdit ? `编辑环境 · ${editEnvTarget?.name}` : "添加环境"}
          </DialogTitle>
        </DialogHeader>

        {error && (
          <div className="border-bad/35 bg-bad/10 text-bad mx-5 mt-3 flex items-start gap-1.5 rounded-md border px-2.5 py-2 text-xs break-words">
            <CircleAlertIcon className="mt-px size-3.5 shrink-0" />
            <span className="min-w-0">{error}</span>
          </div>
        )}
        {!localOnly && (
          <div className="border-warn/40 bg-warn/10 text-warn mx-5 mt-3 rounded-md border px-2.5 py-2 text-xs">
            服务不是以本机回环地址启动，写配置可能被安全策略拒绝。
          </div>
        )}

        <form onSubmit={saveForm} className="flex min-h-0 flex-1 flex-col">
          <div className="pg-scroll-y min-h-0 flex-1 space-y-4 px-5 py-4">
            {!isEdit && (
              <div>
                <div className="border-line-strong grid grid-cols-3 overflow-hidden rounded-lg border">
                  {SHAPES.map((sh) => {
                    const Icon = sh.icon;
                    const active = shape === sh.kind;
                    return (
                      <button
                        type="button"
                        key={sh.kind}
                        onClick={() => selectShape(sh.kind)}
                        aria-pressed={active}
                        className={cn(
                          "flex h-9 items-center justify-center gap-1.5 text-[12px] transition-colors",
                          active ? "bg-surface-3 text-foreground" : "text-muted-foreground hover:bg-surface-2 hover:text-foreground",
                        )}
                      >
                        <Icon className="size-3.5" />
                        {sh.title}
                      </button>
                    );
                  })}
                </div>
                <p className="text-muted-foreground mt-1.5 text-[12px]">{SHAPES.find((sh) => sh.kind === shape)?.subtitle}</p>
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <FieldLabel className="mb-1">环境代号</FieldLabel>
                <TextInput
                  value={name}
                  onChange={(e) => setName(e.target.value.toLowerCase())}
                  onBlur={() => setName((n) => sanitizeId(n))}
                  placeholder="api-box"
                  disabled={isEdit}
                  autoFocus={!isEdit}
                  aria-invalid={name.length > 0 && !nameValid}
                />
                {name.length > 0 && !nameValid && (
                  <p className="text-bad mt-1 text-[11px]">仅限小写字母、数字、- 和 _，以字母或数字开头，最多 32 位</p>
                )}
              </div>
              <div>
                <FieldLabel className="mb-1">工作目录 <span className="text-muted-foreground/60 font-normal">选填</span></FieldLabel>
                <TextInput value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder="/workspace/app" className="pg-num font-mono" />
              </div>
            </div>

            {isSsh && (
              <div className="space-y-2">
                <FieldLabel className="mb-1 flex items-center gap-1">
                  SSH 主机
                  <span title="首次连接时会扫描并确认主机指纹，然后自动探测连通性" className="text-muted-foreground/60 inline-flex">
                    <InfoIcon className="size-3" />
                  </span>
                </FieldLabel>
                <Select
                  value={resolvedSshSelectValue}
                  onChange={(e) => handleHostChoiceChange(e.target.value)}
                >
                  {sshHosts.length > 0 && (
                    <optgroup label="已保存的主机">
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
                  <option value="__new__">其他主机…</option>
                </Select>

                {selectedSshConfigHost && (
                  <p className="text-muted-foreground pg-num truncate text-[11px]" title="连接参数、私钥与跳板机由 ssh 自动解析">
                    {selectedSshConfigHost.user ? `${selectedSshConfigHost.user}@` : ""}{selectedSshConfigHost.hostName ?? selectedSshConfigHost.alias}
                    {selectedSshConfigHost.port ? `:${selectedSshConfigHost.port}` : ""}
                    {selectedSshConfigHost.proxyJump ? ` · ProxyJump ${selectedSshConfigHost.proxyJump}` : ""}
                  </p>
                )}

                {resolvedSshSelectValue === "__new__" && (
                  <div className="grid grid-cols-2 gap-2">
                    <div className="col-span-2">
                      <TextInput
                        value={sshHost}
                        onChange={(e) => setSshHost(e.target.value)}
                        placeholder="主机地址 / IP / ssh 别名"
                        aria-label="主机地址"
                        required
                      />
                    </div>
                    <TextInput value={sshUser} onChange={(e) => setSshUser(e.target.value)} placeholder="用户名（选填）" aria-label="用户名" />
                    <TextInput value={sshPort} onChange={(e) => setSshPort(e.target.value)} placeholder="端口（默认 22）" aria-label="端口" />
                    <TextInput
                      value={newHostName}
                      onChange={(e) => setNewHostName(e.target.value)}
                      placeholder="主机别名（选填，留空用环境代号）"
                      aria-label="主机别名"
                      className="col-span-2"
                    />
                  </div>
                )}
              </div>
            )}

            {isDocker && (
              <div>
                <FieldLabel className="mb-1">容器</FieldLabel>
                <div className="relative">
                  <TextInput
                    value={container}
                    onChange={(e) => setContainer(e.target.value)}
                    onBlur={() => void probeContainer()}
                    placeholder="my-dev-container"
                    className="pg-num pr-8 font-mono"
                    aria-invalid={containerCheck?.state === "missing"}
                  />
                  <span className="absolute top-1/2 right-2.5 -translate-y-1/2">
                    {containerCheck?.state === "checking" && <LoaderIcon className="text-muted-foreground size-3.5 animate-spin" />}
                    {containerCheck?.state === "ok" && <CheckCircle2Icon className="text-ok size-3.5" />}
                    {containerCheck?.state === "missing" && <CircleAlertIcon className="text-bad size-3.5" />}
                  </span>
                </div>
                {containerCheck && containerCheck.state !== "checking" && (
                  <p
                    className={cn("mt-1 text-[11px]", containerCheck.state === "ok" ? "text-ok" : containerCheck.state === "missing" ? "text-bad" : "text-muted-foreground")}
                    title={containerCheck.detail}
                  >
                    {containerCheck.state === "ok" && `已找到 · ${containerCheck.detail}`}
                    {containerCheck.state === "missing" && `主机上没有这个容器${containerCheck.detail ? `，现有：${containerCheck.detail}` : ""}`}
                    {containerCheck.state === "error" && `无法列出容器：${containerCheck.detail}`}
                  </p>
                )}
              </div>
            )}

            <details className="group border-line rounded-lg border px-3 py-2">
              <summary className="text-muted-foreground hover:text-foreground flex cursor-pointer list-none items-center gap-1.5 text-[12px] font-medium select-none">
                <ChevronRightIcon className="size-3.5 transition-transform group-open:rotate-90" />
                高级选项
              </summary>
              <div className="mt-3 grid grid-cols-2 gap-x-3 gap-y-3">
                {isDocker && (
                  <div>
                    <FieldLabel className="mb-1">容器内运行用户</FieldLabel>
                    <TextInput value={containerUser} onChange={(e) => setContainerUser(e.target.value)} placeholder="root" />
                  </div>
                )}
                <div>
                  <FieldLabel className="mb-1">环境说明</FieldLabel>
                  <TextInput value={description} onChange={(e) => setDescription(e.target.value)} placeholder="供 ask_peer 参考" />
                </div>
                <div>
                  <FieldLabel className="mb-1">共享目录组</FieldLabel>
                  <TextInput value={fsGroup} onChange={(e) => setFsGroup(e.target.value)} placeholder="同组环境共享写锁" />
                </div>
                <div>
                  <FieldLabel className="mb-1">守护进程路径</FieldLabel>
                  <TextInput value={daemonPath} onChange={(e) => setDaemonPath(e.target.value)} placeholder={isDocker ? "/opt/pi-gangway/pi-env" : "自动探测"} className="pg-num font-mono" />
                </div>
                <div>
                  <FieldLabel className="mb-1">附加 PATH</FieldLabel>
                  <TextInput value={binDir} onChange={(e) => setBinDir(e.target.value)} placeholder="/usr/local/bin" className="pg-num font-mono" />
                </div>
                {isSsh && resolvedSshSelectValue === "__new__" && (
                  <div>
                    <FieldLabel className="mb-1">私钥</FieldLabel>
                    <TextInput value={identityFile} onChange={(e) => setIdentityFile(e.target.value)} placeholder="~/.ssh/id_ed25519" className="pg-num font-mono" />
                  </div>
                )}
                <div className="col-span-2">
                  <div className="mb-1 flex items-center justify-between">
                    <FieldLabel className="mb-0">环境变量 <span className="text-muted-foreground/60 font-normal">每行 KEY=VALUE</span></FieldLabel>
                    <label className="text-muted-foreground flex cursor-pointer items-center gap-1.5 text-[11px]">
                      <input type="checkbox" checked={noSystemGit} onChange={(e) => setNoSystemGit(e.target.checked)} />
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
          </div>

          <div className="border-line flex h-13 shrink-0 items-center gap-3 border-t px-5">
            {statusMsg && (
              <span className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-[11px]">
                <LoaderIcon className="size-3 animate-spin" />
                <span className="truncate">{statusMsg}</span>
              </span>
            )}
            <span className="flex-1" />
            <Button type="button" variant="ghost" size="sm" onClick={() => setAddEnvOpen(false)} disabled={saving}>取消</Button>
            <Button type="submit" size="sm" disabled={saving || !canSubmit}>
              {saving ? "处理中…" : isEdit ? "保存" : "创建环境"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
