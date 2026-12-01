import { Check, ChevronsUpDown } from "lucide-react";
import * as React from "react";
import { compileSafeRegex } from "../../core/safeRegex";
import { Button } from "./button";
import { cn } from "./cn";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "./command";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";
import {
  Select as RadixSelect,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "./radix-select";

export const SELECT_CLASS = "h-8 min-w-0 justify-between gap-2 px-2.5 text-xs";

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

function groupOptions(options: readonly SelectOption[]) {
  const groups = new Map<string | undefined, SelectOption[]>();
  for (const option of options) {
    const group = groups.get(option.group);
    if (group) group.push(option);
    else groups.set(option.group, [option]);
  }
  return [...groups];
}

function filterOptions(options: readonly SelectOption[], query: string) {
  const pattern = query.trim();
  if (!pattern) return options;
  const slashMatch = /^\/(.+)\/([gimsuy]*)$/.exec(pattern);
  const lower = pattern.toLowerCase();
  const matches =
    compileSafeRegex(slashMatch?.[1] ?? pattern, `${slashMatch?.[2] ?? ""}i`) ??
    ((text: string) => text.toLowerCase().includes(lower));
  return options.filter(
    ({ label, value, group }) =>
      matches(label) || matches(value) || (group && matches(group)),
  );
}

export const Select = React.forwardRef<HTMLButtonElement, SelectProps>(
  (
    {
      id,
      name,
      value,
      defaultValue,
      disabled,
      className,
      wrapperClassName,
      placeholder,
      searchPlaceholder = "Search options…",
      searchable,
      "aria-label": ariaLabel,
      onChange,
      onValueChange,
      options,
      children,
    },
    ref,
  ) => {
    const [open, setOpen] = React.useState(false);
    const [query, setQuery] = React.useState("");
    const [selection, setSelection] = React.useState(
      defaultValue === undefined ? "" : String(defaultValue),
    );
    const selected = value === undefined ? selection : String(value);
    const items = React.useMemo(
      () => options ?? collectOptionsFromChildren(children),
      [options, children],
    );
    const current = items.find((item) => item.value === selected);
    const searchEnabled = searchable ?? items.length > 5;
    const groups = React.useMemo(
      () => groupOptions(searchEnabled ? filterOptions(items, query) : items),
      [items, query, searchEnabled],
    );

    function changeSelection(next: string) {
      if (value === undefined) setSelection(next);
      const target = { id, name, value: next };
      onChange?.({ target, currentTarget: target });
      onValueChange?.(next);
    }

    function changeOpen(next: boolean) {
      setOpen(next);
      if (!next) setQuery("");
    }

    const trigger = {
      id,
      name,
      "aria-label": ariaLabel,
      "data-value": selected,
      className: cn(SELECT_CLASS, className),
    };

    return (
      <span
        className={cn("inline-flex max-w-full items-center", wrapperClassName)}
      >
        {searchEnabled ? (
          <Popover open={open} onOpenChange={changeOpen}>
            <PopoverTrigger asChild>
              <Button
                {...trigger}
                ref={ref}
                variant="outline"
                disabled={disabled}
              >
                <span className="truncate">
                  {current?.label ?? (selected || placeholder)}
                </span>
                <ChevronsUpDown className="size-4 shrink-0 opacity-50" />
              </Button>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              aria-label={ariaLabel}
              className="w-max min-w-[var(--radix-popover-trigger-width)] max-w-[var(--radix-popover-content-available-width)] p-0"
            >
              <Command label={ariaLabel ?? "Options"} shouldFilter={false}>
                <CommandInput
                  value={query}
                  onValueChange={setQuery}
                  placeholder={searchPlaceholder}
                />
                <CommandList className="max-h-[min(18rem,var(--radix-popover-content-available-height))]">
                  <CommandEmpty>No options found.</CommandEmpty>
                  {groups.map(([group, groupItems]) => (
                    <CommandGroup key={group ?? ""} heading={group}>
                      {groupItems.map((option) => (
                        <CommandItem
                          key={option.value}
                          value={`option:${option.value}`}
                          disabled={option.disabled}
                          onSelect={() => {
                            changeSelection(option.value);
                            changeOpen(false);
                          }}
                        >
                          <Check
                            aria-hidden="true"
                            className={cn(
                              "mr-2 size-4",
                              selected !== option.value && "opacity-0",
                            )}
                          />
                          {option.label}
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  ))}
                </CommandList>
              </Command>
            </PopoverContent>
          </Popover>
        ) : (
          <RadixSelect
            disabled={disabled}
            value={current ? `option:${selected}` : ""}
            onValueChange={(next) =>
              changeSelection(next.slice("option:".length))
            }
          >
            <SelectTrigger
              {...trigger}
              ref={ref}
              className={cn(SELECT_CLASS, "w-auto", className)}
            >
              <SelectValue placeholder={selected || placeholder}>
                {current?.label}
              </SelectValue>
            </SelectTrigger>
            <SelectContent position="popper" align="start">
              {groups.map(([group, groupItems]) => (
                <SelectGroup key={group ?? ""}>
                  {group && <SelectLabel>{group}</SelectLabel>}
                  {groupItems.map((option) => (
                    <SelectItem
                      key={option.value}
                      value={`option:${option.value}`}
                      disabled={option.disabled}
                    >
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectGroup>
              ))}
            </SelectContent>
          </RadixSelect>
        )}
      </span>
    );
  },
);
Select.displayName = "Select";
