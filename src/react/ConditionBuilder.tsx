import {
  Calendar,
  Info,
  Layers,
  Plus,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import * as React from "react";
import {
  type ConditionNode,
  type ConditionPredicate,
  type DateOffsetMode,
  type DateOffsetUnit,
  type FactCatalog,
  type FactDef,
  type FactValueType,
  MAX_CONDITION_DEPTH,
  type MissingPolicy,
  NOT_SET_SENTINEL,
  type ScalarPrimitive,
  formatFactLabel,
  humanizeIdentifier,
} from "../core";
import {
  DATE_OFFSET_PRESETS,
  buildDateOffsetPreset,
  detectDateOffsetPreset,
} from "./studioState";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { cn } from "./ui/cn";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { SELECT_CLASS, Select } from "./ui/select";
import { Switch } from "./ui/switch";

const COMMON_TIMEZONES = [
  "UTC",
  "Asia/Kolkata",
  "America/New_York",
  "Europe/London",
  "Asia/Singapore",
] as const;

const TECH_OPERATOR_GROUPS: ReadonlyArray<{
  label: string;
  options: ReadonlyArray<{ op: ConditionPredicate["op"]; label: string }>;
}> = [
  {
    label: "Universal",
    options: [
      { op: "any", label: "* (Any / Wildcard)" },
      { op: "isSet", label: "is set" },
      { op: "truthy", label: "is truthy" },
      { op: "falsy", label: "is falsy" },
      { op: "isValid", label: "has a valid value" },
      { op: "isNotSet", label: "is not set" },
    ],
  },
  {
    label: "Equality & Set",
    options: [
      { op: "eq", label: "equals (=)" },
      { op: "neq", label: "not equals (!=)" },
      { op: "in", label: "in list" },
      { op: "notIn", label: "not in list" },
    ],
  },
  {
    label: "Numeric",
    options: [
      { op: "gt", label: ">" },
      { op: "gte", label: ">=" },
      { op: "lt", label: "<" },
      { op: "lte", label: "<=" },
      { op: "between", label: "between" },
    ],
  },
  {
    label: "String & Collection",
    options: [
      { op: "contains", label: "contains" },
      { op: "notContains", label: "not contains" },
      { op: "startsWith", label: "starts with" },
      { op: "endsWith", label: "ends with" },
      { op: "regex", label: "matches regex" },
      { op: "containsAny", label: "contains any" },
      { op: "containsAll", label: "contains all" },
      { op: "isEmpty", label: "is empty" },
      { op: "isNotEmpty", label: "is not empty" },
    ],
  },
  {
    label: "Date & Relative Window",
    options: [
      { op: "relativeOffset", label: "relative date offset" },
      { op: "onCalendarDate", label: "on calendar date" },
      { op: "beforeDate", label: "before date" },
      { op: "afterDate", label: "after date" },
      { op: "dateBetween", label: "date between" },
    ],
  },
];

function getPlainOperatorLabel(
  op: ConditionPredicate["op"],
  valueType?: FactValueType,
): string {
  switch (op) {
    case "any":
      return "Any value";
    case "isSet":
      return "is set";
    case "isValid":
      return valueType === "date" ? "has a valid date" : "has a valid value";
    case "truthy":
      return valueType === "boolean" ? "is Yes" : "is provided";
    case "falsy":
      return valueType === "boolean" ? "is No" : "is not set";
    case "isNotSet":
      return "is not set";
    case "eq":
      return "is";
    case "neq":
      return "is not";
    case "in":
      return "is one of";
    case "notIn":
      return "is none of";
    case "gt":
      return ">";
    case "gte":
      return ">=";
    case "lt":
      return "<";
    case "lte":
      return "<=";
    case "between":
      return "between";
    case "contains":
      return "contains";
    case "notContains":
      return "does not contain";
    case "startsWith":
      return "starts with";
    case "endsWith":
      return "ends with";
    case "regex":
      return "matches pattern";
    case "containsAny":
      return "contains any";
    case "containsAll":
      return "contains all";
    case "isEmpty":
      return "is empty";
    case "isNotEmpty":
      return "is not empty";
    case "relativeOffset":
      return "relative date offset";
    case "onCalendarDate":
      return "on calendar date";
    case "beforeDate":
      return "before date";
    case "afterDate":
      return "after date";
    case "dateBetween":
      return "date between";
  }
}

function getOperatorGroups(
  advancedMode: boolean,
  valueType?: FactValueType,
): ReadonlyArray<{
  label: string;
  options: ReadonlyArray<{ op: ConditionPredicate["op"]; label: string }>;
}> {
  if (advancedMode) return TECH_OPERATOR_GROUPS;
  return TECH_OPERATOR_GROUPS.map((group) => ({
    label: group.label,
    options: group.options.map((opt) => ({
      op: opt.op,
      label: getPlainOperatorLabel(opt.op, valueType),
    })),
  }));
}

/**
 * Accessible info icon button displaying a catalog fact's `description` tooltip
 * when available; returns `null` when the fact has no description.
 */
export function FactDescriptionHint({
  factId,
  catalog,
  className,
}: {
  factId?: string;
  catalog?: FactCatalog;
  className?: string;
}): React.JSX.Element | null {
  const def = factId ? catalog?.facts[factId] : undefined;
  const desc = def?.description?.trim();
  if (!factId || !desc) return null;
  const label = formatFactLabel(factId, catalog);
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label={`About ${label}: ${desc}`}
      title={desc}
      className={cn(
        "h-5 w-5 shrink-0 text-muted-foreground hover:text-foreground",
        className,
      )}
    >
      <Info className="h-3.5 w-3.5" aria-hidden="true" />
    </Button>
  );
}

// Shared SELECT_CLASS imported from ./ui/select

interface CatalogFactOption {
  id: string;
  label: string;
  humanGroup: string;
  techGroup: string;
  def?: FactDef;
}

function resolveHumanFactGroup(id: string, def?: FactDef): string {
  if (def?.group) {
    return /^[\w]+(?:\.[\w]+)+$/.test(def.group)
      ? humanizeIdentifier(def.group)
      : def.group;
  }
  const parts = id.split(".");
  if (parts[0] === "db") {
    return parts.length >= 3 && parts[1]
      ? humanizeIdentifier(parts[1])
      : "Saved profile & cohort data";
  }
  if (parts[0] === "req") {
    return parts.length >= 3 && parts[1]
      ? humanizeIdentifier(parts[1])
      : "Scenario inputs";
  }
  if (parts[0] === "derived") {
    return "Calculated values";
  }
  return "Inputs";
}

function getCatalogFactList(
  catalog: FactCatalog,
  derivedFacts?: readonly string[],
): CatalogFactOption[] {
  const list: CatalogFactOption[] = [];
  for (const def of Object.values(catalog.facts)) {
    const parts = def.id.split(".");
    const techGroup =
      parts.length >= 2 ? `${parts[0]}.${parts[1]}` : (parts[0] ?? "other");
    list.push({
      id: def.id,
      label: formatFactLabel(def.id, catalog),
      humanGroup: resolveHumanFactGroup(def.id, def),
      techGroup,
      def,
    });
  }
  for (const derivedId of derivedFacts ?? []) {
    if (!Object.hasOwn(catalog.facts, derivedId)) {
      const normalizedId = derivedId.startsWith("derived.")
        ? derivedId
        : `derived.${derivedId}`;
      list.push({
        id: derivedId,
        label: formatFactLabel(normalizedId, catalog),
        humanGroup: "Calculated values",
        techGroup: "derived",
      });
    }
  }
  list.sort(
    (a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id),
  );
  return list;
}

function getDefaultFactId(
  catalog: FactCatalog,
  derivedFacts?: readonly string[],
): string {
  const facts = getCatalogFactList(catalog, derivedFacts);
  return facts[0]?.id ?? "req.value";
}

function defaultPredicateForOp(
  op: ConditionPredicate["op"],
  factId: string,
  factDef?: FactDef,
  defaultTimezone?: string,
): ConditionPredicate {
  const firstEnumVal = factDef?.allowedValues?.[0]?.value;
  switch (op) {
    case "any":
      return { op: "any", fact: factId || undefined };
    case "isSet":
    case "truthy":
    case "falsy":
    case "isValid":
    case "isNotSet":
    case "isEmpty":
    case "isNotEmpty":
      return { op, fact: factId };
    case "eq":
    case "neq": {
      const val: ScalarPrimitive =
        firstEnumVal ??
        (factDef?.valueType === "boolean"
          ? true
          : factDef?.valueType === "number"
            ? 0
            : "");
      return { op, fact: factId, value: val, missingPolicy: "failClosed" };
    }
    case "in":
    case "notIn":
      return {
        op,
        fact: factId,
        value: firstEnumVal !== undefined ? [firstEnumVal] : [],
        missingPolicy: "failClosed",
      };
    case "gt":
    case "gte":
    case "lt":
    case "lte":
      return { op, fact: factId, value: 0 };
    case "between":
      return {
        op: "between",
        fact: factId,
        min: 0,
        max: 100,
        minInclusive: true,
        maxInclusive: true,
      };
    case "contains":
    case "notContains":
    case "startsWith":
    case "endsWith":
    case "regex":
      return { op, fact: factId, value: "", ignoreCase: true };
    case "containsAny":
    case "containsAll":
      return {
        op,
        fact: factId,
        value: firstEnumVal !== undefined ? [firstEnumVal] : [],
      };
    case "relativeOffset":
      return buildDateOffsetPreset(
        "same_day",
        factId,
        defaultTimezone ?? "UTC",
      );
    case "onCalendarDate":
    case "beforeDate":
    case "afterDate":
      return {
        op,
        fact: factId || undefined,
        date: "2026-11-25",
        timezone: defaultTimezone,
      };
    case "dateBetween":
      return {
        op: "dateBetween",
        fact: factId || undefined,
        minDate: "2026-11-20",
        maxDate: "2026-11-30",
        timezone: defaultTimezone,
      };
  }
}

/** Coerce raw scalar text input according to catalog `valueType`. */
export function coerceScalarInput(
  raw: string,
  valueType?: FactValueType,
): ScalarPrimitive {
  if (raw === NOT_SET_SENTINEL) return NOT_SET_SENTINEL;
  if (valueType === "boolean") {
    if (raw === "true") return true;
    if (raw === "false") return false;
    if (raw === "null") return null;
    return raw;
  }
  if (valueType === "number") {
    if (raw === "null") return null;
    const num = Number(raw);
    if (raw.trim() !== "" && Number.isFinite(num)) {
      return Object.is(num, -0) ? 0 : num;
    }
    return raw;
  }
  if (valueType === undefined) {
    if (raw === "null") return null;
    if (raw === "true") return true;
    if (raw === "false") return false;
  }
  return raw;
}

interface NumericDraftInputProps {
  id?: string;
  ariaLabel?: string;
  value: number | null;
  nullable?: boolean;
  fallbackValue?: number;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  onCommit: (next: number | null) => void;
}

function NumericDraftInput({
  id,
  ariaLabel,
  value,
  nullable = false,
  fallbackValue = 0,
  placeholder,
  disabled = false,
  className,
  onCommit,
}: NumericDraftInputProps): React.JSX.Element {
  const propText =
    value === null
      ? ""
      : Number.isFinite(value)
        ? String(value)
        : String(fallbackValue);
  const [draft, setDraft] = React.useState(propText);
  const focusedRef = React.useRef(false);
  const lastCommittedPropRef = React.useRef<number | null>(value);

  React.useEffect(() => {
    if (focusedRef.current && value === lastCommittedPropRef.current) {
      return;
    }
    lastCommittedPropRef.current = value;
    setDraft(propText);
  }, [propText, value]);

  const isCompleteNumber = (trimmed: string): boolean =>
    /^-?\d+(?:\.\d+)?$/.test(trimmed);

  return (
    <Input
      id={id}
      type="text"
      inputMode="decimal"
      aria-label={ariaLabel}
      value={draft}
      placeholder={placeholder}
      disabled={disabled}
      onFocus={() => {
        focusedRef.current = true;
      }}
      onChange={(e) => {
        const raw = e.target.value;
        setDraft(raw);
        const trimmed = raw.trim();
        if (trimmed === "") {
          if (nullable) {
            lastCommittedPropRef.current = null;
            onCommit(null);
          }
          return;
        }
        if (isCompleteNumber(trimmed)) {
          const parsed = Number(trimmed);
          if (Number.isFinite(parsed)) {
            const normalized = Object.is(parsed, -0) ? 0 : parsed;
            lastCommittedPropRef.current = normalized;
            onCommit(normalized);
          }
        }
      }}
      onBlur={() => {
        focusedRef.current = false;
        const trimmed = draft.trim();
        if (trimmed === "") {
          if (nullable) {
            lastCommittedPropRef.current = null;
            setDraft("");
            onCommit(null);
          } else {
            lastCommittedPropRef.current = fallbackValue;
            setDraft(String(fallbackValue));
            onCommit(fallbackValue);
          }
          return;
        }
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed)) {
          const normalized = Object.is(parsed, -0) ? 0 : parsed;
          lastCommittedPropRef.current = normalized;
          setDraft(String(normalized));
          onCommit(normalized);
        } else {
          setDraft(propText);
        }
      }}
      className={className}
    />
  );
}

interface ScalarComparisonInputProps {
  ariaLabel: string;
  value: ScalarPrimitive;
  valueType?: FactValueType;
  disabled?: boolean;
  onChange: (next: ScalarPrimitive) => void;
}

function ScalarComparisonInput({
  ariaLabel,
  value,
  valueType,
  disabled = false,
  onChange,
}: ScalarComparisonInputProps): React.JSX.Element {
  const propText = value === null ? "null" : String(value);
  const [draft, setDraft] = React.useState(propText);
  const focusedRef = React.useRef(false);
  const lastCommittedPropRef = React.useRef<ScalarPrimitive>(value);

  React.useEffect(() => {
    if (focusedRef.current && value === lastCommittedPropRef.current) {
      return;
    }
    lastCommittedPropRef.current = value;
    setDraft(propText);
  }, [propText, value]);

  return (
    <Input
      aria-label={ariaLabel}
      value={valueType === "number" ? draft : propText}
      disabled={disabled}
      onFocus={() => {
        focusedRef.current = true;
      }}
      onChange={(e) => {
        const raw = e.target.value;
        if (valueType !== "number") {
          const coerced = coerceScalarInput(raw, valueType);
          lastCommittedPropRef.current = coerced;
          onChange(coerced);
          return;
        }
        setDraft(raw);
        const trimmed = raw.trim();
        if (raw === NOT_SET_SENTINEL) {
          lastCommittedPropRef.current = NOT_SET_SENTINEL;
          onChange(NOT_SET_SENTINEL);
          return;
        }
        if (raw === "null") {
          lastCommittedPropRef.current = null;
          onChange(null);
          return;
        }
        if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
          const num = Number(trimmed);
          if (Number.isFinite(num)) {
            const normalized = Object.is(num, -0) ? 0 : num;
            lastCommittedPropRef.current = normalized;
            onChange(normalized);
          }
        }
      }}
      onBlur={() => {
        focusedRef.current = false;
        if (valueType !== "number") return;
        const trimmed = draft.trim();
        if (
          trimmed === "" ||
          trimmed === "-" ||
          trimmed === "." ||
          trimmed === "-."
        ) {
          setDraft(propText);
          return;
        }
        const coerced = coerceScalarInput(trimmed, "number");
        if (
          typeof coerced === "number" ||
          coerced === null ||
          coerced === NOT_SET_SENTINEL
        ) {
          lastCommittedPropRef.current = coerced;
          setDraft(coerced === null ? "null" : String(coerced));
          onChange(coerced);
        } else {
          setDraft(propText);
        }
      }}
      className="h-8 w-36 text-xs"
    />
  );
}

function scalarKey(val: ScalarPrimitive): string {
  return `${typeof val}:${String(val)}`;
}

// ============================================================================
// Single Predicate Editor (Reused in Decision Table Cells & ConditionBuilder)
// ============================================================================

export interface PredicateEditorProps {
  value: ConditionPredicate;
  onChange: (next: ConditionPredicate) => void;
  catalog: FactCatalog;
  fixedFact?: string;
  derivedFacts?: readonly string[];
  advancedMode?: boolean;
  readOnly?: boolean;
  compact?: boolean;
  className?: string;
}

/** Visual editor for a single leaf `ConditionPredicate` (scalar, set, or date). */
export function PredicateEditor({
  value,
  onChange,
  catalog,
  fixedFact,
  derivedFacts,
  advancedMode = false,
  readOnly = false,
  compact = false,
  className,
}: PredicateEditorProps): React.JSX.Element {
  const uid = React.useId();
  const [chipDraft, setChipDraft] = React.useState("");

  const factList = React.useMemo(
    () => getCatalogFactList(catalog, derivedFacts),
    [catalog, derivedFacts],
  );

  const activeFactId =
    fixedFact ?? value.fact ?? getDefaultFactId(catalog, derivedFacts);
  const factDef = activeFactId ? catalog.facts[activeFactId] : undefined;

  const handleFactChange = (nextFact: string) => {
    if (readOnly) return;
    if (
      value.op === "onCalendarDate" ||
      value.op === "beforeDate" ||
      value.op === "afterDate" ||
      value.op === "dateBetween" ||
      value.op === "any"
    ) {
      onChange({ ...value, fact: nextFact || undefined });
      return;
    }
    onChange({ ...value, fact: nextFact });
  };

  const handleOpChange = (nextOp: ConditionPredicate["op"]) => {
    if (readOnly) return;
    const nextDef = activeFactId ? catalog.facts[activeFactId] : undefined;
    onChange(
      defaultPredicateForOp(
        nextOp,
        activeFactId,
        nextDef,
        catalog.defaultTimezone,
      ),
    );
  };

  const renderTimezoneControl = (
    currentTz: string | undefined,
    onTzChange: (tz: string | undefined) => void,
  ) => {
    const tzId = `${uid}-tz`;
    const tzVal = currentTz ?? catalog.defaultTimezone ?? "UTC";
    const isPreset = COMMON_TIMEZONES.some((tz) => tz === tzVal);

    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <Label htmlFor={tzId} className="text-[11px] text-muted-foreground">
          TZ
        </Label>
        <Select
          id={tzId}
          value={tzVal}
          disabled={readOnly}
          onChange={(e) => onTzChange(e.target.value || undefined)}
          className={SELECT_CLASS}
        >
          {COMMON_TIMEZONES.map((tz) => (
            <option key={tz} value={tz}>
              {tz}
            </option>
          ))}
          {!isPreset && <option value={tzVal}>{tzVal}</option>}
        </Select>
        <Input
          aria-label="Custom timezone"
          value={currentTz ?? ""}
          placeholder="Custom IANA tz"
          disabled={readOnly}
          onChange={(e) => onTzChange(e.target.value.trim() || undefined)}
          className="h-8 w-32 text-xs"
        />
      </div>
    );
  };

  const renderSetValueChips = (
    items: readonly ScalarPrimitive[],
    allowNotSet: boolean,
    onUpdate: (next: readonly ScalarPrimitive[]) => void,
  ) => {
    const hasNotSet = items.includes(NOT_SET_SENTINEL);
    const toggleItem = (candidate: ScalarPrimitive) => {
      if (readOnly) return;
      if (items.includes(candidate)) {
        onUpdate(items.filter((v) => v !== candidate));
      } else {
        onUpdate([...items, candidate]);
      }
    };

    const addDraftChip = () => {
      if (readOnly) return;
      const trimmed = chipDraft.trim();
      if (!trimmed) return;
      const coerced = coerceScalarInput(trimmed, factDef?.valueType);
      if (!items.includes(coerced)) {
        onUpdate([...items, coerced]);
      }
      setChipDraft("");
    };

    return (
      <div className="flex flex-col gap-2">
        {factDef?.allowedValues && factDef.allowedValues.length > 0 && (
          <div className="flex flex-wrap items-center gap-1">
            {factDef.allowedValues.map((opt) => {
              const active = items.includes(opt.value);
              return (
                <Button
                  variant="ghost"
                  size="sm"
                  key={opt.value}
                  type="button"
                  disabled={readOnly}
                  aria-pressed={active}
                  onClick={() => toggleItem(opt.value)}
                  className={cn(
                    "h-auto p-0 inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors",
                    active
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-background text-foreground hover:bg-accent",
                  )}
                >
                  <span>{opt.label}</span>
                  {opt.deprecated && (
                    <span className="text-[10px] opacity-75">(dep)</span>
                  )}
                </Button>
              );
            })}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-1">
          {allowNotSet && (
            <Button
              variant="ghost"
              size="sm"
              type="button"
              disabled={readOnly}
              aria-pressed={hasNotSet}
              onClick={() => toggleItem(NOT_SET_SENTINEL)}
              className={cn(
                "h-auto p-0 inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors",
                hasNotSet
                  ? "border-border bg-accent text-accent-foreground"
                  : "border-dashed border-border text-muted-foreground hover:bg-accent",
              )}
            >
              {NOT_SET_SENTINEL}
            </Button>
          )}
          {items.map((item) => (
            <Badge
              key={scalarKey(item)}
              variant={item === NOT_SET_SENTINEL ? "outline" : "secondary"}
              className="gap-1 pr-1 text-[11px]"
            >
              <span>{String(item)}</span>
              {!readOnly && (
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  aria-label={`Remove ${String(item)}`}
                  title={`Remove ${String(item)}`}
                  onClick={() => toggleItem(item)}
                  className="h-auto p-0 ml-0.5 rounded px-1 text-xs hover:bg-background/50"
                >
                  ×
                </Button>
              )}
            </Badge>
          ))}
        </div>

        {!readOnly && (
          <div className="flex items-center gap-1.5">
            <Input
              aria-label="Add list value"
              value={chipDraft}
              onChange={(e) => setChipDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addDraftChip();
                }
              }}
              placeholder="Add custom value..."
              className="h-7 w-40 text-xs"
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2 text-xs"
              onClick={addDraftChip}
            >
              Add
            </Button>
          </div>
        )}
      </div>
    );
  };

  const renderMissingPolicy = (
    policy: MissingPolicy | undefined,
    onPolicyChange: (next: MissingPolicy) => void,
  ) => {
    const policyId = `${uid}-missing-policy`;
    return (
      <div className="flex items-center gap-1.5">
        <Label htmlFor={policyId} className="text-[11px] text-muted-foreground">
          {advancedMode ? "Missing" : "If empty"}
        </Label>
        <Select
          id={policyId}
          value={policy ?? "failClosed"}
          disabled={readOnly}
          onChange={(e) => onPolicyChange(e.target.value as MissingPolicy)}
          className={SELECT_CLASS}
        >
          <option value="failClosed">
            {advancedMode ? "Do not match (failClosed)" : "Do not match"}
          </option>
          <option value="includeMissing">
            {advancedMode
              ? "Also match if empty (includeMissing)"
              : "Also match if empty"}
          </option>
        </Select>
      </div>
    );
  };

  const renderValueEditor = () => {
    switch (value.op) {
      case "any":
      case "isSet":
      case "truthy":
      case "falsy":
      case "isValid":
      case "isNotSet":
      case "isEmpty":
      case "isNotEmpty":
        return advancedMode ? (
          <Badge variant="outline" className="text-[11px]">
            {value.op === "any" ? "Matches any value" : `Operator: ${value.op}`}
          </Badge>
        ) : null;

      case "eq":
      case "neq": {
        const enumOpts = factDef?.allowedValues;
        const isNotSet = value.value === NOT_SET_SENTINEL;
        const defaultScalarForFact = (): ScalarPrimitive => {
          if (enumOpts && enumOpts.length > 0) {
            return enumOpts[0]?.value ?? "";
          }
          if (factDef?.valueType === "boolean") return true;
          if (factDef?.valueType === "number") return 0;
          return "";
        };
        const enumSelectVal =
          value.value === null ? "__null__" : String(value.value);
        const boolSelectVal =
          value.value === null ? "__null__" : String(value.value);
        return (
          <div className="flex flex-wrap items-center gap-2">
            {enumOpts && enumOpts.length > 0 ? (
              <Select
                aria-label="Enum comparison value"
                value={enumSelectVal}
                disabled={readOnly}
                onChange={(e) => {
                  const raw = e.target.value;
                  onChange({
                    ...value,
                    value: raw === "__null__" ? null : raw,
                  });
                }}
                className={SELECT_CLASS}
              >
                {enumOpts.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                    {opt.deprecated ? " (deprecated)" : ""}
                  </option>
                ))}
                <option value={NOT_SET_SENTINEL}>{NOT_SET_SENTINEL}</option>
                <option value="__null__">null</option>
                {typeof value.value === "string" &&
                  value.value !== NOT_SET_SENTINEL &&
                  value.value !== "__null__" &&
                  !enumOpts.some((o) => o.value === value.value) && (
                    <option value={value.value}>
                      {value.value === "" ? "(empty)" : value.value}
                    </option>
                  )}
              </Select>
            ) : factDef?.valueType === "boolean" ? (
              <Select
                aria-label="Boolean comparison value"
                value={boolSelectVal}
                disabled={readOnly}
                onChange={(e) => {
                  const raw = e.target.value;
                  onChange({
                    ...value,
                    value:
                      raw === "__null__"
                        ? null
                        : raw === NOT_SET_SENTINEL
                          ? NOT_SET_SENTINEL
                          : raw === "true",
                  });
                }}
                className={SELECT_CLASS}
              >
                <option value="true">true</option>
                <option value="false">false</option>
                <option value={NOT_SET_SENTINEL}>{NOT_SET_SENTINEL}</option>
                <option value="__null__">null</option>
                {value.value !== true &&
                  value.value !== false &&
                  value.value !== null &&
                  value.value !== NOT_SET_SENTINEL && (
                    <option value={String(value.value)}>
                      {value.value === "" ? "(empty)" : String(value.value)}
                    </option>
                  )}
              </Select>
            ) : (
              <ScalarComparisonInput
                ariaLabel="Comparison value"
                value={value.value}
                valueType={factDef?.valueType}
                disabled={readOnly}
                onChange={(nextVal) =>
                  onChange({
                    ...value,
                    value: nextVal,
                  })
                }
              />
            )}

            <Button
              variant="ghost"
              size="sm"
              type="button"
              disabled={readOnly}
              aria-pressed={isNotSet}
              onClick={() =>
                onChange({
                  ...value,
                  value: isNotSet ? defaultScalarForFact() : NOT_SET_SENTINEL,
                })
              }
              className={cn(
                "h-auto p-0 rounded-full border px-2 py-0.5 text-[11px] font-medium",
                isNotSet
                  ? "border-border bg-accent text-accent-foreground"
                  : "border-dashed border-border text-muted-foreground hover:bg-accent",
              )}
            >
              {NOT_SET_SENTINEL}
            </Button>

            {renderMissingPolicy(value.missingPolicy, (missingPolicy) =>
              onChange({ ...value, missingPolicy }),
            )}
          </div>
        );
      }

      case "in":
      case "notIn":
        return (
          <div className="flex flex-col gap-2">
            {renderSetValueChips(value.value, true, (nextVals) =>
              onChange({ ...value, value: nextVals }),
            )}
            {renderMissingPolicy(value.missingPolicy, (missingPolicy) =>
              onChange({ ...value, missingPolicy }),
            )}
          </div>
        );

      case "containsAny":
      case "containsAll":
        return renderSetValueChips(value.value, false, (nextVals) =>
          onChange({ ...value, value: nextVals }),
        );

      case "gt":
      case "gte":
      case "lt":
      case "lte":
        return (
          <NumericDraftInput
            ariaLabel="Numeric threshold"
            value={Number.isFinite(value.value) ? value.value : 0}
            fallbackValue={0}
            disabled={readOnly}
            onCommit={(next) => onChange({ ...value, value: next ?? 0 })}
            className="h-8 w-28 text-xs"
          />
        );

      case "between":
        return (
          <div className="flex flex-wrap items-center gap-2">
            <NumericDraftInput
              ariaLabel="Minimum"
              value={value.min}
              fallbackValue={0}
              disabled={readOnly}
              onCommit={(next) => onChange({ ...value, min: next ?? 0 })}
              className="h-8 w-24 text-xs"
            />
            <div className="flex items-center gap-1">
              <Switch
                aria-label="Minimum inclusive"
                checked={value.minInclusive !== false}
                disabled={readOnly}
                onCheckedChange={(checked) =>
                  onChange({ ...value, minInclusive: checked })
                }
              />
              <span className="text-[11px] text-muted-foreground">
                min incl
              </span>
            </div>
            <span className="text-xs text-muted-foreground">to</span>
            <NumericDraftInput
              ariaLabel="Maximum"
              value={value.max}
              fallbackValue={0}
              disabled={readOnly}
              onCommit={(next) => onChange({ ...value, max: next ?? 0 })}
              className="h-8 w-24 text-xs"
            />
            <div className="flex items-center gap-1">
              <Switch
                aria-label="Maximum inclusive"
                checked={value.maxInclusive !== false}
                disabled={readOnly}
                onCheckedChange={(checked) =>
                  onChange({ ...value, maxInclusive: checked })
                }
              />
              <span className="text-[11px] text-muted-foreground">
                max incl
              </span>
            </div>
          </div>
        );

      case "contains":
      case "notContains":
      case "startsWith":
      case "endsWith":
      case "regex":
        return (
          <div className="flex flex-wrap items-center gap-2">
            <Input
              aria-label={
                value.op === "regex" ? "Regex pattern" : "Substring value"
              }
              value={value.value}
              disabled={readOnly}
              onChange={(e) => onChange({ ...value, value: e.target.value })}
              placeholder={
                value.op === "regex" ? "e.g. ^onward|jodhpur$" : "Substring..."
              }
              className="h-8 w-44 text-xs"
            />
            <div className="flex items-center gap-1">
              <Switch
                aria-label="Ignore case"
                checked={Boolean(value.ignoreCase)}
                disabled={readOnly}
                onCheckedChange={(checked) =>
                  onChange({ ...value, ignoreCase: checked })
                }
              />
              <span className="text-[11px] text-muted-foreground">
                Ignore case
              </span>
            </div>
          </div>
        );

      case "relativeOffset": {
        const activePreset = detectDateOffsetPreset(value);
        const minId = `${uid}-rel-min`;
        const maxId = `${uid}-rel-max`;
        const unitId = `${uid}-rel-unit`;
        const modeId = `${uid}-rel-mode`;
        return (
          <div className="flex w-full flex-col gap-2 rounded-md border border-border bg-muted/30 p-2">
            <div className="flex flex-wrap items-center gap-1">
              <Calendar className="h-3.5 w-3.5 text-muted-foreground" />
              <span className="text-[11px] font-medium text-muted-foreground">
                Date Presets:
              </span>
              {DATE_OFFSET_PRESETS.map((preset) => (
                <Button
                  variant="ghost"
                  size="sm"
                  key={preset.id}
                  type="button"
                  disabled={readOnly}
                  title={preset.description}
                  aria-pressed={activePreset === preset.id}
                  onClick={() =>
                    onChange(
                      buildDateOffsetPreset(
                        preset.id,
                        value.fact,
                        value.timezone,
                      ),
                    )
                  }
                  className={cn(
                    "h-auto p-0 rounded border px-2 py-0.5 text-[11px] font-medium transition-colors",
                    activePreset === preset.id
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-background hover:bg-accent",
                  )}
                >
                  {preset.label}
                </Button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1">
                <Label htmlFor={minId} className="text-[11px]">
                  Min
                </Label>
                <NumericDraftInput
                  id={minId}
                  value={value.min}
                  nullable
                  placeholder="-∞"
                  disabled={readOnly}
                  onCommit={(next) =>
                    onChange({
                      ...value,
                      min: next,
                    })
                  }
                  className="h-7 w-20 text-xs"
                />
              </div>

              <div className="flex items-center gap-1">
                <Label htmlFor={maxId} className="text-[11px]">
                  Max
                </Label>
                <NumericDraftInput
                  id={maxId}
                  value={value.max}
                  nullable
                  placeholder="+∞"
                  disabled={readOnly}
                  onCommit={(next) =>
                    onChange({
                      ...value,
                      max: next,
                    })
                  }
                  className="h-7 w-20 text-xs"
                />
              </div>

              <div className="flex items-center gap-1">
                <Label htmlFor={unitId} className="text-[11px]">
                  Unit
                </Label>
                <Select
                  id={unitId}
                  value={value.unit}
                  disabled={readOnly}
                  onChange={(e) =>
                    onChange({
                      ...value,
                      unit: e.target.value as DateOffsetUnit,
                    })
                  }
                  className={SELECT_CLASS}
                >
                  <option value="calendarDays">calendarDays</option>
                  <option value="days">days</option>
                  <option value="hours">hours</option>
                </Select>
              </div>

              <div className="flex items-center gap-1">
                <Label htmlFor={modeId} className="text-[11px]">
                  Mode
                </Label>
                <Select
                  id={modeId}
                  value={value.mode ?? "window"}
                  disabled={readOnly}
                  onChange={(e) =>
                    onChange({
                      ...value,
                      mode: e.target.value as DateOffsetMode,
                    })
                  }
                  className={SELECT_CLASS}
                >
                  <option value="window">window</option>
                  <option value="elapsed">elapsed</option>
                </Select>
              </div>

              {renderTimezoneControl(value.timezone, (tz) =>
                onChange({ ...value, timezone: tz }),
              )}
            </div>
          </div>
        );
      }

      case "onCalendarDate":
      case "beforeDate":
      case "afterDate":
        return (
          <div className="flex flex-wrap items-center gap-2">
            <Input
              type="date"
              aria-label="Calendar date"
              value={value.date}
              disabled={readOnly}
              onChange={(e) => onChange({ ...value, date: e.target.value })}
              className="h-8 w-36 text-xs"
            />
            {renderTimezoneControl(value.timezone, (tz) =>
              onChange({ ...value, timezone: tz }),
            )}
          </div>
        );

      case "dateBetween":
        return (
          <div className="flex flex-wrap items-center gap-2">
            <Input
              type="date"
              aria-label="Start calendar date"
              value={value.minDate}
              disabled={readOnly}
              onChange={(e) => onChange({ ...value, minDate: e.target.value })}
              className="h-8 w-36 text-xs"
            />
            <span className="text-xs text-muted-foreground">to</span>
            <Input
              type="date"
              aria-label="End calendar date"
              value={value.maxDate}
              disabled={readOnly}
              onChange={(e) => onChange({ ...value, maxDate: e.target.value })}
              className="h-8 w-36 text-xs"
            />
            {renderTimezoneControl(value.timezone, (tz) =>
              onChange({ ...value, timezone: tz }),
            )}
          </div>
        );
    }
  };

  const factSelectId = `${uid}-fact`;
  const opSelectId = `${uid}-op`;
  const showFactSelector = !fixedFact;
  const currentFactUnknown =
    Boolean(value.fact) && !factList.some((f) => f.id === value.fact);

  const operatorGroups = React.useMemo(
    () => getOperatorGroups(advancedMode, factDef?.valueType),
    [advancedMode, factDef?.valueType],
  );
  const factDisplayTitle = activeFactId
    ? advancedMode
      ? `${formatFactLabel(activeFactId, catalog)} (${activeFactId})`
      : formatFactLabel(activeFactId, catalog)
    : undefined;

  return (
    <div
      className={cn(
        "flex flex-wrap items-start gap-2 rounded-md border border-border bg-card p-2",
        compact && "border-0 bg-transparent p-0",
        className,
      )}
    >
      {showFactSelector && (
        <div className="flex items-center gap-1" title={factDisplayTitle}>
          <Label htmlFor={factSelectId} className="sr-only">
            Input
          </Label>
          <Select
            id={factSelectId}
            value={value.fact ?? ""}
            disabled={readOnly}
            searchable
            searchPlaceholder="Search inputs..."
            onChange={(e) => handleFactChange(e.target.value)}
            className={cn(SELECT_CLASS, "max-w-[220px]")}
          >
            {(value.op === "any" ||
              value.op === "onCalendarDate" ||
              value.op === "beforeDate" ||
              value.op === "afterDate" ||
              value.op === "dateBetween") && (
              <option value="">
                {advancedMode ? "(clock.now / any)" : "(Current date / any)"}
              </option>
            )}
            {(() => {
              const groups = new Map<string, CatalogFactOption[]>();
              for (const f of factList) {
                const groupName = advancedMode ? f.techGroup : f.humanGroup;
                const arr = groups.get(groupName) ?? [];
                arr.push(f);
                groups.set(groupName, arr);
              }
              return [...groups.entries()].map(([groupName, items]) => (
                <optgroup key={groupName} label={groupName}>
                  {items.map((f) => (
                    <option key={f.id} value={f.id}>
                      {advancedMode
                        ? f.label !== f.id
                          ? `${f.label} (${f.id})`
                          : f.id
                        : f.label}
                      {f.def?.deprecated ? " (deprecated)" : ""}
                    </option>
                  ))}
                </optgroup>
              ));
            })()}
            {currentFactUnknown && value.fact && (
              <option value={value.fact}>
                {advancedMode
                  ? `${formatFactLabel(value.fact, catalog)} (${value.fact} · unregistered)`
                  : `${formatFactLabel(value.fact, catalog)} (unlisted)`}
              </option>
            )}
          </Select>
          <FactDescriptionHint factId={activeFactId} catalog={catalog} />
        </div>
      )}

      {!showFactSelector && (
        <FactDescriptionHint factId={activeFactId} catalog={catalog} />
      )}

      <div className="flex items-center gap-1">
        <Label htmlFor={opSelectId} className="sr-only">
          Operator
        </Label>
        <Select
          id={opSelectId}
          value={value.op}
          disabled={readOnly}
          onChange={(e) =>
            handleOpChange(e.target.value as ConditionPredicate["op"])
          }
          className={SELECT_CLASS}
        >
          {operatorGroups.map((group) => (
            <optgroup key={group.label} label={group.label}>
              {group.options.map((opt) => (
                <option key={opt.op} value={opt.op}>
                  {opt.label}
                </option>
              ))}
            </optgroup>
          ))}
        </Select>
      </div>

      {factDef?.deprecated && (
        <Badge variant="secondary" className="text-[10px]">
          Deprecated input
        </Badge>
      )}

      <div className="min-w-[140px] flex-1">{renderValueEditor()}</div>
    </div>
  );
}

// ============================================================================
// Recursive Condition AST Builder (all / anyGroup / not / leaf predicates)
// ============================================================================

export interface ConditionBuilderProps {
  value: ConditionNode;
  onChange: (next: ConditionNode) => void;
  catalog: FactCatalog;
  derivedFacts?: readonly string[];
  advancedMode?: boolean;
  readOnly?: boolean;
  depth?: number;
  onRemove?: () => void;
  className?: string;
}

/** Recursive AST editor supporting `all`, `anyGroup`, `not`, and leaf predicates. */
export function ConditionBuilder({
  value,
  onChange,
  catalog,
  derivedFacts,
  advancedMode = false,
  readOnly = false,
  depth = 1,
  onRemove,
  className,
}: ConditionBuilderProps): React.JSX.Element {
  const defaultFact = getDefaultFactId(catalog, derivedFacts);
  const atDepthLimit = depth >= MAX_CONDITION_DEPTH;

  if (value.op === "all" || value.op === "anyGroup") {
    const isAll = value.op === "all";
    const updateChild = (idx: number, nextChild: ConditionNode) => {
      const nextList = value.conditions.map((c, i) =>
        i === idx ? nextChild : c,
      );
      onChange({ ...value, conditions: nextList });
    };
    const removeChild = (idx: number) => {
      onChange({
        ...value,
        conditions: value.conditions.filter((_, i) => i !== idx),
      });
    };
    const addCondition = () => {
      onChange({
        ...value,
        conditions: [
          ...value.conditions,
          {
            op: "eq",
            fact: defaultFact,
            value: "",
            missingPolicy: "failClosed",
          },
        ],
      });
    };
    const addGroup = () => {
      if (atDepthLimit) return;
      onChange({
        ...value,
        conditions: [
          ...value.conditions,
          {
            op: isAll ? "anyGroup" : "all",
            conditions: [{ op: "isSet", fact: defaultFact }],
          },
        ],
      });
    };

    return (
      <div
        className={cn(
          "flex flex-col gap-2 rounded-lg border border-border bg-muted/20 p-2.5",
          className,
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Layers className="h-3.5 w-3.5 text-muted-foreground" />
            <Button
              type="button"
              size="sm"
              variant={isAll ? "default" : "outline"}
              className="h-7 px-2.5 text-[11px]"
              disabled={readOnly}
              onClick={() =>
                onChange({ op: "all", conditions: value.conditions })
              }
            >
              ALL (AND)
            </Button>
            <Button
              type="button"
              size="sm"
              variant={!isAll ? "default" : "outline"}
              className="h-7 px-2.5 text-[11px]"
              disabled={readOnly}
              onClick={() =>
                onChange({ op: "anyGroup", conditions: value.conditions })
              }
            >
              ANY (OR)
            </Button>
            <Badge variant="outline" className="text-[10px]">
              {value.conditions.length}{" "}
              {value.conditions.length === 1 ? "item" : "items"}
            </Badge>
          </div>

          {!readOnly && (
            <div className="flex flex-wrap items-center gap-1">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2 text-[11px]"
                onClick={addCondition}
              >
                <Plus className="mr-1 h-3 w-3" />
                Condition
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2 text-[11px]"
                disabled={atDepthLimit}
                onClick={addGroup}
              >
                <Plus className="mr-1 h-3 w-3" />
                Group
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2 text-[11px]"
                disabled={atDepthLimit}
                onClick={() => onChange({ op: "not", condition: value })}
              >
                NOT
              </Button>
              {onRemove && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-1.5 text-destructive"
                  onClick={onRemove}
                  aria-label="Remove group"
                  title="Remove group"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              )}
            </div>
          )}
        </div>

        {atDepthLimit && (
          <Alert variant="warning" role="note">
            <ShieldAlert aria-hidden="true" />
            <AlertTitle>Condition nesting limit reached</AlertTitle>
            <AlertDescription>
              Maximum condition nesting depth ({MAX_CONDITION_DEPTH}) reached.
            </AlertDescription>
          </Alert>
        )}

        <div className="flex flex-col gap-2 border-l-2 border-border pl-3">
          {value.conditions.length === 0 ? (
            <span className="text-xs italic text-muted-foreground">
              Empty group (evaluates vacuously {isAll ? "true" : "false"}).
            </span>
          ) : (
            value.conditions.map((child, idx) => (
              <ConditionBuilder
                key={`${depth}-${idx}-${child.op}`}
                value={child}
                onChange={(nextChild) => updateChild(idx, nextChild)}
                catalog={catalog}
                derivedFacts={derivedFacts}
                advancedMode={advancedMode}
                readOnly={readOnly}
                depth={depth + 1}
                onRemove={() => removeChild(idx)}
              />
            ))
          )}
        </div>
      </div>
    );
  }

  if (value.op === "not") {
    return (
      <div
        className={cn(
          "flex flex-col gap-2 rounded-lg border border-border bg-muted/50 p-2.5",
          className,
        )}
      >
        <div className="flex items-center justify-between gap-2">
          <Badge variant="secondary" className="text-[11px]">
            NOT (Negate)
          </Badge>
          {!readOnly && (
            <div className="flex items-center gap-1">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2 text-[11px]"
                onClick={() => onChange(value.condition)}
              >
                Unwrap
              </Button>
              {onRemove && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-1.5 text-destructive"
                  onClick={onRemove}
                  aria-label="Remove NOT group"
                  title="Remove NOT group"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
              )}
            </div>
          )}
        </div>
        <ConditionBuilder
          value={value.condition}
          onChange={(nextInner) =>
            onChange({ op: "not", condition: nextInner })
          }
          catalog={catalog}
          derivedFacts={derivedFacts}
          advancedMode={advancedMode}
          readOnly={readOnly}
          depth={depth + 1}
        />
      </div>
    );
  }

  return (
    <div className={cn("flex flex-col gap-1", className)}>
      <div className="flex min-w-0 flex-wrap items-start gap-1.5">
        <PredicateEditor
          value={value}
          onChange={onChange}
          catalog={catalog}
          derivedFacts={derivedFacts}
          advancedMode={advancedMode}
          readOnly={readOnly}
          className="min-w-0 flex-[1_1_14rem]"
        />
        {!readOnly && (
          <div className="flex max-w-full flex-wrap items-center gap-1">
            {!atDepthLimit && (
              <div className="flex flex-wrap items-center gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2 text-[10px]"
                  onClick={() => onChange({ op: "all", conditions: [value] })}
                >
                  +ALL
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2 text-[10px]"
                  onClick={() =>
                    onChange({ op: "anyGroup", conditions: [value] })
                  }
                >
                  +ANY
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 px-2 text-[10px]"
                  onClick={() => onChange({ op: "not", condition: value })}
                >
                  NOT
                </Button>
              </div>
            )}
            {onRemove && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-1.5 text-destructive"
                onClick={onRemove}
                aria-label="Remove condition"
                title="Remove condition"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
