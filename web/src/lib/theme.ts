import { useCallback, useEffect, useState } from "react";

export type Theme = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

const THEME_KEY = "pi-gangway:theme";
const listeners = new Set<() => void>();

function getStoredTheme(): Theme {
  try {
    const v = localStorage.getItem(THEME_KEY);
    if (v === "light" || v === "dark" || v === "system") return v;
  } catch { /* ignore */ }
  return "system";
}

export function resolveTheme(theme: Theme): ResolvedTheme {
  if (theme === "dark" || theme === "light") return theme;
  return typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches
    ? "dark"
    : "light";
}

export function applyTheme(theme: Theme): ResolvedTheme {
  const resolved = resolveTheme(theme);
  if (typeof document !== "undefined") {
    document.documentElement.classList.toggle("dark", resolved === "dark");
    document.documentElement.style.colorScheme = resolved;
  }
  return resolved;
}

let currentTheme: Theme = getStoredTheme();
let initialized = false;

export function initTheme(): void {
  if (initialized) return;
  initialized = true;
  currentTheme = getStoredTheme();
  applyTheme(currentTheme);
  if (typeof window !== "undefined" && window.matchMedia) {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", () => {
      if (currentTheme === "system") {
        applyTheme("system");
        for (const l of listeners) l();
      }
    });
  }
}

export function setGlobalTheme(next: Theme): void {
  currentTheme = next;
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch { /* ignore */ }
  applyTheme(next);
  for (const l of listeners) l();
}

export function useTheme() {
  const [, bump] = useState(0);

  useEffect(() => {
    initTheme();
    const fn = () => bump((n) => n + 1);
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  }, []);

  const setTheme = useCallback((t: Theme) => setGlobalTheme(t), []);
  const cycleTheme = useCallback(() => {
    const order: Theme[] = ["system", "light", "dark"];
    const idx = order.indexOf(currentTheme);
    setGlobalTheme(order[(idx + 1) % order.length]);
  }, []);

  return {
    theme: currentTheme,
    resolved: resolveTheme(currentTheme),
    setTheme,
    cycleTheme,
  };
}
