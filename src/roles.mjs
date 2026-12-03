/**
 * 角色预设（§5.9 P2）：scout / worker / reviewer → 默认模型档位、思考强度、只读与角色指令。
 *
 * - DEFAULT_ROLE_PRESETS 只是兜底；config.json 的 `roles.<role>` 可逐字段覆盖（model / thinkingLevel / readOnly / instructions）。
 * - 本文件不依赖 config.mjs，config.mjs 反过来引用这里的 VALID_ROLES 做校验。
 */
export const VALID_ROLES = Object.freeze(["scout", "worker", "reviewer"]);

export const DEFAULT_ROLE_PRESETS = Object.freeze({
  scout: Object.freeze({
    role: "scout",
    label: "Scout · 快速只读探查",
    model: Object.freeze({ provider: "cannbot", modelId: "deepseek-v4.1-flash" }),
    thinkingLevel: "low",
    readOnly: true,
    instructions:
      "Role=scout (read-only): rapidly explore files, symbols, and call sites; summarize concrete paths and findings concisely. Do NOT modify files.",
  }),
  worker: Object.freeze({
    role: "worker",
    label: "Worker · 编码实现",
    model: Object.freeze({ provider: "cannbot", modelId: "glm-5.4" }),
    thinkingLevel: "medium",
    readOnly: false,
    instructions:
      "Role=worker: implement cleanly with minimal diffs, run relevant verification commands, and report exact outcomes.",
  }),
  reviewer: Object.freeze({
    role: "reviewer",
    label: "Reviewer · 深度审阅",
    model: Object.freeze({ provider: "cannbot", modelId: "qwen3.8-max" }),
    thinkingLevel: "high",
    readOnly: true,
    instructions:
      "Role=reviewer (read-only): audit diffs, plans, and edge cases; classify issues as Blocking / Suggestion / Nit with exact file and line citations. Do NOT modify files.",
  }),
});

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function validModel(v) {
  return isPlainObject(v) && typeof v.provider === "string" && v.provider.trim() !== ""
    && typeof v.modelId === "string" && v.modelId.trim() !== "";
}

/** 默认预设 + 用户覆盖（只接受类型正确的覆盖字段），返回一份干净的副本；未知 role 返回 null */
export function getRolePreset(cfg, role) {
  if (!role || !VALID_ROLES.includes(role)) return null;
  const base = DEFAULT_ROLE_PRESETS[role];
  const override = isPlainObject(cfg?.roles?.[role]) ? cfg.roles[role] : {};

  let model = { ...base.model };
  if (validModel(override.model)) {
    model = { provider: override.model.provider.trim(), modelId: override.model.modelId.trim() };
  }

  return {
    role: base.role,
    label: base.label,
    model,
    thinkingLevel: typeof override.thinkingLevel === "string" && override.thinkingLevel.trim()
      ? override.thinkingLevel.trim()
      : base.thinkingLevel,
    readOnly: typeof override.readOnly === "boolean" ? override.readOnly : base.readOnly,
    instructions: typeof override.instructions === "string" && override.instructions.trim()
      ? override.instructions.trim()
      : base.instructions,
  };
}

/**
 * 角色预设的模型，仅在 models 里确实注册了该 provider 时返回；否则返回 null，
 * 让调用方回退到 resolveDefaultModel(models, cfg)（例如测试环境只有 faux provider）。
 */
export function resolveRoleModel(cfg, role, models) {
  const preset = getRolePreset(cfg, role);
  const provider = preset?.model?.provider;
  const modelId = preset?.model?.modelId;
  if (!provider || !modelId) return null;
  if (models && typeof models.getProvider === "function" && !models.getProvider(provider)) return null;
  return { provider, modelId };
}

/** 三个角色的生效预设（供 /api/bootstrap 与 GUI 下拉使用） */
export function listRolePresets(cfg) {
  return {
    scout: getRolePreset(cfg, "scout"),
    worker: getRolePreset(cfg, "worker"),
    reviewer: getRolePreset(cfg, "reviewer"),
  };
}
