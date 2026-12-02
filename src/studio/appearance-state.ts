export const appearanceKey = "logic-flow-studio.appearance";
export const modes = ["system", "light", "dark"] as const;
export const palettes = ["neutral", "blue", "green", "violet"] as const;
export type Mode = (typeof modes)[number];
export type Palette = (typeof palettes)[number];

interface Appearance {
  mode: Mode;
  palette: Palette;
}

export const defaultAppearance: Appearance = {
  mode: "system",
  palette: "neutral",
};

function loadAppearance(
  key: string,
  allowedModes: readonly Mode[],
  allowedPalettes: readonly Palette[],
  fallback: Appearance,
): Appearance {
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? "null");
    return {
      mode: allowedModes.includes(stored?.mode) ? stored.mode : fallback.mode,
      palette: allowedPalettes.includes(stored?.palette)
        ? stored.palette
        : fallback.palette,
    };
  } catch {
    return fallback;
  }
}

export function readAppearance(): Appearance {
  return loadAppearance(appearanceKey, modes, palettes, defaultAppearance);
}

export function applyAppearance(
  { mode, palette }: Appearance,
  systemDark: boolean,
) {
  const root = document.documentElement;
  root.classList.toggle(
    "dark",
    mode === "dark" || (mode === "system" && systemDark),
  );
  root.dataset.theme = palette;
}

const bootstrapArgs = [appearanceKey, modes, palettes, defaultAppearance];
export const appearanceBootstrap = `(${applyAppearance.toString()})(
  (${loadAppearance.toString()})(...${JSON.stringify(bootstrapArgs)}),
  matchMedia("(prefers-color-scheme: dark)").matches
);`;
