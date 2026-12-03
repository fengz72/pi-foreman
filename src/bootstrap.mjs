/**
 * 必须在导入任何 @earendil-works/* 之前执行。
 *
 * 做三件事：
 *   1. CA bundle 兜底 —— Homebrew Node 用 --shared-openssl 构建，若 OpenSSL 的 cert.pem
 *      缺失，Node 连直连站点都会 UNABLE_TO_GET_ISSUER_CERT_LOCALLY。
 *   2. 代理引导 —— pi-durable 没有 proxy 选项，且只设 HTTPS_PROXY 环境变量对 Node 内置
 *      fetch 无效；必须 setGlobalDispatcher + install()。
 *   3. 版本锁步断言 —— @earendil-works/* 不绑死固定版本，跟随社区升级，但 6 个核心包
 *      必须彼此版本一致，避免 npm 装出第二份 chord/durable 使 instanceof 静默失效。
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const LOCKSTEP_PACKAGES = ["chord", "pi-ai", "pi-coding-agent", "pi-durable", "pi-env", "pi-schema"];

// ── 1. CA bundle 兜底 ────────────────────────────────────────────────────────
// 只在检测到「Homebrew OpenSSL 存在但 cert.pem 缺失」时介入，其他平台不动。
export function ensureCaBundle() {
  if (process.env.SSL_CERT_FILE || process.env.NODE_EXTRA_CA_CERTS) return { applied: false, reason: "already-set" };

  const opensslDirs = ["/opt/homebrew/etc/openssl@3", "/usr/local/etc/openssl@3"];
  const broken = opensslDirs.find((d) => existsSync(d) && !existsSync(`${d}/cert.pem`));
  if (!broken) return { applied: false, reason: "not-needed" };

  const candidates = [
    "/opt/homebrew/share/ca-certificates/cacert.pem",
    "/etc/ssl/cert.pem",
    "/etc/ssl/certs/ca-certificates.crt",
  ];
  const bundle = candidates.find((p) => existsSync(p));
  if (!bundle) return { applied: false, reason: "no-bundle-found", broken };

  // 必须在任何 TLS 连接之前设置才有效
  process.env.SSL_CERT_FILE = bundle;
  return { applied: true, bundle, broken };
}

// ── 2. 代理引导 ──────────────────────────────────────────────────────────────
/**
 * @param {{http?:string|null, https?:string|null, noProxy?:string|null}} [proxy]
 *   省略或全为 null 时继承环境变量（http_proxy/https_proxy/no_proxy，小写优先）。
 *   注意：undici 在构造时就固化 proxy URI，运行时改代理必须重建 dispatcher。
 */
export async function installProxyDispatcher(proxy = {}) {
  const undici = await import("undici");
  const options = { allowH2: false, proxyTunnel: true };
  if (proxy.http) options.httpProxy = proxy.http;
  if (proxy.https) options.httpsProxy = proxy.https;
  if (proxy.noProxy) options.noProxy = proxy.noProxy;

  undici.setGlobalDispatcher(new undici.EnvHttpProxyAgent(options));
  const before = globalThis.fetch;
  undici.install?.();
  return { installed: globalThis.fetch !== before, options };
}

// ── 3. 版本锁步断言（仅校验彼此一致，不绑死固定版本号）──────────────────────
function findPackageJsonFromEntry(entryPath, pkgName) {
  let dir = dirname(entryPath);
  while (true) {
    const candidate = join(dir, "package.json");
    if (existsSync(candidate)) {
      const parsed = JSON.parse(readFileSync(candidate, "utf8"));
      if (parsed?.name === pkgName) return parsed.version;
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function assertVersionLockstep(require = createRequire(import.meta.url)) {
  const found = [];
  for (const name of LOCKSTEP_PACKAGES) {
    const pkg = `@earendil-works/${name}`;
    let version;
    try {
      version = JSON.parse(readFileSync(require.resolve(`${pkg}/package.json`), "utf8")).version;
    } catch {
      try {
        version = findPackageJsonFromEntry(fileURLToPath(import.meta.resolve(pkg)), pkg);
      } catch { /* fall through */ }
      if (!version) {
        try {
          version = JSON.parse(readFileSync(new URL(`../node_modules/${pkg}/package.json`, import.meta.url), "utf8")).version;
        } catch (e) {
          found.push({ pkg, version: `MISSING (${e.code})`, missing: true });
          continue;
        }
      }
    }
    found.push({ pkg, version, missing: false });
  }

  const missing = found.some((f) => f.missing);
  const versions = new Set(found.filter((f) => !f.missing).map((f) => f.version));
  const ok = !missing && versions.size === 1;
  return { ok, found, version: ok ? [...versions][0] : undefined };
}

export function installedPiVersion() {
  const res = assertVersionLockstep();
  return res.version ?? "unknown";
}

// ── Node 版本 ────────────────────────────────────────────────────────────────
export function checkNodeVersion() {
  const [maj, min] = process.versions.node.split(".").map(Number);
  const ok = maj > 22 || (maj === 22 && min >= 19);
  return { ok, current: process.versions.node, required: ">=22.19.0" };
}

/** 一次性完成全部引导。返回诊断信息供 doctor 展示。 */
export async function bootstrap(proxy) {
  const ca = ensureCaBundle();
  const node = checkNodeVersion();
  if (!node.ok) throw new Error(`Node ${node.current} 不满足 ${node.required}`);
  const versions = assertVersionLockstep();
  if (!versions.ok) {
    const detail = versions.found.map((f) => `${f.pkg}@${f.version}`).join(", ");
    throw new Error(`@earendil-works/* 版本不一致或缺失：${detail}\n混版本会装出第二份 chord/durable，导致 instanceof 静默失效。`);
  }
  const dispatcher = await installProxyDispatcher(proxy);
  return { ca, node, versions, dispatcher };
}
