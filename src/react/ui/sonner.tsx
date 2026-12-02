"use client";

import {
  CircleAlert,
  CircleCheck,
  Info,
  LoaderCircle,
  TriangleAlert,
} from "lucide-react";
import { type CSSProperties, useEffect, useState } from "react";
import { Toaster as Sonner } from "sonner";

interface StudioToasterProps {
  theme?: "light" | "dark" | "system";
  style?: CSSProperties;
}

const colors = {
  "--normal-bg": "hsl(var(--popover))",
  "--normal-text": "hsl(var(--popover-foreground))",
  "--normal-border": "hsl(var(--border))",
} as CSSProperties;

export function StudioToaster({ theme, style }: StudioToasterProps) {
  const [rootTheme, setRootTheme] = useState<"light" | "dark">("light");
  useEffect(() => {
    if (theme) return;
    const root = document.documentElement;
    const sync = () =>
      setRootTheme(root.classList.contains("dark") ? "dark" : "light");
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, [theme]);

  return (
    <Sonner
      theme={theme ?? rootTheme}
      className="toaster group"
      closeButton
      position="bottom-right"
      icons={{
        success: <CircleCheck aria-hidden="true" className="size-4" />,
        info: <Info aria-hidden="true" className="size-4" />,
        warning: <TriangleAlert aria-hidden="true" className="size-4" />,
        error: <CircleAlert aria-hidden="true" className="size-4" />,
        loading: (
          <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
        ),
      }}
      toastOptions={{
        classNames: {
          toast: "border shadow-lg",
          description: "text-muted-foreground",
          success: "!border-success/40 !text-success-foreground",
          warning: "!border-warning/40 !text-warning-foreground",
          info: "!border-info/40 !text-info-foreground",
          error: "!border-danger/40 !text-danger-foreground",
        },
      }}
      style={{ ...colors, ...style }}
    />
  );
}
