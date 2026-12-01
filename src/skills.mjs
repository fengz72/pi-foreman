/**
 * 目录级 Skills 与项目规范发现、读取与安装引擎。
 *
 * 社区标准双层模型（Agent 在本地，执行在远端）：
 *   1. 目标环境目录（随 <cwd> 走）：自动扫描 `<cwd>/AGENTS.md`、`<cwd>/.agents/skills/`、`<cwd>/.pi/skills/`；
 *      Agent 用原生的 `read` / `bash` 直接阅读和运行其中脚本。
 *   2. 控制端本地个人 Skill 库：`~/.agents/skills/`、`~/.pi/agent/skills/`（及 `PI_FOREMAN_SKILLS_DIR`）；
 *      可在目录配置中勾选（零侵入，Agent 通过 `read_skill` 读取正文），也可一键推送安装到目标 `<cwd>/.agents/skills/`。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, resolve } from "node:path";
import { normalizeWorkspaceCwd } from "./config.mjs";
import { piAgentDir } from "./stores.mjs";

export const SKILL_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const MAX_AGENTS_MD_BYTES = 48 * 1024;
const MAX_SKILL_FILES = 50;
const MAX_SKILL_FILE_BYTES = 2 * 1024 * 1024;
const SKIP_COPY_NAMES = new Set([".git", "node_modules", ".DS_Store"]);

/** 解析 SKILL.md 的 YAML frontmatter（提取 name / description 与正文） */
export function parseSkillMarkdown(raw, fallbackName = "skill") {
  const text = String(raw ?? "");
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) {
    const firstLine = text.split(/\r?\n/).find((l) => l.trim() && !l.startsWith("#")) ?? "";
    return { name: fallbackName, description: firstLine.trim().slice(0, 160), body: text };
  }
  const fm = m[1];
  const body = m[2] ?? "";
  let name = fallbackName;
  let description = "";

  const lines = fm.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    let val = kv[2].trim();
    // 支持简单多行 folded/literal YAML (`>` / `|`)
    if (val === "|" || val === ">" || val === "|-" || val === ">-") {
      const multi = [];
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
        i++;
        multi.push(lines[i].trim());
      }
      val = multi.join(" ");
    } else {
      val = val.replace(/^["']|["']$/g, "").trim();
    }
    if (key === "name" && val) name = val;
    if (key === "description" && val) description = val;
  }

  return { name, description, body };
}

/** 列出控制端本地个人 Skill 目录下的全部 Skill */
export function listLocalSkills() {
  const roots = [
    join(homedir(), ".agents", "skills"),
    join(piAgentDir(), "skills"),
  ];
  const extra = process.env.PI_FOREMAN_SKILLS_DIR;
  if (extra) {
    for (const part of extra.split(/[:;,]/).map((s) => s.trim()).filter(Boolean)) {
      roots.unshift(resolve(part));
    }
  }

  const byName = new Map();
  for (const root of roots) {
    if (!existsSync(root)) continue;
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;
      if (ent.isDirectory() || ent.isSymbolicLink()) {
        const dirPath = join(root, ent.name);
        const skillFile = join(dirPath, "SKILL.md");
        if (!existsSync(skillFile)) continue;
        try {
          const parsed = parseSkillMarkdown(readFileSync(skillFile, "utf8"), ent.name);
          if (!byName.has(parsed.name)) {
            byName.set(parsed.name, {
              name: parsed.name,
              description: parsed.description,
              source: "local",
              dir: dirPath,
              file: skillFile,
              hasScripts: existsSync(join(dirPath, "scripts")),
            });
          }
        } catch { /* 跳过不可读 SKILL.md */ }
      } else if (ent.isFile() && ent.name.endsWith(".md")) {
        const filePath = join(root, ent.name);
        const base = ent.name.slice(0, -3);
        try {
          const parsed = parseSkillMarkdown(readFileSync(filePath, "utf8"), base);
          if (!byName.has(parsed.name)) {
            byName.set(parsed.name, {
              name: parsed.name,
              description: parsed.description,
              source: "local",
              dir: null,
              file: filePath,
              hasScripts: false,
            });
          }
        } catch { /* ignore */ }
      }
    }
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function readLocalSkill(name) {
  const hit = listLocalSkills().find((s) => s.name === name);
  if (!hit) return null;
  try {
    return {
      name: hit.name,
      file: hit.file,
      content: readFileSync(hit.file, "utf8"),
    };
  } catch {
    return null;
  }
}

// ── 远端工作区上下文扫描与 TTL 缓存 ──────────────────────────────────────────

const remoteCache = new Map(); // `${envId}\0${normCwd}` -> { expiresAt, value }

export function invalidateWorkspaceCache(envId, cwd) {
  if (!envId) return;
  if (cwd) {
    remoteCache.delete(`${envId}\u0000${normalizeWorkspaceCwd(cwd)}`);
    return;
  }
  const prefix = `${envId}\u0000`;
  for (const k of remoteCache.keys()) {
    if (k.startsWith(prefix)) remoteCache.delete(k);
  }
}

export function invalidateAllWorkspaceCaches() {
  remoteCache.clear();
}

function joinTargetPath(base, ...parts) {
  if (base === ".") return parts.join("/");
  return posix.join(base.replace(/\\/g, "/"), ...parts);
}

/**
 * 扫描远端（或本机）工作目录里的 AGENTS.md 与 `.agents/skills` + `.pi/skills`。
 */
export async function discoverRemoteWorkspaceContext(execEnv, cwd, ctx, { ttlMs = 30_000, force = false } = {}) {
  if (!execEnv || !cwd) {
    return { cwd: cwd ?? ".", agentsMd: null, skills: [], scannedAt: Date.now() };
  }
  const normCwd = normalizeWorkspaceCwd(cwd);
  const cacheKey = `${execEnv.id ?? "env"}\u0000${normCwd}`;
  const now = Date.now();
  if (!force) {
    const hit = remoteCache.get(cacheKey);
    if (hit && hit.expiresAt > now) return hit.value;
  }

  let agentsMd = null;
  const agentsPath = joinTargetPath(normCwd, "AGENTS.md");
  const hasAgents = await execEnv.exists(agentsPath, ctx);
  if (hasAgents.ok && hasAgents.value) {
    const readRes = await execEnv.readTextFile(agentsPath, ctx);
    if (readRes.ok && typeof readRes.value === "string") {
      const txt = readRes.value.trim();
      if (txt) {
        agentsMd = Buffer.byteLength(txt, "utf8") > MAX_AGENTS_MD_BYTES
          ? `${txt.slice(0, MAX_AGENTS_MD_BYTES)}\n\n... (AGENTS.md truncated)`
          : txt;
      }
    }
  }

  const skillsMap = new Map();
  for (const relDir of [".agents/skills", ".pi/skills"]) {
    const dirPath = joinTargetPath(normCwd, relDir);
    const ex = await execEnv.exists(dirPath, ctx);
    if (!ex.ok || !ex.value) continue;
    const listed = await execEnv.listDir(dirPath, ctx);
    if (!listed.ok || !Array.isArray(listed.value)) continue;

    for (const entry of listed.value) {
      if (!entry?.name || entry.name.startsWith(".")) continue;
      if (entry.kind === "directory") {
        const skillMdPath = joinTargetPath(dirPath, entry.name, "SKILL.md");
        const existsSkill = await execEnv.exists(skillMdPath, ctx);
        if (!existsSkill.ok || !existsSkill.value) continue;
        const textRes = await execEnv.readTextFile(skillMdPath, ctx);
        if (!textRes.ok) continue;
        const parsed = parseSkillMarkdown(textRes.value, entry.name);
        if (!skillsMap.has(parsed.name)) {
          skillsMap.set(parsed.name, {
            name: parsed.name,
            dirName: entry.name,
            description: parsed.description,
            path: skillMdPath,
            source: "remote",
          });
        }
      } else if (entry.kind === "file" && entry.name.endsWith(".md")) {
        const filePath = joinTargetPath(dirPath, entry.name);
        const textRes = await execEnv.readTextFile(filePath, ctx);
        if (!textRes.ok) continue;
        const parsed = parseSkillMarkdown(textRes.value, entry.name.slice(0, -3));
        if (!skillsMap.has(parsed.name)) {
          skillsMap.set(parsed.name, {
            name: parsed.name,
            dirName: entry.name,
            description: parsed.description,
            path: filePath,
            source: "remote",
          });
        }
      }
    }
  }

  const value = {
    cwd: normCwd,
    agentsMd,
    skills: [...skillsMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
    scannedAt: Date.now(),
  };
  remoteCache.set(cacheKey, { expiresAt: Date.now() + ttlMs, value });
  return value;
}

function walkLocalSkillFiles(rootDir, relPrefix = "", out = []) {
  for (const ent of readdirSync(rootDir, { withFileTypes: true })) {
    if (SKIP_COPY_NAMES.has(ent.name)) continue;
    const abs = join(rootDir, ent.name);
    const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      walkLocalSkillFiles(abs, rel, out);
    } else if (ent.isFile()) {
      const st = statSync(abs);
      if (st.size > MAX_SKILL_FILE_BYTES) {
        throw new Error(`文件过大，超过 2MB 上限: ${rel}`);
      }
      out.push({ abs, rel });
      if (out.length > MAX_SKILL_FILES) {
        throw new Error(`Skill 文件数量超过上限 (${MAX_SKILL_FILES})`);
      }
    }
  }
  return out;
}

/**
 * 安装 Skill 到目标环境的 `<cwd>/.agents/skills/<name>/`。
 * 支持从本机个人 Skill 完整推送（包含 scripts/ 等），也支持新建文本 SKILL.md。
 */
export async function installSkillToWorkspace(execEnv, cwd, { name, fromLocal, content }, ctx) {
  if (!execEnv || !cwd) throw new Error("缺少执行环境或目录路径");
  const cleanName = String(name ?? "").trim();
  if (!SKILL_NAME_PATTERN.test(cleanName)) {
    throw new Error(`Skill 名称非法: "${cleanName}"`);
  }
  const normCwd = normalizeWorkspaceCwd(cwd);
  const destRoot = joinTargetPath(normCwd, ".agents", "skills", cleanName);

  const mk = await execEnv.createDir(destRoot, { recursive: true }, ctx);
  if (!mk.ok) throw new Error(`创建远端 Skill 目录失败: ${mk.error?.message ?? mk.error?.code}`);

  if (fromLocal) {
    const localSkill = listLocalSkills().find((s) => s.name === cleanName || s.name === String(fromLocal));
    if (!localSkill) throw new Error(`找不到本机 Skill: ${fromLocal}`);
    if (localSkill.dir) {
      const files = walkLocalSkillFiles(localSkill.dir);
      const madeDirs = new Set([destRoot]);
      for (const f of files) {
        const destFile = joinTargetPath(destRoot, f.rel);
        const parentDir = posix.dirname(destFile);
        if (!madeDirs.has(parentDir)) {
          const rDir = await execEnv.createDir(parentDir, { recursive: true }, ctx);
          if (!rDir.ok) throw new Error(`创建子目录失败 ${parentDir}: ${rDir.error?.message ?? ""}`);
          madeDirs.add(parentDir);
        }
        const wr = await execEnv.writeFile(destFile, readFileSync(f.abs), ctx);
        if (!wr.ok) throw new Error(`写入文件失败 ${destFile}: ${wr.error?.message ?? ""}`);
      }
    } else {
      const wr = await execEnv.writeFile(joinTargetPath(destRoot, "SKILL.md"), readFileSync(localSkill.file), ctx);
      if (!wr.ok) throw new Error(`写入 SKILL.md 失败: ${wr.error?.message ?? ""}`);
    }
  } else {
    const body = String(content ?? "").trim();
    if (!body) throw new Error("SKILL.md 内容不能为空");
    const wr = await execEnv.writeFile(joinTargetPath(destRoot, "SKILL.md"), `${body}\n`, ctx);
    if (!wr.ok) throw new Error(`写入 SKILL.md 失败: ${wr.error?.message ?? ""}`);
  }

  invalidateWorkspaceCache(execEnv.id, normCwd);
  return { ok: true, name: cleanName, path: joinTargetPath(destRoot, "SKILL.md") };
}

export async function removeRemoteSkill(execEnv, cwd, skillName, ctx) {
  if (!execEnv || !cwd) throw new Error("缺少执行环境或目录路径");
  const cleanName = String(skillName ?? "").trim();
  if (!SKILL_NAME_PATTERN.test(cleanName)) throw new Error(`Skill 名称非法: "${cleanName}"`);
  const normCwd = normalizeWorkspaceCwd(cwd);

  const candidates = [
    joinTargetPath(normCwd, ".agents", "skills", cleanName),
    joinTargetPath(normCwd, ".pi", "skills", cleanName),
    joinTargetPath(normCwd, ".agents", "skills", `${cleanName}.md`),
    joinTargetPath(normCwd, ".pi", "skills", `${cleanName}.md`),
  ];

  let removed = false;
  for (const p of candidates) {
    const ex = await execEnv.exists(p, ctx);
    if (ex.ok && ex.value) {
      const rm = await execEnv.remove(p, { recursive: true, force: true }, ctx);
      if (rm.ok) removed = true;
    }
  }

  invalidateWorkspaceCache(execEnv.id, normCwd);
  return { ok: true, removed };
}
