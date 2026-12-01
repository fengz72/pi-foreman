#!/usr/bin/env node
/**
 * test/env-config.mjs (v2)
 * 测试：v2 Host→Env 配置 CRUD、平铺表单自动规范化、名称校验、无自动 probe、单 WebSocket 通道订阅。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

const dir = mkdtempSync(join(tmpdir(), "pi-gw-cfg-"));
process.env.PI_GANGWAY_DATA_DIR = dir;

const { bootstrap } = await import("../src/bootstrap.mjs");
await bootstrap();

const {
  isHostTrusted, listSshConfigHosts, loadConfig, paths: dataPaths, saveConfig, sshTargetForHost,
} = await import("../src/config.mjs");
const { buildModels } = await import("../src/providers.mjs");
const { EnvManager } = await import("../src/envs.mjs");
const { CONTEXT, openFleet, createEnvConversation } = await import("../src/harness.mjs");
const { startServer } = await import("../src/server.mjs");

const cfg = {
  version: 2,
  ssh: { program: null, configFile: null, autoTrust: false },
  proxy: { http: null, https: null, noProxy: null },
  defaultModel: { provider: "faux", modelId: "faux-1" },
  providerExtensions: [],
  peer: { allowAgentTool: true, maxDepth: 2 },
  harness: { settings: null },
  hosts: {
    local: { type: "local" },
  },
  environments: {
    local: { host: "local", runtime: "host", cwd: dir, description: "local test env" },
  },
};
saveConfig(cfg, dir);

const loaded = loadConfig(dir);
assert.equal(loaded.version, 2);
assert.equal(loaded.ssh.autoTrust, false);
assert.equal(loaded.hosts.local.type, "local");
assert.equal(loaded.environments.local.runtime, "host");

// 验证不指定 autoTrust 时默认开启首次自动信任（TOFU）
const defaultDir = mkdtempSync(join(tmpdir(), "pi-gw-def-"));
try {
  const defaultCfg = loadConfig(defaultDir);
  assert.equal(defaultCfg.ssh.autoTrust, true, "默认应启用 SSH 首次自动信任");
} finally {
  rmSync(defaultDir, { recursive: true, force: true });
}

const { models } = await buildModels(loaded, { fauxOnly: true });
const envs = new EnvManager(loaded, dir);
const { harness, index, storage } = await openFleet({ cfg: loaded, dir, envs, models });

let svc;
try {
  svc = await startServer({
    cfg: loaded,
    dir,
    envs,
    harness,
    index,
    models,
    createConversationFn: (_deps, opts) => createEnvConversation(harness, index, opts),
    host: "127.0.0.1",
    port: 0,
    autoProbe: false,
  });

  const api = async (method, path, body) => {
    const res = await fetch(`${svc.origin}${path}`, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    return { status: res.status, json };
  };

  // 1. Bootstrap 返回 v2 结构，且未手动探测前 envStatus 为空
  const boot = await api("GET", "/api/bootstrap");
  assert.equal(boot.status, 200);
  assert.equal(boot.json.localOnly, true);
  assert.equal(boot.json.hosts.length, 1);
  assert.equal(boot.json.environments.length, 1);
  assert.equal(boot.json.envStatus.length, 0);

  // 2. 非法环境名拒绝
  const badName = await api("POST", "/api/environments", { name: "BadName!", runtime: "host" });
  assert.equal(badName.status, 400);

  // 3. 新增 Host + 关联环境（不传 probe:true 时不应自动探测）
  const addHost = await api("POST", "/api/hosts", {
    name: "box-host",
    type: "ssh",
    host: "10.0.0.12",
    user: "dev",
  });
  assert.equal(addHost.status, 200);
  assert.ok(addHost.json.hosts.some((h) => h.name === "box-host"));

  const addEnv = await api("POST", "/api/environments", {
    name: "box-ctr",
    hostName: "box-host",
    runtime: "docker",
    container: "app-ctr",
    cwd: "/workspace",
    fsGroup: "shared-src",
  });
  assert.equal(addEnv.status, 200);
  assert.equal(addEnv.json.created, true);
  const addedRow = addEnv.json.environments.find((e) => e.name === "box-ctr");
  assert.equal(addedRow.kind, "ssh-docker");
  assert.equal(addedRow.fsGroup, "shared-src");

  const bootAfter = await api("GET", "/api/bootstrap");
  assert.equal(bootAfter.json.envStatus.length, 0, "未传 probe:true 时不得后台自动探测");

  // 4. 单 WebSocket /api/ws 订阅 envs 并验证显式 probe 触发实时推送
  const wsUrl = svc.origin.replace(/^http/, "ws") + "/api/ws";
  const ws = new WebSocket(wsUrl);
  const events = [];
  await new Promise((resolve, reject) => {
    ws.once("open", () => {
      ws.send(JSON.stringify({ type: "sub", channel: "envs" }));
    });
    ws.on("message", (buf) => {
      const msg = JSON.parse(String(buf));
      events.push(msg);
      if (msg.type === "event" && msg.channel === "envs" && msg.data?.initial) {
        resolve();
      }
    });
    ws.once("error", reject);
  });

  const probeRes = await api("POST", "/api/environments/local/probe");
  assert.equal(probeRes.status, 200);
  assert.equal(probeRes.json.ok, true);
  assert.equal(probeRes.json.kind, "local-host");

  await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error("等待 WS envs 推送超时")), 4000);
    const check = () => {
      const hit = events.find(
        (e) => e.type === "event" && e.channel === "envs" && !e.data?.initial && e.data?.envs?.some((x) => x.name === "local" && x.ok),
      );
      if (hit) {
        clearTimeout(deadline);
        resolve();
      }
    };
    check();
    ws.on("message", check);
  });
  ws.close();

  // 5. 平铺表单直接新增 local-docker 并带删除清理
  const flatEnv = await api("POST", "/api/environments", {
    name: "ctr-local",
    hostName: "local",
    runtime: "docker",
    container: "demo-c",
    cwd: "/app",
  });
  assert.equal(flatEnv.status, 200);
  assert.equal(flatEnv.json.environments.find((e) => e.name === "ctr-local")?.kind, "local-docker");

  const delEnv = await api("DELETE", "/api/environments/ctr-local");
  assert.equal(delEnv.status, 200);
  assert.ok(!delEnv.json.environments.some((e) => e.name === "ctr-local"));

  // 6. 验证未信任的 ssh-docker 环境给出明确 host key 提示（而非裸 exit code 255）
  const untrustedProbe = await api("POST", "/api/environments/box-ctr/probe");
  assert.equal(untrustedProbe.status, 200);
  assert.equal(untrustedProbe.json.ok, false);
  assert.ok(
    untrustedProbe.json.error.includes("尚未信任 host key") && untrustedProbe.json.error.includes("box-host"),
    `预期给出明确信任提示，实际: ${untrustedProbe.json.error}`,
  );

  // 7. 验证 v1 known_hosts (pi-gangway-<env>) 在 loadConfig() 时自动迁移为 v2 (pi-gangway-host-<host>)
  const khDir = mkdtempSync(join(tmpdir(), "pi-gw-kh-"));
  try {
    const khPaths = dataPaths(khDir);
    mkdirSync(khPaths.sshDir, { recursive: true, mode: 0o700 });
    const fakeKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
    writeFileSync(khPaths.knownHosts, `pi-gangway-srv1 ${fakeKey}\n`, { mode: 0o600 });
    writeFileSync(khPaths.config, JSON.stringify({
      version: 1,
      environments: {
        srv1: { type: "ssh", host: "100.64.0.1", user: "ops", cwd: "/srv" },
        ctr1: { type: "ssh", host: "100.64.0.1", user: "ops", container: "app", cwd: "/app" },
      },
    }), { mode: 0o600 });

    const migratedCfg = loadConfig(khDir);
    const { hostName, target } = sshTargetForHost(migratedCfg.environments.ctr1.host, migratedCfg, khDir);
    assert.equal(hostName, "srv1");
    assert.equal(isHostTrusted(target), true, "v1 known_hosts 应自动迁移到 v2 hostKeyAlias");
    const khContent = readFileSync(khPaths.knownHosts, "utf8");
    assert.ok(khContent.includes(`pi-gangway-srv1 ${fakeKey}`), "原有 v1 条目应保留");
    assert.ok(khContent.includes(`pi-gangway-host-srv1 ${fakeKey}`), "应追加 v2 主机别名条目");
  } finally {
    rmSync(khDir, { recursive: true, force: true });
  }

  // 8. 验证 ~/.ssh/config 解析（Include、通配符跳过、Match 隔离、先匹配优先）及 ~/ 私钥路径展开
  const sshCfgDir = mkdtempSync(join(tmpdir(), "pi-gw-sshcfg-"));
  try {
    mkdirSync(join(sshCfgDir, "conf.d"), { recursive: true });
    writeFileSync(join(sshCfgDir, "conf.d", "team.conf"), [
      "# included hosts",
      "Host prod-jump bastion",
      "  HostName 10.20.30.40",
      "  User ops",
      "  Port 2222",
      "  ProxyJump gw.internal",
      "",
      "Host *.ignored.internal !exclude-me *",
      "  User nobody",
    ].join("\n"));
    const mainSshCfg = join(sshCfgDir, "config");
    writeFileSync(mainSshCfg, [
      "Include conf.d/*.conf",
      "",
      "Host devbox",
      "  HostName 192.168.10.5",
      "  User alice",
      "  HostName 10.0.0.99", // 先匹配优先，不应覆盖
      "",
      "Match host devbox exec \"true\"",
      "  User match-user-ignored",
    ].join("\n"));

    const parsed = listSshConfigHosts({ ssh: { configFile: mainSshCfg } });
    assert.deepEqual(
      parsed.map((h) => h.alias),
      ["prod-jump", "bastion", "devbox"],
      `应解析具名 Host 并跳过通配符/排除模式，实际: ${JSON.stringify(parsed)}`,
    );
    const prod = parsed.find((h) => h.alias === "prod-jump");
    assert.equal(prod.hostName, "10.20.30.40");
    assert.equal(prod.user, "ops");
    assert.equal(prod.port, 2222);
    assert.equal(prod.proxyJump, "gw.internal");
    const devbox = parsed.find((h) => h.alias === "devbox");
    assert.equal(devbox.hostName, "192.168.10.5");
    assert.equal(devbox.user, "alice");

    // 指向测试 SSH config 验证 HTTP 接口 GET /api/ssh/config-hosts
    const prevCfgFile = loaded.ssh.configFile;
    loaded.ssh.configFile = mainSshCfg;
    try {
      const sshCfgRes = await api("GET", "/api/ssh/config-hosts");
      assert.equal(sshCfgRes.status, 200);
      assert.equal(sshCfgRes.json.hosts.length, 3);
      assert.equal(sshCfgRes.json.hosts[2].alias, "devbox");
    } finally {
      loaded.ssh.configFile = prevCfgFile;
    }
  } finally {
    rmSync(sshCfgDir, { recursive: true, force: true });
  }

  // POST /api/hosts 应自动展开 identityFile 中的 ~/ 并接受仅写 ~/.ssh/config alias 的精简主机配置
  const tildeHost = await api("POST", "/api/hosts", {
    name: "alias-box",
    type: "ssh",
    host: "devbox",
    identityFile: "~/.ssh/id_test_ed25519",
  });
  assert.equal(tildeHost.status, 200);
  const savedAliasBox = tildeHost.json.hosts.find((h) => h.name === "alias-box");
  assert.ok(savedAliasBox);
  assert.equal(savedAliasBox.config.identityFile, join(homedir(), ".ssh", "id_test_ed25519"));

  // 9. 验证 /api/conversations/:id/exec：! (includeInContext:true) 进入模型上下文，!! (false) 仅展示留痕
  const convCreate = await api("POST", "/api/conversations", { env: "local", cwd: dir, title: "exec-test" });
  assert.equal(convCreate.status, 200);
  const execConvId = convCreate.json.conversationId;

  const ctxExec = await api("POST", `/api/conversations/${execConvId}/exec`, {
    command: "echo exec_in_context_marker",
    includeInContext: true,
    execId: "exec-ctx-1",
  });
  assert.equal(ctxExec.status, 200);
  assert.equal(ctxExec.json.ok, true);
  assert.equal(ctxExec.json.includeInContext, true);
  assert.ok(ctxExec.json.entryId > 0);
  assert.ok(ctxExec.json.output.includes("exec_in_context_marker"));

  const localOnlyExec = await api("POST", `/api/conversations/${execConvId}/exec`, {
    command: "echo exec_display_only_marker",
    includeInContext: false,
    execId: "exec-local-1",
  });
  assert.equal(localOnlyExec.status, 200);
  assert.equal(localOnlyExec.json.ok, true);
  assert.equal(localOnlyExec.json.includeInContext, false);
  assert.ok(localOnlyExec.json.entryId > 0);

  const execEntries = await api("GET", `/api/conversations/${execConvId}/entries?limit=20`);
  assert.equal(execEntries.status, 200);
  const entryKinds = execEntries.json.entries.map((e) => e.kind);
  assert.ok(entryKinds.includes("exec"), "两条手动命令都应持久化为 exec entry");
  assert.equal(
    execEntries.json.entries.filter((e) => e.kind === "exec").length,
    2,
  );

  const convHandle = await harness.conversation(execConvId, CONTEXT);
  const modelCtx = await convHandle.context(CONTEXT);
  const ctxTexts = modelCtx.messages.map((m) =>
    typeof m.content === "string"
      ? m.content
      : Array.isArray(m.content)
        ? m.content.map((p) => p?.text ?? "").join("")
        : "",
  ).join("\n");
  assert.ok(ctxTexts.includes("exec_in_context_marker"), "! 命令输出应进入模型上下文");
  assert.ok(!ctxTexts.includes("exec_display_only_marker"), "!! 命令输出不得进入模型上下文");

  // 10. 验证文件系统 /api/fs/:env/read?raw=1 与 /api/fs/:env/write（新建文件、sha256 冲突检测、二进制拒绝）
  const createdFilePath = join(dir, "notes", "quick.txt");
  const createFs = await api("POST", "/api/fs/local/write", {
    path: createdFilePath,
    content: "line1\n",
    createOnly: true,
    createParents: true,
  });
  assert.equal(createFs.status, 200);
  assert.equal(createFs.json.ok, true);

  const dupFs = await api("POST", "/api/fs/local/write", {
    path: createdFilePath,
    content: "dup",
    createOnly: true,
  });
  assert.equal(dupFs.status, 409, "createOnly 对已存在文件应返回 409");

  const rawRead = await api("GET", `/api/fs/local/read?path=${encodeURIComponent(createdFilePath)}&raw=1`);
  assert.equal(rawRead.status, 200);
  assert.equal(rawRead.json.ok, true);
  assert.equal(rawRead.json.content, "line1\n");
  assert.equal(rawRead.json.sha256, createFs.json.sha256);

  const staleWrite = await api("POST", "/api/fs/local/write", {
    path: createdFilePath,
    content: "line2\n",
    expectedSha256: "0000000000000000000000000000000000000000000000000000000000000000",
  });
  assert.equal(staleWrite.status, 409, "expectedSha256 不匹配时应返回 409 冲突");

  const goodWrite = await api("POST", "/api/fs/local/write", {
    path: createdFilePath,
    content: "line1\nline2\n",
    expectedSha256: rawRead.json.sha256,
  });
  assert.equal(goodWrite.status, 200);
  assert.equal(readFileSync(createdFilePath, "utf8"), "line1\nline2\n");

  const binPath = join(dir, "sample.bin");
  writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a]));
  const binRawRead = await api("GET", `/api/fs/local/read?path=${encodeURIComponent(binPath)}&raw=1`);
  assert.equal(binRawRead.status, 200);
  assert.equal(binRawRead.json.ok, false);
  assert.equal(binRawRead.json.binary, true);

  // 11. 验证会话归档 / 取消归档 / 删除与 bootstrap 状态同步
  const archiveRes = await api("PATCH", `/api/conversations/${execConvId}`, { archived: true });
  assert.equal(archiveRes.status, 200);
  const bootArchived = await api("GET", "/api/bootstrap");
  const archivedItem = bootArchived.json.conversations.find((c) => c.conversationId === execConvId);
  assert.ok(archivedItem && archivedItem.archived === true, "bootstrap 应包含已归档标记");

  const unarchiveRes = await api("PATCH", `/api/conversations/${execConvId}`, { archived: false });
  assert.equal(unarchiveRes.status, 200);
  const bootUnarchived = await api("GET", "/api/bootstrap");
  const activeItem = bootUnarchived.json.conversations.find((c) => c.conversationId === execConvId);
  assert.ok(activeItem && !activeItem.archived, "取消归档后应恢复为活跃会话");

  const delConvRes = await api("DELETE", `/api/conversations/${execConvId}`);
  assert.equal(delConvRes.status, 200);
  const bootAfterDel = await api("GET", "/api/bootstrap");
  assert.ok(!bootAfterDel.json.conversations.some((c) => c.conversationId === execConvId));
  const delConvAgain = await api("DELETE", `/api/conversations/${execConvId}`);
  assert.equal(delConvAgain.status, 404);

  console.log("✅ test/env-config.mjs (v2) 全部通过");
} finally {
  if (svc) await svc.close();
  await harness.close(CONTEXT);
  await envs.closeAll();
  rmSync(dir, { recursive: true, force: true });
}
