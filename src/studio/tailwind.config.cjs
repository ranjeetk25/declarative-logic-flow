const pairedColors = [
  "card",
  "popover",
  "primary",
  "secondary",
  "muted",
  "accent",
  "destructive",
];
const colors = Object.fromEntries(
  ["background", "foreground", "border", "input", "ring"].map((key) => [
    key,
    `hsl(var(--${key}) / <alpha-value>)`,
  ]),
);
for (const key of pairedColors) {
  colors[key] = {
    DEFAULT: `hsl(var(--${key}) / <alpha-value>)`,
    foreground: `hsl(var(--${key}-foreground) / <alpha-value>)`,
  };
}

module.exports = {
  darkMode: "class",
  content: ["./src/react/**/*.{tsx,ts}", "./src/studio/client.tsx"],
  theme: { extend: { colors } },
};
