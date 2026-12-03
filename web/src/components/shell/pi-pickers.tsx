/**
 * 原生 Pi 风格全键盘模糊搜索 Picker：
 *   - LoginDialog     (/login)
 *   - ModelPickerDialog (/model)
 *   - ThinkingPickerDialog (/thinking)
 *   - ResumePickerDialog (/resume)
 */
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  BrainIcon, CheckIcon, CpuIcon, EyeIcon, KeyRoundIcon, LoaderIcon,
  LogOutIcon, RefreshCwIcon, SearchIcon, SparklesIcon,
} from "lucide-react";
import { api } from "@/api/client";
import { useWsChannel } from "@/api/ws";
import type { AuthEvent, AuthPrompt, ModelInfo, ProviderAuthView } from "@/api/types";
import { cn } from "@/lib/utils";
import { specCount } from "@/lib/format";
import { useApp } from "@/state/app-store";
import { useConversation } from "@/state/conv-store";
import { THINKING_LEVELS } from "@/chat/slash-commands";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { TextInput } from "@/components/ui/field";

function useScrollCursor(listRef: RefObject<HTMLUListElement | null>, cursor: number, open: boolean) {
  useEffect(() => {
    if (!open) return;
    const item = listRef.current?.children[cursor];
    if (item instanceof HTMLElement) item.scrollIntoView({ block: "nearest" });
  }, [listRef, cursor, open]);
}

// ── 1. /login：原生交互登录（支持第三方扩展与全部内置 Provider）────

interface LoginWsMsg {
  kind: "state" | "prompt" | "event" | "done" | "error" | "cancelled";
  prompt?: AuthPrompt;
  event?: AuthEvent;
  error?: string;
  pendingPrompt?: AuthPrompt | null;
  events?: AuthEvent[];
  status?: string;
}

export function LoginDialog() {
  const { activePicker, pickerLoginProvider, closePicker, models, reloadModels, reloadAll, notify } = useApp();
  const open = activePicker === "login";

  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);
  const [loginId, setLoginId] = useState<string | null>(null);
  const [activeProvider, setActiveProvider] = useState<ProviderAuthView | null>(null);
  const [prompt, setPrompt] = useState<AuthPrompt | null>(null);
  const [events, setEvents] = useState<AuthEvent[]>([]);
  const [inputVal, setInputVal] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const loginStream = useWsChannel<LoginWsMsg>(loginId ? `login:${loginId}` : null);

  const providers = useMemo(
    () => (models?.providers ?? []).filter((p) => p.canLogin || p.loggedIn),
    [models?.providers],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return providers;
    return providers.filter((p) =>
      p.id.toLowerCase().includes(q) ||
      p.name.toLowerCase().includes(q) ||
      (p.extension ?? "").toLowerCase().includes(q),
    );
  }, [providers, query]);
  useScrollCursor(listRef, cursor, open && !activeProvider);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setCursor(0);
    setLoginId(null);
    setActiveProvider(null);
    setPrompt(null);
    setEvents([]);
    setInputVal("");
    setErr(null);
    if (pickerLoginProvider) {
      const found = providers.find((p) => p.id.toLowerCase() === pickerLoginProvider.toLowerCase());
      if (found) void startLogin(found);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, pickerLoginProvider]);

  useEffect(() => {
    const msg = loginStream.data;
    if (!msg) return;
    if (msg.kind === "state") {
      setPrompt(msg.pendingPrompt ?? null);
      if (msg.events) setEvents(msg.events);
    } else if (msg.kind === "prompt" && msg.prompt) {
      setPrompt(msg.prompt);
      setInputVal("");
      setBusy(false);
    } else if (msg.kind === "event" && msg.event) {
      setEvents((prev) => [...prev, msg.event!]);
    } else if (msg.kind === "done") {
      setBusy(false);
      setPrompt(null);
      reloadModels();
      notify({
        tone: "ok",
        title: `${activeProvider?.name ?? "Provider"} 登录成功`,
        detail: "凭据已写入 ~/.pi/agent/auth.json，模型目录已刷新。",
      });
      setLoginId(null);
      setActiveProvider(null);
    } else if (msg.kind === "error") {
      setBusy(false);
      setErr(msg.error ?? "登录失败");
      setLoginId(null);
    } else if (msg.kind === "cancelled") {
      setBusy(false);
      setLoginId(null);
      setPrompt(null);
    }
  }, [loginStream.data, activeProvider, notify, reloadModels]);

  async function startLogin(p: ProviderAuthView) {
    setErr(null);
    setEvents([]);
    setPrompt(null);
    setActiveProvider(p);
    setBusy(true);
    try {
      const authType = p.authTypes.includes("oauth") ? "oauth" : "api_key";
      const res = await api.loginStart(p.id, authType);
      setLoginId(res.loginId);
      if (res.pendingPrompt) setPrompt(res.pendingPrompt);
      if (res.events?.length) setEvents(res.events);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setActiveProvider(null);
    } finally {
      setBusy(false);
    }
  }

  async function submitPrompt(val?: string) {
    if (!loginId) return;
    const v = val ?? inputVal;
    setBusy(true);
    setErr(null);
    try {
      await api.loginReply(loginId, v);
      setPrompt(null);
      setInputVal("");
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  async function doLogout(p: ProviderAuthView) {
    setErr(null);
    try {
      await api.logout(p.id);
      reloadModels();
      notify({ tone: "ok", title: `已退出 ${p.name} 登录` });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) { if (loginId) void api.loginCancel(loginId); closePicker(); } }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRoundIcon className="text-brand size-4" />
            {activeProvider ? `登录 ${activeProvider.name}` : "Provider 登录管理 (/login)"}
          </DialogTitle>
          <DialogDescription className="text-[11.5px]">
            凭据与原生 <code className="pg-num">pi</code> CLI 共享 <code className="pg-num">~/.pi/agent/auth.json</code>。
          </DialogDescription>
        </DialogHeader>

        {err && (
          <p className="text-bad bg-bad/8 border-bad/25 rounded border px-2.5 py-1.5 text-[11px]">{err}</p>
        )}

        {!activeProvider ? (
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-1.5">
              <div className="relative flex-1">
                <SearchIcon className="text-muted-foreground/60 absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2" />
                <TextInput
                  autoFocus
                  value={query}
                  onChange={(e) => { setQuery(e.target.value); setCursor(0); }}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowDown") { e.preventDefault(); setCursor((c) => Math.min(filtered.length - 1, c + 1)); }
                    else if (e.key === "ArrowUp") { e.preventDefault(); setCursor((c) => Math.max(0, c - 1)); }
                    else if (e.key === "Enter" && filtered[cursor]?.canLogin) {
                      e.preventDefault();
                      void startLogin(filtered[cursor]);
                    }
                  }}
                  placeholder="搜索 provider（如 anthropic, openai…）"
                  className="pl-8 text-[12px]"
                />
              </div>
              <Button variant="outline" size="sm" onClick={() => void reloadAll()} title="热重载本地扩展">
                <RefreshCwIcon className="size-3.5" />
              </Button>
            </div>

            <ul ref={listRef} className="border-line pg-scroll-y divide-line max-h-72 divide-y overflow-y-auto rounded-md border">
              {filtered.map((p, idx) => (
                <li
                  key={p.id}
                  className={cn(
                    "flex items-center gap-2 px-3 py-2 text-[11.5px]",
                    idx === cursor ? "bg-surface-2" : "hover:bg-surface-2/60",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => p.canLogin && void startLogin(p)}
                    disabled={!p.canLogin}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    <span className="text-foreground/90 font-medium">{p.name}</span>
                    <span className="text-muted-foreground/65 pg-num font-mono text-[10.5px]">{p.id}</span>
                    {p.extension && (
                      <span className="bg-brand/12 text-brand rounded px-1.5 py-px text-[9.5px]">
                        扩展 {p.extension}
                      </span>
                    )}
                    {p.loggedIn && (
                      <span className="text-ok bg-ok/12 ml-auto rounded px-1.5 py-px text-[9.5px] font-medium">
                        已登录 · {p.modelCount} 模型
                      </span>
                    )}
                  </button>
                  {p.loggedIn && (
                    <button
                      type="button"
                      onClick={() => void doLogout(p)}
                      title="退出登录"
                      className="text-muted-foreground hover:text-bad rounded p-1 transition-colors"
                    >
                      <LogOutIcon className="size-3.5" />
                    </button>
                  )}
                </li>
              ))}
              {filtered.length === 0 && (
                <li className="text-muted-foreground px-3 py-4 text-center text-[11px]">没有匹配的 Provider</li>
              )}
            </ul>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {events.map((ev, i) => (
              <div key={i} className="border-line bg-surface-2/60 rounded-md border p-2.5 text-[11.5px]">
                {ev.type === "auth_url" ? (
                  <div className="flex flex-col gap-1">
                    <span className="text-muted-foreground">{ev.instructions ?? "请打开链接完成授权："}</span>
                    <a href={ev.url} target="_blank" rel="noreferrer" className="text-brand break-all underline">
                      {ev.url}
                    </a>
                  </div>
                ) : ev.type === "device_code" ? (
                  <div className="flex flex-col gap-1">
                    <span>打开 <a href={ev.verificationUri} target="_blank" rel="noreferrer" className="text-brand underline">{ev.verificationUri}</a></span>
                    <span className="pg-num font-mono text-[15px] font-bold tracking-wider">{ev.userCode}</span>
                  </div>
                ) : (
                  <span className="text-foreground/85">{ev.message}</span>
                )}
              </div>
            ))}

            {prompt ? (
              prompt.type === "select" && prompt.options ? (
                <div className="flex flex-col gap-1.5">
                  <p className="text-[12px] font-medium">{prompt.message}</p>
                  {prompt.options.map((opt) => (
                    <Button key={opt.id} variant="outline" size="sm" onClick={() => void submitPrompt(opt.id)} className="justify-start">
                      {opt.label}
                      {opt.description && <span className="text-muted-foreground ml-2 text-[10.5px]">{opt.description}</span>}
                    </Button>
                  ))}
                </div>
              ) : (
                <form
                  className="flex flex-col gap-2"
                  onSubmit={(e) => { e.preventDefault(); void submitPrompt(); }}
                >
                  <label className="text-[12px] font-medium">{prompt.message}</label>
                  <TextInput
                    autoFocus
                    type={prompt.type === "secret" ? "password" : "text"}
                    value={inputVal}
                    onChange={(e) => setInputVal(e.target.value)}
                    placeholder={prompt.placeholder ?? ""}
                    className="pg-num font-mono"
                  />
                  <div className="flex justify-end gap-2">
                    <Button type="button" variant="ghost" size="sm" onClick={() => { if (loginId) void api.loginCancel(loginId); setActiveProvider(null); setLoginId(null); }}>
                      取消
                    </Button>
                    <Button type="submit" size="sm" disabled={busy || !inputVal.trim()} className="bg-brand text-primary-foreground">
                      {busy ? <LoaderIcon className="size-3.5 animate-spin" /> : "确认登录"}
                    </Button>
                  </div>
                </form>
              )
            ) : (
              <div className="text-muted-foreground flex items-center gap-2 py-3 text-[11.5px]">
                <LoaderIcon className="size-4 animate-spin" />
                正在进行认证流程…
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

// ── 2. /model：跨 Provider 模糊搜索切换器 ─────────────────────────────────

export function ModelPickerDialog() {
  const { activePicker, closePicker, openPicker, activeConvId, models, setModelOverride, notify } = useApp();
  const open = activePicker === "model";
  const snap = useConversation(activeConvId);

  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);
  const [busy, setBusy] = useState(false);

  const list = models?.models ?? [];
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter((m) =>
      `${m.provider}/${m.id}`.toLowerCase().includes(q) ||
      m.name.toLowerCase().includes(q),
    );
  }, [list, query]);
  useScrollCursor(listRef, cursor, open);

  useEffect(() => {
    if (open) { setQuery(""); setCursor(0); }
  }, [open]);

  const currentProvider = snap.data?.agent?.model?.provider ?? models?.defaultModel?.provider;
  const currentModelId = snap.data?.agent?.model?.modelId ?? models?.defaultModel?.modelId;

  async function pick(m: ModelInfo) {
    if (!activeConvId || busy) return;
    setBusy(true);
    try {
      const res = await api.configure(activeConvId, { provider: m.provider, modelId: m.id, setAsDefault: true });
      if (res.ok) {
        setModelOverride(activeConvId, m.provider, m.id);
        notify({ tone: "ok", title: `已切换到 ${m.provider}/${m.id}`, detail: "下一次生成生效" });
        closePicker();
      }
    } catch (e) {
      notify({ tone: "bad", title: "切换模型失败", detail: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) closePicker(); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <CpuIcon className="text-brand size-4" />
            选择模型 (/model)
          </DialogTitle>
          <DialogDescription className="text-[11.5px]">
            列出全部已登录 Provider 的可用模型。
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-1.5">
            <div className="relative flex-1">
              <SearchIcon className="text-muted-foreground/60 absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2" />
              <TextInput
                autoFocus
                value={query}
                onChange={(e) => { setQuery(e.target.value); setCursor(0); }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") { e.preventDefault(); setCursor((c) => Math.min(filtered.length - 1, c + 1)); }
                  else if (e.key === "ArrowUp") { e.preventDefault(); setCursor((c) => Math.max(0, c - 1)); }
                  else if (e.key === "Enter" && filtered[cursor]) { e.preventDefault(); void pick(filtered[cursor]); }
                }}
                placeholder="模糊搜索 provider/modelId…"
                className="pl-8 text-[12px]"
              />
            </div>
            <Button variant="outline" size="sm" onClick={() => openPicker("login")}>
              /login
            </Button>
          </div>

          <ul ref={listRef} className="border-line pg-scroll-y divide-line max-h-80 divide-y overflow-y-auto rounded-md border">
            {filtered.map((m, idx) => {
              const active = m.provider === currentProvider && m.id === currentModelId;
              return (
                <li key={`${m.provider}/${m.id}`}>
                  <button
                    type="button"
                    onClick={() => void pick(m)}
                    className={cn(
                      "flex w-full items-center gap-2 px-3 py-2 text-left text-[11.5px] transition-colors",
                      idx === cursor ? "bg-surface-2" : "hover:bg-surface-2/60",
                    )}
                  >
                    <span className="flex size-3.5 shrink-0 items-center justify-center">
                      {active && <CheckIcon className="text-brand size-3.5" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="text-muted-foreground/75 pg-num font-mono text-[10px]">{m.provider}/</span>
                        <span className={cn("font-mono font-medium", active ? "text-brand" : "text-foreground/90")}>{m.id}</span>
                        {m.reasoning && <BrainIcon className="text-muted-foreground/70 size-3" />}
                        {m.vision && <EyeIcon className="text-muted-foreground/70 size-3" />}
                      </span>
                    </span>
                    <span className="text-muted-foreground/60 pg-num shrink-0 text-[10px]">
                      {specCount(m.contextWindow)}
                    </span>
                  </button>
                </li>
              );
            })}
            {filtered.length === 0 && (
              <li className="text-muted-foreground px-3 py-5 text-center text-[11px]">
                {list.length === 0 ? "还没有已登录模型，点右上角 /login 登录一个 Provider。" : "没有匹配的模型"}
              </li>
            )}
          </ul>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ── 3. /thinking：按当前模型真实能力列出档位 ──────────────────────────────

export function ThinkingPickerDialog() {
  const { activePicker, closePicker, activeConvId, models, thinkingOverrides, setThinkingOverride, notify } = useApp();
  const open = activePicker === "thinking";
  const snap = useConversation(activeConvId);

  const curModelId = snap.data?.agent?.model?.modelId;
  const curProvider = snap.data?.agent?.model?.provider;
  const info = (models?.models ?? []).find((m) => m.id === curModelId && (!curProvider || m.provider === curProvider));
  const levels = info?.supportedThinkingLevels?.length ? info.supportedThinkingLevels : [...THINKING_LEVELS];
  const current = (activeConvId !== null ? thinkingOverrides[activeConvId] : undefined) ?? snap.data?.agent?.thinkingLevel ?? "medium";
  const [cursor, setCursor] = useState(0);

  useEffect(() => {
    if (open) {
      const idx = levels.indexOf(current);
      setCursor(idx >= 0 ? idx : 0);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  async function choose(lv: string) {
    if (!activeConvId) return;
    await api.configure(activeConvId, { thinkingLevel: lv });
    setThinkingOverride(activeConvId, lv);
    notify({ tone: "ok", title: `思考级别已设为 ${lv}` });
    closePicker();
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) closePicker(); }}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <SparklesIcon className="text-brand size-4" />
            思考强度 (/thinking)
          </DialogTitle>
          <DialogDescription className="text-[11.5px]">
            {info ? `当前模型 ${info.provider}/${info.id} 支持以下档位` : "选择当前会话的思考深度"}
          </DialogDescription>
        </DialogHeader>
        <ul
          tabIndex={0}
          autoFocus
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") { e.preventDefault(); setCursor((c) => Math.min(levels.length - 1, c + 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setCursor((c) => Math.max(0, c - 1)); }
            else if (e.key === "Enter" && levels[cursor]) { e.preventDefault(); void choose(levels[cursor]); }
          }}
          className="border-line divide-line divide-y rounded-md border outline-none"
        >
          {levels.map((lv, idx) => (
            <li key={lv}>
              <button
                type="button"
                onClick={() => void choose(lv)}
                className={cn(
                  "flex w-full items-center gap-2 px-3 py-2 text-left text-[12px]",
                  idx === cursor ? "bg-surface-2" : "hover:bg-surface-2/60",
                )}
              >
                <span className="flex size-3.5 items-center justify-center">
                  {lv === current && <CheckIcon className="text-brand size-3.5" />}
                </span>
                <span className={cn("font-mono", lv === current && "text-brand font-semibold")}>{lv}</span>
              </button>
            </li>
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  );
}

// ── 4. /resume：历史会话搜索切换 ─────────────────────────────────────────

export function ResumePickerDialog() {
  const { activePicker, closePicker, conversations, openConversation, envLabel } = useApp();
  const open = activePicker === "resume";
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);

  const sorted = useMemo(
    () => [...conversations].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)),
    [conversations],
  );
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sorted;
    return sorted.filter((c) =>
      `#${c.conversationId}`.includes(q) ||
      c.env.toLowerCase().includes(q) ||
      (c.title ?? "").toLowerCase().includes(q) ||
      (c.cwd ?? "").toLowerCase().includes(q),
    );
  }, [sorted, query]);
  useScrollCursor(listRef, cursor, open);

  useEffect(() => {
    if (open) { setQuery(""); setCursor(0); }
  }, [open]);

  function openTarget(c: (typeof filtered)[number], split = false) {
    openConversation({
      conversationId: c.conversationId,
      env: c.env,
      title: c.title ?? envLabel(c.env),
      cwd: c.cwd,
    }, { split });
    closePicker();
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) closePicker(); }}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>切换 / 恢复会话 (/resume)</DialogTitle>
          <DialogDescription className="text-[11.5px]">
            Enter 打开为主会话，右侧按钮可在分屏中并排打开。
          </DialogDescription>
        </DialogHeader>
        <TextInput
          autoFocus
          value={query}
          onChange={(e) => { setQuery(e.target.value); setCursor(0); }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") { e.preventDefault(); setCursor((c) => Math.min(filtered.length - 1, c + 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setCursor((c) => Math.max(0, c - 1)); }
            else if (e.key === "Enter" && filtered[cursor]) { e.preventDefault(); openTarget(filtered[cursor]); }
          }}
          placeholder="搜索会话 #id、环境名、标题或目录…"
          className="text-[12px]"
        />
        <ul ref={listRef} className="border-line pg-scroll-y divide-line max-h-72 divide-y overflow-y-auto rounded-md border">
          {filtered.map((c, idx) => (
            <li
              key={c.conversationId}
              className={cn(
                "flex items-center gap-2 px-3 py-2 text-[11.5px]",
                idx === cursor ? "bg-surface-2" : "hover:bg-surface-2/60",
              )}
            >
              <button type="button" onClick={() => openTarget(c)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
                <span className="pg-num text-muted-foreground/65">#{c.conversationId}</span>
                <span className="text-foreground/90 min-w-0 flex-1 truncate font-medium">{c.title || envLabel(c.env)}</span>
                <span className="text-muted-foreground pg-num shrink-0 text-[10.5px]">{envLabel(c.env)}</span>
              </button>
              <button
                type="button"
                onClick={() => openTarget(c, true)}
                className="border-line text-muted-foreground hover:text-brand shrink-0 rounded border px-1.5 py-0.5 text-[10px]"
              >
                分屏
              </button>
            </li>
          ))}
          {filtered.length === 0 && (
            <li className="text-muted-foreground px-3 py-4 text-center text-[11px]">没有匹配会话</li>
          )}
        </ul>
      </DialogContent>
    </Dialog>
  );
}
