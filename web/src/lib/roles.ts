/**
 * 角色预设（scout / worker / reviewer）在界面上的统一文案。
 * 服务端 /api/bootstrap 的 roles 给出生效的模型，拿不到时退回内置默认档位。
 */
import type { RoleName, RolePresetView } from "@/api/types";

export const ROLE_NAMES: readonly RoleName[] = ["scout", "worker", "reviewer"];

/** 内置默认模型的短名（与服务端 roles.mjs 的 DEFAULT_ROLE_PRESETS 对应，仅作兜底展示） */
const DEFAULT_MODEL_SHORT: Record<RoleName, string> = {
  scout: "deepseek-v4.1-flash",
  worker: "glm-5.4",
  reviewer: "qwen3.8-max",
};

const ROLE_INTENT: Record<RoleName, string> = {
  scout: "只读探查",
  worker: "编码实现",
  reviewer: "只读审阅",
};

/** 下拉框里的一个选项；value 为空字符串表示「不预设」 */
export interface RoleOption {
  value: "" | RoleName;
  label: string;
}

export function roleLabel(role: RoleName, preset?: RolePresetView): string {
  const modelId = preset?.model?.modelId || DEFAULT_MODEL_SHORT[role];
  return `${role} · ${modelId}（${ROLE_INTENT[role]}）`;
}

export function roleOptions(presets?: Partial<Record<RoleName, RolePresetView>>): RoleOption[] {
  return [
    { value: "", label: "未预设（沿用环境/默认模型）" },
    ...ROLE_NAMES.map((role) => ({ value: role, label: roleLabel(role, presets?.[role]) })),
  ];
}
