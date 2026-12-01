/**
 * 会话级模型切换器（跨 Provider）。
 */
import { useMemo, useState } from "react";
import {
  BrainIcon, CheckIcon, ChevronDownIcon, CpuIcon, EyeIcon, KeyRoundIcon, LoaderIcon,
  RefreshCwIcon, TriangleAlertIcon,
} from "lucide-react";
import { api } from "@/api/client";
import type { EntryView, ModelInfo } from "@/api/types";
import { cn } from "@/lib/utils";
import { specCount } from "@/lib/format";
import { useApp } from "@/state/app-store";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";

export function deriveCurrentModel(
  entries: readonly EntryView[] | undefined,
  override: { provider: string; modelId: string } | undefined,
  agentModel: { provider?: string; modelId?: string } | undefined,
  fallback: { provider: string | null; modelId: string | null } | undefined,
): { provider?: string; modelId?: string } {
  if (override) return override;
  if (agentModel?.modelId) return agentModel;
  if (entries) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e.kind === "assistant" && e.model) {
        return { provider: e.provider, modelId: e.model };
      }
    }
  }
  return { provider: fallback?.provider ?? undefined, modelId: fallback?.modelId ?? undefined };
}

export function ModelSwitcher({
  conversationId,
  entries,
  agentModel,
  ghost = false,
}: {
  conversationId: number;
  entries: readonly EntryView[] | undefined;
  agentModel?: { provider?: string; modelId?: string };
  /** 放在输入框内部时用：无边框、向上弹出 */
  ghost?: boolean;
}) {
  const {
    models, modelsError, modelsLoadedAt, reloadModels, notify,
    modelOverrides, setModelOverride, openPicker,
  } = useApp();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const list: ModelInfo[] = models?.models ?? [];
  const current = useMemo(
    () => deriveCurrentModel(entries, modelOverrides[conversationId], agentModel, models?.defaultModel),
    [entries, modelOverrides, conversationId, agentModel, models?.defaultModel],
  );
  const currentInfo = list.find(
    (m) => m.id === current.modelId && (!current.provider || m.provider === current.provider),
  );

  const grouped = useMemo(() => {
    const map = new Map<string, ModelInfo[]>();
    for (const m of list) {
      const arr = map.get(m.provider) ?? [];
      arr.push(m);
      map.set(m.provider, arr);
    }
    return [...map.entries()];
  }, [list]);

  const pick = async (m: ModelInfo) => {
    if (m.id === current.modelId && m.provider === current.provider) {
      setOpen(false);
      return;
    }
    setBusy(`${m.provider}/${m.id}`);
    try {
      const res = await api.configure(conversationId, { provider: m.provider, modelId: m.id, setAsDefault: true });
      if (res.ok) {
        setModelOverride(conversationId, m.provider, m.id);
        notify({
          tone: "ok",
          title: `已切换到 ${m.provider}/${m.id}`,
          detail: "下一次生成生效",
        });
        setOpen(false);
      }
    } catch (e) {
      notify({
        tone: "bad",
        title: "切换模型失败",
        detail: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        className={cn(
          "group/model flex h-6 min-w-0 max-w-60 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11px] transition-colors",
          ghost
            ? "text-muted-foreground hover:bg-surface-3"
            : "border-line bg-surface-2/60 hover:border-brand/40 hover:bg-surface-2 border",
        )}
        title={
          currentInfo
            ? `${currentInfo.provider}/${currentInfo.id}\n上下文 ${specCount(currentInfo.contextWindow)} · 最大输出 ${specCount(currentInfo.maxTokens)}`
            : current.modelId
              ? `${current.provider ?? ""}/${current.modelId}`
              : "未登录模型（点击 /login）"
        }
        aria-label="切换模型"
      >
        <CpuIcon className="text-muted-foreground size-3 shrink-0" />
        <span className="text-foreground/85 min-w-0 truncate">
          {current.modelId
            ? `${current.provider ? `${current.provider}/` : ""}${current.modelId}`
            : (modelsError ? "模型目录不可用" : "未登录模型")}
        </span>
        <ChevronDownIcon
          className={cn(
            "text-muted-foreground/60 size-3 shrink-0 transition-transform duration-200",
            open && "rotate-180",
          )}
        />
      </PopoverTrigger>

      <PopoverContent align="start" side={ghost ? "top" : "bottom"} className="w-[24rem] p-0">
        <div className="border-line flex items-center gap-2 border-b px-2.5 py-1.5">
          <span className="text-muted-foreground text-[10px] font-semibold tracking-[0.14em] uppercase">
            模型（跨 Provider）
          </span>
          <span className="flex-1" />
          <button
            type="button"
            onClick={() => { setOpen(false); openPicker("login"); }}
            className="text-brand hover:bg-brand/10 flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px]"
          >
            <KeyRoundIcon className="size-2.5" />
            管理登录
          </button>
          <button
            type="button"
            onClick={reloadModels}
            title="重新拉取模型目录"
            aria-label="重新拉取模型目录"
            className="text-muted-foreground hover:bg-surface-3 hover:text-foreground flex size-5 items-center justify-center rounded transition-colors"
          >
            <RefreshCwIcon className="size-3" />
          </button>
        </div>

        {modelsError && (
          <p className="text-bad bg-bad/8 flex items-start gap-1.5 px-2.5 py-2 text-[11px] leading-snug">
            <TriangleAlertIcon className="mt-px size-3 shrink-0" />
            <span className="min-w-0 flex-1">{modelsError}</span>
          </p>
        )}

        {!modelsError && list.length === 0 && (
          <div className="flex flex-col items-center gap-2 px-3 py-4 text-center">
            <p className="text-muted-foreground text-[11px]">
              {modelsLoadedAt ? "还没有已登录的 Provider 模型" : "正在加载模型目录…"}
            </p>
            <button
              type="button"
              onClick={() => { setOpen(false); openPicker("login"); }}
              className="bg-brand text-primary-foreground rounded px-2.5 py-1 text-[11px] font-medium"
            >
              立即登录 Provider (/login)
            </button>
          </div>
        )}

        {grouped.length > 0 && (
          <div className="pg-scroll-y max-h-80 overflow-y-auto p-1">
            {grouped.map(([providerId, items]) => (
              <div key={providerId} className="mb-1.5 last:mb-0">
                <div className="text-muted-foreground/70 px-2 py-0.5 text-[9.5px] font-semibold tracking-wider uppercase">
                  {providerId} · {items.length}
                </div>
                <ul>
                  {items.map((m) => {
                    const isCurrent = m.id === current.modelId && m.provider === current.provider;
                    const isBusy = busy === `${m.provider}/${m.id}`;
                    return (
                      <li key={`${m.provider}:${m.id}`}>
                        <button
                          type="button"
                          onClick={() => pick(m)}
                          disabled={busy !== null}
                          className={cn(
                            "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors",
                            isCurrent ? "bg-brand/12" : "hover:bg-surface-2",
                          )}
                        >
                          <span className="mt-0.5 flex size-3 shrink-0 items-center justify-center">
                            {isBusy ? (
                              <LoaderIcon className="text-brand size-3 animate-spin" />
                            ) : isCurrent ? (
                              <CheckIcon className="text-brand size-3" />
                            ) : null}
                          </span>
                          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="flex items-center gap-1.5">
                              <span className={cn("truncate text-[11.5px] font-medium", isCurrent ? "text-brand" : "text-foreground/90")}>
                                {m.name}
                              </span>
                              {m.reasoning && <BrainIcon className="text-muted-foreground/70 size-2.5" />}
                              {m.vision && <EyeIcon className="text-muted-foreground/70 size-2.5" />}
                            </span>
                            <span className="text-muted-foreground/70 pg-num flex items-center gap-1.5 font-mono text-[10px]">
                              <span className="truncate">{m.id}</span>
                              <span className="opacity-40">·</span>
                              <span>{specCount(m.contextWindow)}</span>
                            </span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </div>
        )}

        <p className="text-muted-foreground/75 border-line bg-surface-2/60 border-t px-2.5 py-1.5 text-[10px] leading-snug">
          也可以在输入框直接敲 <code className="pg-num">/model</code> 或 <code className="pg-num">/login</code> 全键盘切换。
        </p>
      </PopoverContent>
    </Popover>
  );
}
