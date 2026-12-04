/**
 * ═══════════════════════════════════════════════════════════════════════════
 *  防腐层（Anti-Corruption Layer）
 *
 *  🔴 全项目【唯一】允许解构 pi-durable / pi-ai 原始记录形状的文件。
 *     CLI、WebSocket/HTTP 服务、GUI 一律只消费这里导出的 DTO。
 * ═══════════════════════════════════════════════════════════════════════════
 */

const KIND_MAP = {
  "pi.user": "user",
  "pi.assistant": "assistant",
  "pi.tool-result": "toolResult",
  "pi.system": "system",
  "pi.reset": "reset",
  "pi.compaction": "compaction",
  "foreman.exec": "exec",
  "foreman.intercom": "intercom",
  "foreman.intercom.note": "intercom",
};

export function entryKind(rawKind) {
  return KIND_MAP[rawKind] ?? "other";
}

export function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p) => p && p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
}

function messageTime(msg) {
  return typeof msg?.timestamp === "number" ? msg.timestamp : undefined;
}

export function extractDiff(details) {
  if (!details || typeof details !== "object") return undefined;
  const { diff, patch, firstChangedLine } = details;
  if (typeof diff !== "string" && typeof patch !== "string") return undefined;
  return {
    text: typeof diff === "string" ? diff : "",
    patch: typeof patch === "string" ? patch : "",
    firstChangedLine: typeof firstChangedLine === "number" ? firstChangedLine : undefined,
    lineCount: typeof diff === "string" ? diff.split("\n").length : 0,
  };
}

export function projectEntry(entry) {
  if (!entry || typeof entry !== "object") return undefined;
  const kind = entryKind(entry.kind);
  const messages = Array.isArray(entry.model) ? entry.model : [];
  const first = messages[0];

  const view = {
    id: id(entry.id),
    kind,
    rawKind: entry.kind,
    conversationId: id(entry.conversationId),
    at: messageTime(first),
    taskId: id(entry.byTaskId),
  };

  if (kind === "user") {
    view.text = contentText(first?.content);
    return view;
  }

  if (kind === "assistant") {
    const parts = Array.isArray(first?.content) ? first.content : [];
    view.text = parts.filter((p) => p?.type === "text").map((p) => p.text).join("");
    const thinking = parts.filter((p) => p?.type === "thinking").map((p) => p.thinking ?? "").join("");
    if (thinking) view.thinking = thinking;
    const calls = parts.filter((p) => p?.type === "toolCall");
    if (calls.length) view.toolCalls = calls.map(projectToolCall);
    if (first) {
      view.stopReason = first.stopReason;
      view.errorMessage = first.errorMessage;
      view.durationMs = first.durationMs;
      view.model = first.model;
      view.provider = first.provider;
      if (first.usage) view.usage = projectUsage(first.usage);
    }
    return view;
  }

  if (kind === "toolResult") {
    view.toolResult = projectToolResult(first);
    return view;
  }

  if (kind === "compaction" || kind === "reset" || kind === "system") {
    view.text = contentText(first?.content) || (entry.data && typeof entry.data === "object"
      ? String(entry.data.reason ?? entry.data.summary ?? "")
      : "");
    view.data = entry.data;
    return view;
  }

  if (kind === "exec") {
    view.at = typeof entry.data?.at === "number" ? entry.data.at : messageTime(first);
    view.data = entry.data;
    view.text = contentText(first?.content);
    return view;
  }

  if (kind === "intercom") {
    view.at = typeof entry.data?.sentAt === "number" ? entry.data.sentAt : messageTime(first);
    view.data = entry.data;
    view.text = typeof entry.data?.body === "string" ? entry.data.body : contentText(first?.content);
    return view;
  }

  view.data = entry.data;
  view.text = contentText(first?.content);
  return view;
}

export function projectToolCall(call) {
  if (!call) return undefined;
  return {
    id: call.id,
    name: call.name,
    args: call.arguments ?? {},
    ...(call.argumentsError ? { argsError: call.argumentsError } : {}),
    ...(call.namespace ? { namespace: call.namespace } : {}),
  };
}

export function projectToolResult(msg) {
  if (!msg || msg.role !== "toolResult") return undefined;
  return {
    callId: msg.toolCallId,
    name: msg.toolName,
    isError: Boolean(msg.isError),
    text: contentText(msg.content),
    durationMs: msg.durationMs,
    diff: extractDiff(msg.details),
    details: msg.details,
  };
}

/**
 * 当前 run 正在处理的最后一个 submission 的 id（pi.live.run.inputs 的末尾），没有进行中的 run 时为 null。
 * 工具在执行中调用它即可把 plan / decision 归属到本轮输入。
 */
export function activeSubmissionId(liveDoc) {
  const inputs = liveDoc?.run?.inputs;
  if (!Array.isArray(inputs) || inputs.length === 0) return null;
  const last = inputs.at(-1);
  const n = id(last);
  return Number.isFinite(n) ? n : null;
}

export function entryToText(entry) {
  const msgs = Array.isArray(entry?.model) ? entry.model : [];
  return msgs.map((m) => contentText(m?.content)).filter(Boolean).join("\n").trim();
}

export function projectWake(wake) {
  if (!wake || typeof wake !== "object") return undefined;
  switch (wake.reason) {
    case "signal": return { reason: "signal", signal: wake.signal, key: wake.key };
    case "tasks": return { reason: "tasks", ended: (wake.ended ?? []).map(id) };
    case "time": return { reason: "time" };
    case "expired": return { reason: "expired" };
    default: return { reason: String(wake.reason) };
  }
}

export function isWakeExpired(wake) {
  const w = projectWake(wake);
  return w?.reason === "expired" || w?.reason === "time";
}

export function projectEntries(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.map(projectEntry).filter(Boolean).sort((a, b) => a.id - b.id);
}

export function projectLive(live) {
  if (!live || typeof live !== "object") return { running: false, tools: [], nestedTools: [], compactions: [] };

  const tools = Array.isArray(live.tools) ? live.tools.map(projectToolSlot) : [];
  const generation = live.generation
    ? {
        attempt: live.generation.attempt,
        text: contentText(live.generation.message?.content),
        thinking: (Array.isArray(live.generation.message?.content)
          ? live.generation.message.content.filter((p) => p?.type === "thinking").map((p) => p.thinking).join("")
          : "") || undefined,
        retryAt: live.generation.retry?.at,
        retryError: live.generation.retry?.error,
        pollAt: live.generation.deferred?.pollAt,
      }
    : undefined;

  return {
    running: Boolean(live.run) || tools.some((t) => t.status === "running" || t.status === "pending"),
    turns: live.run?.turns,
    runTaskId: id(live.run?.taskId),
    generation,
    tools,
    nestedTools: Array.isArray(live.nestedTools) ? live.nestedTools.map(projectToolSlot) : [],
    compactions: Array.isArray(live.compactions)
      ? live.compactions.map((c) => ({
          taskId: id(c.taskId), trigger: c.trigger, blocking: c.blocking,
          attempt: c.attempt, retryAt: c.retry?.at, retryError: c.retry?.error,
        }))
      : [],
    compactionFailure: live.compactionFailure
      ? { taskId: id(live.compactionFailure.taskId), trigger: live.compactionFailure.trigger, error: live.compactionFailure.error }
      : undefined,
    failure: live.runFailure
      ? { taskId: id(live.runFailure.taskId), reason: live.runFailure.reason, detail: live.runFailure.detail }
      : undefined,
  };
}

/** submission 是否已经结算（done / unanswered）；超时分支用它做最后一次判定，避免把已结束误报成 running */
export function isSubmissionSettled(record) {
  return record?.status === "done" || record?.status === "unanswered";
}

/** projectLive() 结果的一行摘要：轮次、进行中的工具、是否在生成 */
export function summarizeLive(live) {
  const parts = [`turn=${live?.turns ?? 0}`];
  const running = (live?.tools ?? []).filter((t) => t && (t.status === "running" || t.status === "pending")).map((t) => t.name).filter(Boolean);
  if (running.length) parts.push(`tools=${running.join(",")}`);
  if (live?.generation) parts.push("generating");
  if (!live?.running) parts.push("idle");
  return parts.join(" ");
}

export function projectToolSlot(slot) {
  if (!slot) return undefined;
  return {
    callId: slot.callId,
    name: slot.name,
    status: slot.status,
    output: slot.output,
    droppedBytes: slot.droppedBytes,
    droppedLines: slot.droppedLines,
    details: slot.details,
    diff: extractDiff(slot.details),
    taskId: id(slot.taskId),
    entryId: id(slot.entry),
    unoffered: slot.unoffered === true,
    diagnostics: slot.diagnostics,
  };
}

export function projectUsage(usage) {
  if (!usage) return undefined;
  return {
    input: usage.input ?? 0,
    output: usage.output ?? 0,
    cacheRead: usage.cacheRead ?? 0,
    cacheWrite: usage.cacheWrite ?? 0,
    reasoning: usage.reasoning ?? 0,
    totalTokens: usage.totalTokens ?? 0,
    cost: usage.cost?.total ?? 0,
    costFromProvider: usage.cost?.totalFromProvider === true,
  };
}

export function projectUsageState(state) {
  if (!state || typeof state !== "object") return { models: [], tools: [], totals: emptyTotals() };
  const models = Object.entries(state.models ?? {}).map(([key, u]) => ({ key, ...projectUsage(u) }));
  const tools = Object.entries(state.tools ?? {}).map(([key, u]) => ({ key, ...projectUsage(u) }));
  const totals = models.reduce(
    (acc, m) => ({
      input: acc.input + m.input, output: acc.output + m.output,
      cacheRead: acc.cacheRead + m.cacheRead, cacheWrite: acc.cacheWrite + m.cacheWrite,
      reasoning: acc.reasoning + m.reasoning, totalTokens: acc.totalTokens + m.totalTokens,
      cost: acc.cost + m.cost,
    }),
    emptyTotals(),
  );
  return { models, tools, totals };
}

function emptyTotals() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0, cost: 0 };
}

export const ASK_PEER_TASK_KIND = "foreman.intercom-ask";

export function projectTaskGraph(graph) {
  const tasks = graph?.tasks;
  if (!tasks || typeof tasks !== "object") return [];
  return Object.values(tasks).map(projectTaskNode).filter(Boolean).sort((a, b) => a.id - b.id);
}

export function projectTaskNode(node) {
  if (!node) return undefined;
  const st = node.state ?? {};
  const view = {
    id: id(node.id),
    kind: node.kind,
    conversationId: id(node.conversationId),
    ownerId: id(node.owner),
    background: Boolean(node.background),
    abortRequested: Boolean(node.abortRequested),
    status: st.status,
    phase: st.phase,
    blocked: node.blocked,
    ownedConversations: (node.conversations ?? []).map(id),
    isAskPeer: node.kind === ASK_PEER_TASK_KIND || node.kind === "pi.tool",
  };
  if (st.status === "waiting") {
    view.waitingOn = (st.on ?? []).map(id);
    view.joinPolicy = st.policy;
  }
  if (st.status === "sleeping") {
    view.until = st.until;
    view.signals = (st.signals ?? []).map((s) => ({ signal: s.signal, key: s.key }));
    view.awaitingPeer = view.signals.some((s) => s.signal === "pi.submission-settled");
    view.awaitingApproval = view.signals.some((s) => s.signal === "foreman.peer-approval");
  }
  if (st.status === "completing") view.outcomeStatus = st.outcome;
  view.label = taskLabel(view);
  return view;
}

export function taskLabel(node) {
  const base = node.kind === ASK_PEER_TASK_KIND ? "会话间通信" : node.kind.replace(/^pi\./, "");
  switch (node.status) {
    case "waiting": return `${base} · 等待 ${node.waitingOn?.length ?? 0} 个子任务(${node.joinPolicy})`;
    case "sleeping":
      if (node.awaitingApproval) return `${base} · 等待人工放行跨环境提问`;
      if (node.awaitingPeer) return `${base} · 等待对端回答${node.until ? `（截止 ${new Date(node.until).toLocaleTimeString()}）` : ""}`;
      return `${base} · 休眠${node.until ? `至 ${new Date(node.until).toLocaleTimeString()}` : ""}`;
    case "completing": return `${base} · 收尾(${node.outcomeStatus})`;
    default: return `${base} · ${node.status}`;
  }
}

export function projectSubmission(settled) {
  if (!settled) return { ok: false, status: "unknown", error: "submission 未返回结果" };
  if (settled.status === "done") {
    return {
      ok: true, status: "done",
      type: settled.type,
      entryId: id(settled.entry),
      answerEntryId: id(settled.answer),
      conversationId: id(settled.conversationId),
      submissionId: id(settled.id),
    };
  }
  return {
    ok: false,
    status: settled.status ?? "unanswered",
    type: settled.type,
    reason: settled.reason,
    error: settled.reason ? `${settled.reason}${settled.detail ? `: ${truncate(String(settled.detail), 300)}` : ""}` : "未作答",
    conversationId: id(settled.conversationId),
    submissionId: id(settled.id),
  };
}

export function projectTaskOutcome(outcome) {
  if (!outcome) return { ok: false, status: "unknown", error: "任务无 outcome" };
  if (outcome.status === "completed") return { ok: true, status: "completed", result: outcome.result };
  return {
    ok: false,
    status: outcome.status,
    error: outcome.error?.message ?? outcome.reason ?? `任务以 ${outcome.status} 结束`,
    result: outcome.result,
  };
}

export function signalValue(state) {
  if (!state) return undefined;
  if (state.kind === "value") return state.value;
  if (state.kind) return undefined;
  return state;
}

export function projectModel(model, supportedThinkingLevels) {
  if (!model || typeof model !== "object") return undefined;
  return {
    provider: model.provider,
    id: model.id,
    name: model.name ?? model.id,
    api: model.api,
    contextWindow: model.contextWindow ?? 0,
    maxTokens: model.maxTokens ?? 0,
    vision: Array.isArray(model.input) && model.input.includes("image"),
    reasoning: model.reasoning === true,
    ...(Array.isArray(supportedThinkingLevels) ? { supportedThinkingLevels } : {}),
  };
}

export function projectEnvStatus(name, probe) {
  if (!probe?.ok) {
    return { name, ok: false, error: probe?.error ?? "未知错误", ms: probe?.ms, mode: probe?.mode };
  }
  const i = probe.info ?? {};
  return {
    name, ok: true, mode: probe.mode,
    os: i.os, arch: i.arch, home: i.home, tmpdir: i.tmpdir,
    pid: i.pid, protocol: i.protocol, version: i.version,
    separator: i.separator, features: i.features ?? [],
    connectMs: probe.connectMs, opMs: probe.opMs,
    latencyGrade: gradeLatency(probe.opMs),
  };
}

export function gradeLatency(ms) {
  if (ms === undefined || ms === null) return undefined;
  if (ms < 20) return "优秀";
  if (ms < 80) return "良好";
  if (ms < 250) return "可用";
  return "偏慢";
}

export function projectFileInfo(info) {
  if (!info) return undefined;
  return {
    name: info.name,
    path: info.path,
    kind: info.kind,
    isDir: info.kind === "directory",
    size: info.size ?? 0,
    mtimeMs: info.mtimeMs ?? 0,
  };
}

export function projectFileListing(listing) {
  return {
    entries: (listing?.entries ?? []).map((e) => ({ path: e.path, kind: e.kind, isDir: e.kind === "directory" })),
    truncated: Boolean(listing?.truncated),
  };
}

export function projectExec(result, accumulated, command) {
  const ok = result?.ok === true;
  return {
    ok,
    command: Array.isArray(command) ? command.join(" ") : String(command ?? ""),
    exitCode: ok ? result.value.exitCode : undefined,
    spillPath: ok ? result.value.spillPath : undefined,
    output: accumulated ?? "",
    error: ok ? undefined : describeUpstreamError(result?.error),
  };
}

export function describeUpstreamError(error) {
  if (!error) return undefined;
  const code = error.code ? `[${error.code}] ` : "";
  const name = error.constructor?.name && error.constructor.name !== "Error" ? `${error.constructor.name}: ` : "";
  return `${code}${name}${truncate(String(error.message ?? error), 300)}`;
}

/**
 * AsksDoc 记录（intercom / ask_teacher / spawn）→ 对外 DTO。AsksDoc 是 foreman 自己的文档，这里只做字段归一化与截断。
 */
export function projectAskRecord(a, { answerLimit = 2000 } = {}) {
  if (!a || typeof a !== "object") return undefined;
  return {
    id: a.id,
    kind: a.kind ?? "ask",
    source: a.source ?? "agent-tool",
    status: a.status ?? "waiting",
    ...(a.deliveryMode ? { deliveryMode: a.deliveryMode } : {}),
    ...(a.who ? { who: a.who } : {}),
    ...(a.role ? { role: a.role } : {}),
    ...(a.fromEnv ? { fromEnv: a.fromEnv } : {}),
    ...(a.toEnv ? { toEnv: a.toEnv } : {}),
    ...(a.fromConversationId !== undefined ? { fromConversationId: Number(a.fromConversationId) } : {}),
    ...(a.toConversationId !== undefined ? { toConversationId: Number(a.toConversationId) } : {}),
    ...(a.submissionId !== undefined && a.submissionId !== null ? { submissionId: Number(a.submissionId) } : {}),
    ...(a.targetSubmissionId !== undefined && a.targetSubmissionId !== null ? { targetSubmissionId: Number(a.targetSubmissionId) } : {}),
    ...(a.childSubmissionId !== undefined ? { childSubmissionId: Number(a.childSubmissionId) } : {}),
    ...(a.worktreePath ? { worktreePath: a.worktreePath } : {}),
    question: a.question ?? null,
    ...(a.answer ? { answer: truncate(a.answer, answerLimit) } : {}),
    ...(a.error ? { error: a.error } : {}),
    elapsedMs: a.elapsedMs ?? null,
    createdAt: a.createdAt ?? null,
    updatedAt: a.updatedAt ?? null,
  };
}

export function truncate(s, n) {
  const str = String(s ?? "");
  return str.length > n ? `${str.slice(0, n)}…` : str;
}

export function id(n) {
  return n === undefined || n === null ? undefined : Number(n);
}

export function projectConversationView(view) {
  if (!view) return undefined;
  const docs = view.docs ?? {};
  return {
    conversation: view.conversation
      ? {
          id: id(view.conversation.id),
          owner: view.conversation.owner
            ? {
                kind: view.conversation.owner.kind,
                taskId: id(view.conversation.owner.taskId),
                conversationId: id(view.conversation.owner.conversationId),
              }
            : undefined,
        }
      : undefined,
    entries: projectEntries(view.entries),
    before: id(view.before),
    run: projectLive(docs["pi.live"]),
    usage: projectUsageState(docs["pi.usage"]),
    agent: docs["pi.agent"],
    provider: docs["pi.provider"],
    inbox: docs["pi.inbox"],
  };
}
