import { Check, ChevronDown, Search } from "lucide-react";
import * as React from "react";
import { createPortal } from "react-dom";
import { cn } from "./cn";

export const SELECT_CLASS =
  "h-8 inline-flex items-center justify-between gap-2 rounded-md border border-input bg-background px-2.5 text-xs text-foreground shadow-sm transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50";

export interface SelectOption {
  value: string;
  label: string;
  group?: string;
  disabled?: boolean;
}

export interface SelectChangeEvent {
  target: {
    value: string;
    id?: string;
    name?: string;
  };
  currentTarget: {
    value: string;
    id?: string;
    name?: string;
  };
}

export interface SelectProps {
  id?: string;
  name?: string;
  value?: string | number;
  defaultValue?: string | number;
  disabled?: boolean;
  className?: string;
  wrapperClassName?: string;
  placeholder?: string;
  searchPlaceholder?: string;
  searchable?: boolean;
  "aria-label"?: string;
  onChange?: (event: SelectChangeEvent) => void;
  onValueChange?: (value: string) => void;
  options?: readonly SelectOption[];
  children?: React.ReactNode;
}

function extractTextContent(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractTextContent).join("");
  }
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractTextContent(node.props.children);
  }
  return "";
}

function collectOptionsFromChildren(
  children: React.ReactNode,
  currentGroup?: string,
): SelectOption[] {
  const result: SelectOption[] = [];
  React.Children.forEach(children, (child) => {
    if (!React.isValidElement(child)) return;
    if (child.type === React.Fragment) {
      const fragProps = child.props as { children?: React.ReactNode };
      result.push(
        ...collectOptionsFromChildren(fragProps.children, currentGroup),
      );
      return;
    }
    if (child.type === "optgroup") {
      const grpProps = child.props as {
        label?: string;
        children?: React.ReactNode;
      };
      result.push(
        ...collectOptionsFromChildren(grpProps.children, grpProps.label),
      );
      return;
    }
    if (child.type === "option") {
      const optProps = child.props as {
        value?: string | number;
        disabled?: boolean;
        children?: React.ReactNode;
      };
      const label = extractTextContent(optProps.children);
      const val = optProps.value !== undefined ? String(optProps.value) : label;
      result.push({
        value: val,
        label: label || val,
        group: currentGroup,
        disabled: Boolean(optProps.disabled),
      });
    }
  });
  return result;
}

export const Select = React.forwardRef<HTMLButtonElement, SelectProps>(
  (
    {
      id,
      name,
      value,
      defaultValue,
      disabled = false,
      className,
      wrapperClassName,
      placeholder = "Select...",
      searchPlaceholder = "Search options...",
      searchable,
      "aria-label": ariaLabel,
      onChange,
      onValueChange,
      options: propOptions,
      children,
    },
    ref,
  ) => {
    const triggerRef = React.useRef<HTMLButtonElement | null>(null);
    const popoverRef = React.useRef<HTMLDivElement | null>(null);
    const searchInputRef = React.useRef<HTMLInputElement | null>(null);

    const [open, setOpen] = React.useState(false);
    const [query, setQuery] = React.useState("");
    const [activeIndex, setActiveIndex] = React.useState(0);
    const [internalValue, setInternalValue] = React.useState<string>(
      defaultValue !== undefined ? String(defaultValue) : "",
    );
    const [coords, setCoords] = React.useState<{
      top: number;
      left: number;
      width: number;
      maxHeight: number;
      above: boolean;
    }>({ top: 0, left: 0, width: 220, maxHeight: 280, above: false });

    const setMergedRef = React.useCallback(
      (node: HTMLButtonElement | null) => {
        triggerRef.current = node;
        if (typeof ref === "function") ref(node);
        else if (ref) ref.current = node;
      },
      [ref],
    );

    const allOptions = React.useMemo(
      () =>
        propOptions ? [...propOptions] : collectOptionsFromChildren(children),
      [propOptions, children],
    );

    const selectedValue = value !== undefined ? String(value) : internalValue;

    const selectedOption = React.useMemo(
      () => allOptions.find((o) => o.value === selectedValue),
      [allOptions, selectedValue],
    );

    const isSearchable =
      searchable !== undefined ? searchable : allOptions.length > 5;

    const filteredOptions = React.useMemo(() => {
      const raw = query.trim();
      if (!raw) return allOptions;

      let matcher: ((text: string) => boolean) | null = null;
      const slashMatch = /^\/(.+)\/([gimsuy]*)$/.exec(raw);
      try {
        if (slashMatch) {
          const flags = slashMatch[2]?.includes("i")
            ? slashMatch[2]
            : `${slashMatch[2] ?? ""}i`;
          const re = new RegExp(slashMatch[1] ?? "", flags);
          matcher = (text) => re.test(text);
        } else {
          const re = new RegExp(raw, "i");
          matcher = (text) => re.test(text);
        }
      } catch {
        const lower = raw.toLowerCase();
        matcher = (text) => text.toLowerCase().includes(lower);
      }

      return allOptions.filter(
        (opt) =>
          matcher(opt.label) ||
          matcher(opt.value) ||
          (opt.group ? matcher(opt.group) : false),
      );
    }, [allOptions, query]);

    const groupedSections = React.useMemo(() => {
      const groups: Array<{ group?: string; items: SelectOption[] }> = [];
      const indexByGroup = new Map<string, number>();
      for (const opt of filteredOptions) {
        const key = opt.group ?? "__ungrouped__";
        const idx = indexByGroup.get(key);
        if (idx === undefined) {
          indexByGroup.set(key, groups.length);
          groups.push({ group: opt.group, items: [opt] });
        } else {
          groups[idx]?.items.push(opt);
        }
      }
      return groups;
    }, [filteredOptions]);

    const updatePosition = React.useCallback(() => {
      const el = triggerRef.current;
      if (!el || typeof window === "undefined") return;
      const rect = el.getBoundingClientRect();
      const viewportH = window.innerHeight;
      const viewportW = window.innerWidth;
      const minWidth = Math.max(rect.width, isSearchable ? 240 : 160);
      const maxWidth = Math.min(360, viewportW - 16);
      const width = Math.min(minWidth, maxWidth);
      const spaceBelow = viewportH - rect.bottom - 12;
      const spaceAbove = rect.top - 12;
      const preferBelow = spaceBelow >= 180 || spaceBelow >= spaceAbove;
      const maxHeight = Math.max(
        140,
        Math.min(300, preferBelow ? spaceBelow : spaceAbove),
      );
      const left = Math.max(8, Math.min(rect.left, viewportW - width - 8));
      const top = preferBelow ? rect.bottom + 4 : rect.top - 4;
      setCoords({ top, left, width, maxHeight, above: !preferBelow });
    }, [isSearchable]);

    React.useLayoutEffect(() => {
      if (open) updatePosition();
    }, [open, updatePosition]);

    React.useEffect(() => {
      if (!open) {
        setQuery("");
        return;
      }
      const idx = filteredOptions.findIndex(
        (o) => o.value === selectedValue && !o.disabled,
      );
      setActiveIndex(idx >= 0 ? idx : 0);

      const timer = setTimeout(() => {
        searchInputRef.current?.focus();
      }, 0);

      const handleOutside = (e: MouseEvent) => {
        const target = e.target as Node | null;
        if (
          target &&
          (triggerRef.current?.contains(target) ||
            popoverRef.current?.contains(target))
        ) {
          return;
        }
        setOpen(false);
      };

      const handleResizeOrScroll = (e: Event) => {
        if (
          e.target instanceof Node &&
          popoverRef.current?.contains(e.target)
        ) {
          return;
        }
        updatePosition();
      };

      document.addEventListener("mousedown", handleOutside);
      window.addEventListener("resize", handleResizeOrScroll);
      window.addEventListener("scroll", handleResizeOrScroll, true);
      return () => {
        clearTimeout(timer);
        document.removeEventListener("mousedown", handleOutside);
        window.removeEventListener("resize", handleResizeOrScroll);
        window.removeEventListener("scroll", handleResizeOrScroll, true);
      };
    }, [open, updatePosition, filteredOptions, selectedValue]);

    const commitSelection = React.useCallback(
      (nextVal: string) => {
        if (value === undefined) {
          setInternalValue(nextVal);
        }
        const synthetic: SelectChangeEvent = {
          target: { value: nextVal, id, name },
          currentTarget: { value: nextVal, id, name },
        };
        onChange?.(synthetic);
        onValueChange?.(nextVal);
        setOpen(false);
        triggerRef.current?.focus();
      },
      [value, id, name, onChange, onValueChange],
    );

    const handleKeyDown = (e: React.KeyboardEvent) => {
      if (disabled) return;
      if (!open) {
        if (
          e.key === "Enter" ||
          e.key === " " ||
          e.key === "ArrowDown" ||
          e.key === "ArrowUp"
        ) {
          e.preventDefault();
          setOpen(true);
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIndex((prev) =>
          filteredOptions.length === 0
            ? 0
            : (prev + 1) % filteredOptions.length,
        );
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIndex((prev) =>
          filteredOptions.length === 0
            ? 0
            : (prev - 1 + filteredOptions.length) % filteredOptions.length,
        );
      } else if (e.key === "Enter") {
        e.preventDefault();
        const picked = filteredOptions[activeIndex];
        if (picked && !picked.disabled) {
          commitSelection(picked.value);
        }
      }
    };

    const portalTarget = typeof document !== "undefined" ? document.body : null;

    let flatIdx = -1;

    return (
      <span
        className={cn(
          "relative inline-flex max-w-full items-center",
          wrapperClassName,
        )}
      >
        <button
          ref={setMergedRef}
          id={id}
          name={name}
          type="button"
          data-value={selectedValue}
          aria-label={ariaLabel}
          aria-expanded={open}
          disabled={disabled}
          onClick={() => !disabled && setOpen((prev) => !prev)}
          onKeyDown={handleKeyDown}
          className={cn(SELECT_CLASS, "min-w-0", className)}
        >
          <span className="min-w-0 flex-1 truncate text-left">
            {selectedOption?.label ?? (selectedValue || placeholder)}
          </span>
          <ChevronDown
            aria-hidden="true"
            className={cn(
              "h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-180",
            )}
          />
        </button>

        {open &&
          portalTarget &&
          createPortal(
            <div
              ref={popoverRef}
              onKeyDown={handleKeyDown}
              style={{
                position: "fixed",
                top: coords.top,
                left: coords.left,
                width: coords.width,
                transform: coords.above ? "translateY(-100%)" : undefined,
                zIndex: 9999,
              }}
              className="overflow-hidden rounded-md border border-border bg-popover text-popover-foreground shadow-xl"
            >
              {isSearchable && (
                <div className="flex items-center gap-1.5 border-b border-border px-2.5 py-1.5">
                  <Search
                    aria-hidden="true"
                    className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                  />
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={query}
                    onChange={(e) => {
                      setQuery(e.target.value);
                      setActiveIndex(0);
                    }}
                    placeholder={searchPlaceholder}
                    className="h-6 w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
                  />
                </div>
              )}

              <div
                style={{
                  maxHeight: coords.maxHeight - (isSearchable ? 40 : 8),
                }}
                className="overflow-y-auto p-1"
              >
                {filteredOptions.length === 0 ? (
                  <div className="px-2.5 py-3 text-center text-xs text-muted-foreground">
                    No matching options
                  </div>
                ) : (
                  groupedSections.map((section) => (
                    <div
                      key={section.group ?? "__ungrouped__"}
                      className="mb-1 last:mb-0"
                    >
                      {section.group && (
                        <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                          {section.group}
                        </div>
                      )}
                      {section.items.map((opt) => {
                        flatIdx += 1;
                        const isSelected = opt.value === selectedValue;
                        const isHighlighted = flatIdx === activeIndex;
                        return (
                          <button
                            key={`${section.group ?? ""}:${opt.value}`}
                            type="button"
                            aria-pressed={isSelected}
                            disabled={opt.disabled}
                            onClick={() =>
                              !opt.disabled && commitSelection(opt.value)
                            }
                            className={cn(
                              "flex w-full items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-left text-xs transition-colors",
                              isHighlighted &&
                                "bg-accent text-accent-foreground",
                              !isHighlighted && "hover:bg-accent/70",
                              isSelected && "font-medium text-foreground",
                              opt.disabled && "cursor-not-allowed opacity-50",
                            )}
                          >
                            <span className="min-w-0 flex-1 truncate">
                              {opt.label}
                            </span>
                            {isSelected && (
                              <Check
                                aria-hidden="true"
                                className="h-3.5 w-3.5 shrink-0 text-primary"
                              />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  ))
                )}
              </div>
            </div>,
            portalTarget,
          )}
      </span>
    );
  },
);
Select.displayName = "Select";
