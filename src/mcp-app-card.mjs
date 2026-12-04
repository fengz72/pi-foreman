/**
 * MCP App 卡片（§5.9 P2）：foreman_run / foreman_send / foreman_wait 的精简实况视图。
 *
 * - 资源 URI `ui://foreman/conversation-card`，MIME `text/html;profile=mcp-app`，零依赖的单文件 HTML。
 * - 走标准 MCP Apps 的 `window.parent.postMessage` JSON-RPC 桥：
 *     加载后发 `ui/initialize` → 收到响应后发 `ui/notifications/initialized`；
 *     监听 `ui/notifications/tool-result`（structuredContent 或 content[0].text 里的 JSON）与
 *     `ui/notifications/host-context-changed`（主题）。
 * - 也支持直接打开调试：`#data=<encodeURIComponent(JSON)>` 或在控制台调用 `window.foremanRender(data)`。
 *
 * 🔴 工具返回的字符串一律经 document.createElement + textContent 写入 DOM，绝不拼进 HTML 标记；
 *    外链只放行 http:// / https://。
 */

export const CONVERSATION_CARD_URI = "ui://foreman/conversation-card";
export const CONVERSATION_CARD_MIME = "text/html;profile=mcp-app";

const STATUS_LABELS = {
  done: "已完成",
  running: "运行中",
  plan: "待审方案",
  needs_decision: "待决策",
  needs_mentor: "待导师",
  failed: "失败",
  aborted: "已中止",
};

/** 浅色 / 深色两套配色；深色既跟随系统，也可被宿主的 host-context-changed 覆盖 */
const PALETTES = {
  light: {
    fg: "#1f2328", muted: "#59636e", line: "#d1d9e0", bg: "#ffffff", card: "#f6f8fa",
    ok: "#1a7f37", warn: "#9a6700", bad: "#cf222e", run: "#0969da", brand: "#6f40c9",
  },
  dark: {
    fg: "#e6edf3", muted: "#8d96a0", line: "#30363d", bg: "#0d1117", card: "#161b22",
    ok: "#3fb950", warn: "#d29922", bad: "#f85149", run: "#58a6ff", brand: "#a78bfa",
  },
};

function paletteRule(selector, p) {
  const vars = Object.entries(p).map(([k, v]) => `--${k}:${v};`).join("");
  return `${selector}{${vars}}`;
}

function buildCss() {
  const light = PALETTES.light;
  const dark = PALETTES.dark;
  return [
    paletteRule(":root", light),
    `@media (prefers-color-scheme: dark){${paletteRule(":root:not(.theme-light)", dark)}}`,
    paletteRule(":root.theme-dark", dark),
    `
*{box-sizing:border-box}
html,body{margin:0}
body{background:var(--bg);color:var(--fg);font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 12px calc(10px + env(safe-area-inset-bottom,0px));
  padding-left:calc(12px + env(safe-area-inset-left,0px));padding-right:calc(12px + env(safe-area-inset-right,0px));display:flex;flex-direction:column;gap:8px;min-height:52px}
.head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.pill{display:inline-flex;align-items:center;gap:5px;border-radius:999px;padding:1px 8px;font-size:11.5px;font-weight:600;color:#fff;background:var(--muted)}
.pill[data-tone="ok"]{background:var(--ok)}.pill[data-tone="run"]{background:var(--run)}
.pill[data-tone="warn"]{background:var(--warn)}.pill[data-tone="bad"]{background:var(--bad)}
.dot{width:6px;height:6px;border-radius:50%;background:#fff;opacity:.9}
.pill[data-live="1"] .dot{animation:pulse 1.1s ease-in-out infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.25}}
.meta{color:var(--muted);font-size:11.5px;display:inline-flex;gap:6px;flex-wrap:wrap;align-items:center}
.tag{border:1px solid var(--line);border-radius:4px;padding:0 5px;font-size:10.5px;color:var(--fg)}
.tag[data-tone="brand"]{border-color:var(--brand);color:var(--brand)}
.title{margin-left:auto;font-size:11.5px;font-weight:600;color:var(--muted);letter-spacing:.02em}
.block{border-top:1px solid var(--line);padding-top:6px;display:flex;flex-direction:column;gap:3px}
.label{color:var(--muted);font-size:10.5px;text-transform:uppercase;letter-spacing:.05em}
.text{white-space:pre-wrap;word-break:break-word;max-height:9em;overflow:hidden}
.mono{font:11.5px/1.45 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;word-break:break-all}
.list{margin:0;padding-left:16px;display:flex;flex-direction:column;gap:1px}
.item{color:var(--fg)}.item[data-tone="muted"]{color:var(--muted)}
.link{color:var(--run);text-decoration:none;font-size:11.5px;align-self:flex-start}
.link:hover,.link:focus{text-decoration:underline}
.empty{color:var(--muted);font-size:12px}`,
  ].join("\n");
}

/** 渲染卡片 HTML（纯字符串，不依赖 DOM；实际数据渲染在浏览器里用 textContent 完成） */
export function renderConversationCardHtml() {
  const css = buildCss();
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Foreman</title>
<style>${css}</style>
</head>
<body>
<main class="card" id="card" aria-live="polite"></main>
<script>
(function () {
  "use strict";

  var STATUS_LABELS = ${JSON.stringify(STATUS_LABELS)};
  var TONES = { done: "ok", running: "run", plan: "warn", needs_decision: "warn", needs_mentor: "warn", failed: "bad", aborted: "bad" };
  var MAX_CHARS = 1200;
  var root = document.documentElement;
  var card = document.getElementById("card");

  function clip(value, max) {
    var s = value === undefined || value === null ? "" : String(value);
    var n = max || MAX_CHARS;
    return s.length > n ? s.slice(0, n) + "…" : s;
  }
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function add(parent, tag, cls, text) {
    var node = el(tag, cls, text);
    parent.appendChild(node);
    return node;
  }
  function block(parent, label) {
    var wrap = add(parent, "div", "block");
    if (label) add(wrap, "div", "label", label);
    return wrap;
  }

  function applyHostContext(ctx) {
    var theme = ctx && ctx.theme;
    root.classList.remove("theme-dark", "theme-light");
    if (theme === "dark") root.classList.add("theme-dark");
    else if (theme === "light") root.classList.add("theme-light");
  }

  /** 只放行 http / https 链接；其他 scheme（javascript: / data: 等）一律丢弃 */
  function safeHref(url) {
    var s = String(url || "").trim();
    return /^https?:\\/\\//i.test(s) ? s : null;
  }

  function renderConsultations(parent, list) {
    if (!Array.isArray(list) || list.length === 0) return;
    var wrap = block(parent, "咨询记录 consultations");
    var ul = add(wrap, "ul", "list");
    list.forEach(function (c) {
      if (!c || typeof c !== "object") return;
      var li = add(ul, "li", "item");
      var who = c.kind === "teacher" ? ("ask_teacher:" + (c.who || "advisor")) : (c.kind === "intercom" ? ("intercom:" + (c.deliveryMode || "ask")) : c.kind);
      var target = c.toEnv ? " → " + c.toEnv : "";
      add(li, "span", "mono", who + target + " [" + (c.status || "?") + "] ");
      add(li, "span", null, clip(c.question, 300));
      var tail = c.answer || c.error;
      if (tail) add(li, "div", "item text", clip(tail, 600));
    });
  }

  function renderPlan(parent, plan) {
    if (!plan || typeof plan !== "object") return;
    var wrap = block(parent, "方案 plan");
    add(wrap, "div", "text", clip(plan.summary, 2000));
    if (Array.isArray(plan.files) && plan.files.length) {
      var files = add(wrap, "ul", "list");
      plan.files.forEach(function (f) { add(files, "li", "item mono", clip(f, 300)); });
    }
    if (plan.testPlan) add(wrap, "div", "item", "验证：" + clip(plan.testPlan, 800));
    if (Array.isArray(plan.risks) && plan.risks.length) {
      add(wrap, "div", "item", "风险：" + clip(plan.risks.join("；"), 800));
    }
  }

  function renderDecision(parent, decision) {
    if (!decision || typeof decision !== "object") return;
    var wrap = block(parent, "待处理决策 decision");
    add(wrap, "div", "label", "target: " + (decision.target || "?"));
    add(wrap, "div", "text", clip(decision.question, 2000));
    if (Array.isArray(decision.options) && decision.options.length) {
      var opts = add(wrap, "ul", "list");
      decision.options.forEach(function (o) { add(opts, "li", "item", clip(o, 300)); });
    }
    if (decision.context) add(wrap, "div", "item", "context: " + clip(decision.context, 600));
  }

  function renderArtifacts(parent, artifacts) {
    if (!artifacts || typeof artifacts !== "object") return;
    var wrap = block(parent, "产物 artifacts");
    if (artifacts.branch) add(wrap, "div", "mono", "branch: " + clip(artifacts.branch, 200));
    if (artifacts.commit) add(wrap, "div", "mono", "commit: " + clip(artifacts.commit, 80));
    if (artifacts.prTitle) add(wrap, "div", "item", clip(artifacts.prTitle, 300));
    if (artifacts.testSummary) add(wrap, "div", "item", "测试：" + clip(artifacts.testSummary, 600));
    var prHref = safeHref(artifacts.prUrl);
    if (prHref) {
      var a = add(wrap, "a", "link", "打开 Pull Request");
      a.href = prHref;
      a.target = "_blank";
      a.rel = "noreferrer noopener";
    }
  }

  function render(data) {
    if (!data || typeof data !== "object") return;
    while (card.firstChild) card.removeChild(card.firstChild);
    var status = STATUS_LABELS[data.status] ? data.status : "running";

    var head = add(card, "div", "head");
    var pill = el("span", "pill", STATUS_LABELS[status]);
    pill.dataset.tone = TONES[status] || "run";
    pill.dataset.live = status === "running" ? "1" : "0";
    pill.prepend(el("i", "dot"));
    head.appendChild(pill);
    var meta = add(head, "span", "meta");
    if (data.conversationId !== undefined && data.conversationId !== null) add(meta, "span", "mono", "#" + data.conversationId);
    if (data.mode) add(meta, "span", "tag", data.mode);
    if (data.role) add(meta, "span", "tag", data.role).dataset.tone = "brand";
    add(head, "span", "title", "Foreman");

    if (data.worktreePath) {
      var wt = block(card, "worktree");
      add(wt, "div", "mono", clip(data.worktreePath, 400));
    }
    if (status === "running" && data.liveSummary) {
      var live = block(card, "live");
      add(live, "div", "mono", clip(data.liveSummary, 300));
    }
    renderPlan(card, data.plan);
    renderDecision(card, data.decision);
    renderArtifacts(card, data.artifacts);
    renderConsultations(card, data.consultations);
    if (data.errorReason) {
      var err = block(card, "错误 errorReason");
      add(err, "div", "text");
      err.lastChild.dataset.tone = "bad";
      err.lastChild.textContent = clip(data.errorReason, 2000);
    }
    if (data.answer) add(block(card, data.status === "done" ? "回答 answer" : null), "div", "text", clip(data.answer, 4000));

    var href = safeHref(data.url);
    if (href) {
      var link = add(card, "a", "link", "在 Foreman Web UI 中打开完整会话");
      link.href = href;
      link.target = "_blank";
      link.rel = "noreferrer noopener";
    }
  }

  /** tool-result 的参数：优先 structuredContent，其次 content[0].text 里的 JSON，最后把纯文本当作 answer */
  function dataFromToolResult(params) {
    if (!params || typeof params !== "object") return null;
    if (params.structuredContent && typeof params.structuredContent === "object") return params.structuredContent;
    var first = Array.isArray(params.content) ? params.content[0] : null;
    var text = first && typeof first.text === "string" ? first.text : "";
    try {
      var parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object") return parsed;
    } catch (e) { /* 纯文本 */ }
    return text ? { status: "done", answer: text } : null;
  }

  var send = function (message) { window.parent.postMessage(message, "*"); };
  var initializing = false;

  function initialize() {
    if (initializing) return;
    initializing = true;
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/initialize",
      params: {
        appProtocolVersion: "2025-11-25",
        protocolVersion: "2026-01-26",
        appInfo: { name: "pi-foreman-conversation-card", version: "0.1.0" },
        appCapabilities: {},
      },
    });
  }

  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var msg = event.data;
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
    if (msg.id === 1 && msg.result) {
      applyHostContext(msg.result.hostContext);
      send({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
      return;
    }
    if (msg.method === "ui/notifications/host-context-changed") {
      applyHostContext(msg.params);
      return;
    }
    if (msg.method === "ui/notifications/tool-result") {
      render(dataFromToolResult(msg.params));
    }
  });

  /** 直接打开本页面时的调试入口：#data=<encodeURIComponent(JSON)> 或 window.foremanRender(data) */
  window.foremanRender = render;
  add(card, "div", "empty", "等待 foreman_run / foreman_send / foreman_wait 返回结果…");
  if (window.parent !== window) initialize();
  var hash = String(window.location.hash || "");
  if (hash.indexOf("#data=") === 0) {
    try {
      render(JSON.parse(decodeURIComponent(hash.slice(6))));
    } catch (e) { /* 忽略非法调试数据 */ }
  }
})();
</script>
</body>
</html>
`;
}
