import { Laptop, Moon, Sun } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "../react/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../react/ui/dropdown-menu";
import {
  type Mode,
  type Palette,
  appearanceKey,
  applyAppearance,
  modes,
  palettes,
  readAppearance,
} from "./appearance-state";

const icons = { system: Laptop, light: Sun, dark: Moon };

export function StudioAppearance() {
  const [appearance, setAppearance] = useState(readAppearance);
  const Icon = icons[appearance.mode];

  useEffect(() => {
    const query = matchMedia("(prefers-color-scheme: dark)");
    const sync = () => applyAppearance(appearance, query.matches);
    sync();
    try {
      localStorage.setItem(appearanceKey, JSON.stringify(appearance));
    } catch {
      // Appearance still works when browser storage is unavailable.
    }
    if (appearance.mode !== "system") return;
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, [appearance]);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="icon" variant="outline" aria-label="Appearance">
          <Icon aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        <DropdownMenuLabel>Color mode</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={appearance.mode}
          onValueChange={(value) =>
            setAppearance((current) => ({ ...current, mode: value as Mode }))
          }
        >
          {modes.map((mode) => (
            <DropdownMenuRadioItem
              key={mode}
              value={mode}
              className="capitalize"
            >
              {mode}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Theme</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={appearance.palette}
          onValueChange={(value) =>
            setAppearance((current) => ({
              ...current,
              palette: value as Palette,
            }))
          }
        >
          {palettes.map((palette) => (
            <DropdownMenuRadioItem
              key={palette}
              value={palette}
              className="capitalize"
            >
              {palette}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
