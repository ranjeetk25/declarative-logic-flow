const pairedColors = [
  "card",
  "popover",
  "primary",
  "secondary",
  "muted",
  "accent",
  "destructive",
  "danger",
  "success",
  "warning",
  "info",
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
  darkMode: ["class"],
  content: ["./src/react/**/*.{tsx,ts}", "./src/studio/**/*.tsx"],
  theme: {
    extend: {
      colors,
      borderRadius: {
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
      },
      keyframes: {
        "accordion-down": {
          from: { height: "0" },
          to: { height: "var(--radix-accordion-content-height)" },
        },
        "accordion-up": {
          from: { height: "var(--radix-accordion-content-height)" },
          to: { height: "0" },
        },
      },
      animation: {
        "accordion-down": "accordion-down 0.2s ease-out",
        "accordion-up": "accordion-up 0.2s ease-out",
      },
    },
  },
  plugins: [require("tailwindcss-animate")],
};
