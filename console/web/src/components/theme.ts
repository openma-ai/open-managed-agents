import { useCallback, useEffect, useState } from "react";

export type Theme = "light" | "dark" | "system";

function readStoredTheme(): Theme {
  if (typeof window === "undefined") return "system";
  try {
    const storage = window.localStorage;
    if (storage && typeof storage.getItem === "function") {
      const stored = storage.getItem("theme");
      if (stored === "light" || stored === "dark") return stored;
    }
  } catch {
    // Ignore storage access errors in sandboxed/private frames
  }
  return "system";
}

function getEffective(theme: Theme): "light" | "dark" {
  if (theme === "system") {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return "light";
    }
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return theme;
}

function applyTheme(effective: "light" | "dark") {
  if (typeof document === "undefined") return;
  document.documentElement.classList.toggle("dark", effective === "dark");
}

export function useTheme() {
  const [theme, setThemeState] = useState<Theme>(readStoredTheme);

  const effective = getEffective(theme);

  const setTheme = useCallback((next: Theme) => {
    setThemeState(next);
    if (typeof window !== "undefined") {
      try {
        const storage = window.localStorage;
        if (next === "system") {
          if (storage && typeof storage.removeItem === "function") {
            storage.removeItem("theme");
          }
        } else if (storage && typeof storage.setItem === "function") {
          storage.setItem("theme", next);
        }
      } catch {
        // Ignore storage write errors in restricted contexts
      }
    }
    applyTheme(getEffective(next));
  }, []);

  useEffect(() => {
    applyTheme(getEffective(theme));
    if (theme !== "system" || typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => applyTheme(mq.matches ? "dark" : "light");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [theme]);

  return { theme, effective, setTheme };
}
