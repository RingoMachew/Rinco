import type { TranslationKey } from "../i18n/en";

export type RincoThemeId = "midnight" | "paper" | "cyber" | "arcane";

export interface ThemeOption {
  id: RincoThemeId;
  label: TranslationKey;
  description: TranslationKey;
  swatchBg: string;
  swatchAccent: string;
  waveInputStroke: string;
  waveInputFill: string;
  waveOutputStroke: string;
  waveOutputFill: string;
}

export const THEME_OPTIONS: ThemeOption[] = [
  {
    id: "midnight",
    label: "midnight",
    description: "neutralDarkZinc",
    swatchBg: "#09090b",
    swatchAccent: "#4f46e5",
    waveInputStroke: "#818cf8",
    waveInputFill: "rgba(129, 140, 248, 0.2)",
    waveOutputStroke: "#10b981",
    waveOutputFill: "rgba(16, 185, 129, 0.2)",
  },
  {
    id: "paper",
    label: "paperLight",
    description: "crispDaylight",
    swatchBg: "#fafafa",
    swatchAccent: "#4f46e5",
    waveInputStroke: "#4f46e5",
    waveInputFill: "rgba(79, 70, 229, 0.16)",
    waveOutputStroke: "#059669",
    waveOutputFill: "rgba(5, 150, 105, 0.16)",
  },
  {
    id: "cyber",
    label: "cyberGlow",
    description: "deepSlateCyan",
    swatchBg: "#050811",
    swatchAccent: "#06b6d4",
    waveInputStroke: "#22d3ee",
    waveInputFill: "rgba(34, 211, 238, 0.2)",
    waveOutputStroke: "#34d399",
    waveOutputFill: "rgba(52, 211, 153, 0.2)",
  },
  {
    id: "arcane",
    label: "arcaneViolet",
    description: "twilightLavender",
    swatchBg: "#0c0914",
    swatchAccent: "#8b5cf6",
    waveInputStroke: "#c4b5fd",
    waveInputFill: "rgba(196, 181, 253, 0.22)",
    waveOutputStroke: "#34d399",
    waveOutputFill: "rgba(52, 211, 153, 0.2)",
  },
];

const STORAGE_KEY = "rinco.theme";

export function loadSavedTheme(): RincoThemeId {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw && THEME_OPTIONS.some((t) => t.id === raw)) {
      return raw as RincoThemeId;
    }
  } catch {
    // ignore storage errors
  }
  return "midnight";
}

export function applyTheme(themeId: RincoThemeId): void {
  document.documentElement.setAttribute("data-theme", themeId);
  try {
    window.localStorage.setItem(STORAGE_KEY, themeId);
  } catch {
    // ignore storage errors
  }
}

export function getThemeOption(themeId: RincoThemeId): ThemeOption {
  return THEME_OPTIONS.find((t) => t.id === themeId) ?? THEME_OPTIONS[0];
}
