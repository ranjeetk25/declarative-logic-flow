import {
  AlertTriangle,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  ExternalLink,
  Plus,
  Sparkles,
  Trash2,
} from "lucide-react";
import * as React from "react";
import type { CoverageReport } from "../contract";
import type {
  ConditionPredicate,
  DateOffsetUnit,
  DecisionTableStateNode,
  DerivedExpr,
  FactCatalog,
  HitPolicy,
  LogicDocument,
  LogicStateNode,
  StaticDiagnostic,
} from "../core";
import { describeConditionNode } from "../core/explain";
import { DerivedExprSchema, OutputExpressionsSchema } from "../schema";
import { ConditionBuilder, PredicateEditor } from "./ConditionBuilder";
import {
  addBranchRule,
  addDecisionTableColumn,
  addDecisionTableRow,
  addStepTransition,
  applyGapSuggestion,
  formatPredicateSummary,
  generateUniqueId,
  isForbiddenObjectKey,
  lookupRowCoverage,
  moveDecisionTableRow,
  removeBranchRule,
  removeDecisionTableColumn,
  removeDecisionTableRow,
  removeState,
  removeStepTransition,
  reorderDecisionTableColumn,
  setInitialState,
  stripForbiddenKeys,
  updateBranchRule,
  updateDecisionTableCell,
  updateDecisionTableHitPolicy,
  updateDecisionTableRow,
  updateState,
  updateStepTransition,
} from "./studioState";
import type { LogicStudioProps } from "./types";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "./ui/accordion";
import { Alert } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card";
import { cn } from "./ui/cn";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/collapsible";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { SELECT_CLASS, Select } from "./ui/select";
import { Switch } from "./ui/switch";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./ui/table";
import { Textarea } from "./ui/textarea";

// Shared SELECT_CLASS imported from ./ui/select

// ============================================================================
// Shared Compact Sub-Controls
// ============================================================================

interface JsonRecordInputProps {
  label: string;
  value: Readonly<Record<string, unknown>> | undefined;
  onChange: (next: Record<string, unknown> | undefined) => void;
  readOnly?: boolean;
  rows?: number;
}

function JsonRecordInput({
  label,
  value,
  onChange,
  readOnly = false,
  rows = 2,
}: JsonRecordInputProps): React.JSX.Element {
  const id = React.useId();
  const serialized = React.useMemo(
    () => (value ? JSON.stringify(value, null, 2) : "{}"),
    [value],
  );
  const [draft, setDraft] = React.useState(serialized);
  const [error, setError] = React.useState<string | null>(null);
  const focusedRef = React.useRef(false);
  const lastCommittedSerializedRef = React.useRef(serialized);

  React.useEffect(() => {
    if (
      focusedRef.current &&
      serialized === lastCommittedSerializedRef.current
    ) {
      return;
    }
    lastCommittedSerializedRef.current = serialized;
    setDraft(serialized);
    setError(null);
  }, [serialized]);

  const parseAndCommit = (raw: string, formatOnValid: boolean) => {
    if (readOnly) return;
    const trimmed = raw.trim();
    if (!trimmed) {
      lastCommittedSerializedRef.current = "{}";
      setError(null);
      if (formatOnValid) setDraft("{}");
      onChange(undefined);
      return;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        setError("Must be a JSON object");
        return;
      }
      const sanitized = stripForbiddenKeys(parsed as Record<string, unknown>);
      const nextSerialized = JSON.stringify(sanitized, null, 2);
      lastCommittedSerializedRef.current = nextSerialized;
      setError(null);
      onChange(sanitized);
      if (formatOnValid) setDraft(nextSerialized);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid JSON");
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-2">
        <Label htmlFor={id} className="text-[11px] text-muted-foreground">
          {label}
        </Label>
        {error && <span className="text-[10px] text-destructive">{error}</span>}
      </div>
      <Textarea
        id={id}
        rows={rows}
        value={draft}
        disabled={readOnly}
        onFocus={() => {
          focusedRef.current = true;
        }}
        onChange={(e) => {
          setDraft(e.target.value);
          parseAndCommit(e.target.value, false);
        }}
        onBlur={(e) => {
          focusedRef.current = false;
          parseAndCommit(e.target.value, true);
        }}
        className="min-h-[44px] font-mono text-[11px]"
      />
    </div>
  );
}

function OutputExpressionsInput({
  onChange,
  ...props
}: Omit<JsonRecordInputProps, "value" | "onChange"> & {
  value: Readonly<Record<string, DerivedExpr>> | undefined;
  onChange: (value: Record<string, DerivedExpr> | undefined) => void;
}): React.JSX.Element {
  return (
    <JsonRecordInput
      {...props}
      rows={props.value ? 8 : 2}
      onChange={(value) =>
        onChange(
          value === undefined
            ? undefined
            : OutputExpressionsSchema.parse(value),
        )
      }
    />
  );
}

interface StateTargetSelectProps {
  id?: string;
  ariaLabel?: string;
  value: string | undefined;
  stateIds: readonly string[];
  allowEmpty?: boolean;
  readOnly?: boolean;
  onChange: (target: string | undefined) => void;
}

function StateTargetSelect({
  id,
  ariaLabel = "Target state",
  value,
  stateIds,
  allowEmpty = false,
  readOnly = false,
  onChange,
}: StateTargetSelectProps): React.JSX.Element {
  const hasMissing = Boolean(value) && !stateIds.includes(value ?? "");
  return (
    <Select
      id={id}
      aria-label={ariaLabel}
      value={value ?? ""}
      disabled={readOnly}
      onChange={(e) => onChange(e.target.value || undefined)}
      className={SELECT_CLASS}
    >
      {allowEmpty && <option value="">(none / output-only)</option>}
      {stateIds.map((sid) => (
        <option key={sid} value={sid}>
          {sid}
        </option>
      ))}
      {hasMissing && value && <option value={value}>{value} (missing)</option>}
    </Select>
  );
}

interface StringMapEditorProps {
  title: string;
  entries: Readonly<Record<string, string>>;
  keyPlaceholder: string;
  valuePlaceholder: string;
  targetOptions?: readonly string[];
  readOnly?: boolean;
  onChange: (next: Record<string, string>) => void;
}

interface StringMapRowProps {
  title: string;
  entryKey: string;
  entryValue: string;
  entries: Readonly<Record<string, string>>;
  targetOptions?: readonly string[];
  readOnly: boolean;
  onRenameKey: (oldKey: string, newKey: string) => void;
  onChangeValue: (key: string, nextVal: string) => void;
  onRemoveKey: (key: string) => void;
}

function StringMapRow({
  title,
  entryKey,
  entryValue,
  entries,
  targetOptions,
  readOnly,
  onRenameKey,
  onChangeValue,
  onRemoveKey,
}: StringMapRowProps): React.JSX.Element {
  const [keyDraft, setKeyDraft] = React.useState(entryKey);
  const [keyError, setKeyError] = React.useState<string | null>(null);
  const focusedRef = React.useRef(false);

  React.useEffect(() => {
    if (!focusedRef.current) {
      setKeyDraft(entryKey);
      setKeyError(null);
    }
  }, [entryKey]);

  return (
    <div className="flex flex-col gap-0.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <Input
          aria-label={`${title} key ${entryKey}`}
          value={keyDraft}
          disabled={readOnly}
          onFocus={() => {
            focusedRef.current = true;
          }}
          onChange={(e) => {
            const nextKey = e.target.value;
            setKeyDraft(nextKey);
            const trimmed = nextKey.trim();
            if (
              isForbiddenObjectKey(nextKey) ||
              isForbiddenObjectKey(trimmed)
            ) {
              setKeyError("Reserved key name is not allowed.");
              return;
            }
            if (!trimmed) {
              setKeyError("Key cannot be empty.");
              return;
            }
            if (nextKey !== entryKey && Object.hasOwn(entries, nextKey)) {
              setKeyError("Duplicate key.");
              return;
            }
            setKeyError(null);
            if (nextKey !== entryKey) {
              onRenameKey(entryKey, nextKey);
            }
          }}
          onBlur={() => {
            focusedRef.current = false;
            if (keyError || !keyDraft.trim()) {
              setKeyDraft(entryKey);
              setKeyError(null);
            }
          }}
          className="h-7 w-40 font-mono text-xs"
        />
        <span className="text-xs text-muted-foreground">-&gt;</span>
        {targetOptions ? (
          <StateTargetSelect
            ariaLabel={`${title} target for ${entryKey}`}
            value={entryValue}
            stateIds={targetOptions}
            readOnly={readOnly}
            onChange={(nextTarget) => {
              if (!nextTarget) return;
              onChangeValue(entryKey, nextTarget);
            }}
          />
        ) : (
          <Input
            aria-label={`${title} value for ${entryKey}`}
            value={entryValue}
            disabled={readOnly}
            onChange={(e) => onChangeValue(entryKey, e.target.value)}
            className="h-7 flex-1 font-mono text-xs"
          />
        )}
        {!readOnly && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 px-1.5 text-destructive"
            onClick={() => onRemoveKey(entryKey)}
            aria-label={`Remove ${entryKey}`}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        )}
      </div>
      {keyError && (
        <span className="text-[10px] text-destructive">{keyError}</span>
      )}
    </div>
  );
}

function StringMapEditor({
  title,
  entries,
  keyPlaceholder,
  valuePlaceholder,
  targetOptions,
  readOnly = false,
  onChange,
}: StringMapEditorProps): React.JSX.Element {
  const [newKey, setNewKey] = React.useState("");
  const [newVal, setNewVal] = React.useState(targetOptions?.[0] ?? "");
  const [addError, setAddError] = React.useState<string | null>(null);
  const rowIdMapRef = React.useRef<Map<string, string>>(new Map());
  const nextRowSeqRef = React.useRef(0);
  const items = Object.entries(entries);

  for (const [k] of items) {
    if (!rowIdMapRef.current.has(k)) {
      nextRowSeqRef.current += 1;
      rowIdMapRef.current.set(k, `row_${nextRowSeqRef.current}`);
    }
  }

  React.useEffect(() => {
    const activeKeys = new Set(Object.keys(entries));
    for (const key of rowIdMapRef.current.keys()) {
      if (!activeKeys.has(key)) {
        rowIdMapRef.current.delete(key);
      }
    }
  }, [entries]);

  const handleRenameKey = (oldKey: string, newKeyName: string) => {
    if (
      readOnly ||
      isForbiddenObjectKey(newKeyName) ||
      isForbiddenObjectKey(newKeyName.trim())
    ) {
      return;
    }
    const existingRowId = rowIdMapRef.current.get(oldKey);
    if (existingRowId) {
      rowIdMapRef.current.delete(oldKey);
      rowIdMapRef.current.set(newKeyName, existingRowId);
    }
    const nextMap: Record<string, string> = {};
    for (const [ek, ev] of Object.entries(entries)) {
      if (isForbiddenObjectKey(ek)) continue;
      nextMap[ek === oldKey ? newKeyName : ek] = ev;
    }
    onChange(nextMap);
  };

  const handleChangeValue = (key: string, nextVal: string) => {
    if (readOnly || isForbiddenObjectKey(key)) return;
    onChange({ ...entries, [key]: nextVal });
  };

  const handleRemoveKey = (key: string) => {
    if (readOnly) return;
    rowIdMapRef.current.delete(key);
    const nextMap: Record<string, string> = {};
    for (const [ek, ev] of Object.entries(entries)) {
      if (ek !== key && !isForbiddenObjectKey(ek)) {
        nextMap[ek] = ev;
      }
    }
    onChange(nextMap);
  };

  const addPair = () => {
    if (readOnly) return;
    const k = newKey.trim();
    if (!k) {
      setAddError("Key cannot be empty.");
      return;
    }
    if (isForbiddenObjectKey(k)) {
      setAddError("Reserved key name is not allowed.");
      return;
    }
    if (Object.hasOwn(entries, k)) {
      setAddError(`Key "${k}" already exists.`);
      return;
    }
    setAddError(null);
    onChange({ ...entries, [k]: newVal.trim() });
    setNewKey("");
  };

  return (
    <div className="flex flex-col gap-2 rounded-md border border-border p-2.5">
      <div className="text-xs font-semibold">{title}</div>
      {items.length === 0 ? (
        <div className="text-xs italic text-muted-foreground">
          No entries configured.
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {items.map(([k, v]) => {
            const stableRowId = rowIdMapRef.current.get(k) ?? k;
            return (
              <StringMapRow
                key={stableRowId}
                title={title}
                entryKey={k}
                entryValue={v}
                entries={entries}
                targetOptions={targetOptions}
                readOnly={readOnly}
                onRenameKey={handleRenameKey}
                onChangeValue={handleChangeValue}
                onRemoveKey={handleRemoveKey}
              />
            );
          })}
        </div>
      )}

      {!readOnly && (
        <div className="flex flex-col gap-1 pt-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Input
              aria-label={`New ${title} key`}
              value={newKey}
              placeholder={keyPlaceholder}
              onChange={(e) => {
                setNewKey(e.target.value);
                if (addError) setAddError(null);
              }}
              className="h-7 w-40 font-mono text-xs"
            />
            {targetOptions ? (
              <StateTargetSelect
                ariaLabel={`New ${title} target`}
                value={newVal}
                stateIds={targetOptions}
                onChange={(nextTarget) => setNewVal(nextTarget ?? "")}
              />
            ) : (
              <Input
                aria-label={`New ${title} value`}
                value={newVal}
                placeholder={valuePlaceholder}
                onChange={(e) => setNewVal(e.target.value)}
                className="h-7 flex-1 font-mono text-xs"
              />
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 px-2 text-xs"
              onClick={addPair}
            >
              <Plus className="mr-1 h-3 w-3" />
              Add
            </Button>
          </div>
          {addError && (
            <span className="text-[10px] text-destructive">{addError}</span>
          )}
        </div>
      )}
    </div>
  );
}

// ============================================================================
// Decision Table Spreadsheet Editor
// ============================================================================

interface DecisionTableViewProps {
  doc: LogicDocument;
  stateId: string;
  table: DecisionTableStateNode;
  catalog: FactCatalog;
  stateIds: readonly string[];
  diagnostics: readonly StaticDiagnostic[];
  coverage: CoverageReport | null;
  readOnly: boolean;
  onChangeDocument: (next: LogicDocument) => void;
}

function DecisionTableView({
  doc,
  stateId,
  table,
  catalog,
  stateIds,
  diagnostics,
  coverage,
  readOnly,
  onChangeDocument,
}: DecisionTableViewProps): React.JSX.Element {
  const uid = React.useId();
  const [activeCell, setActiveCell] = React.useState<{
    rowId: string;
    colKey: string;
  } | null>(null);
  const [newColumnFact, setNewColumnFact] = React.useState("");

  const availableColumnFacts = React.useMemo(() => {
    const ids = new Set<string>([
      ...Object.keys(catalog.facts),
      ...(doc.logic.variables.derived ?? []),
    ]);
    return [...ids].filter((id) => !table.inputs.includes(id)).sort();
  }, [catalog.facts, doc.logic.variables.derived, table.inputs]);

  const prevStateIdRef = React.useRef(stateId);
  React.useEffect(() => {
    if (prevStateIdRef.current !== stateId) {
      prevStateIdRef.current = stateId;
      setActiveCell(null);
      return;
    }
    if (!activeCell) return;
    const rowExists = table.rows.some((r) => r.id === activeCell.rowId);
    const colExists = table.inputs.includes(activeCell.colKey);
    if (!rowExists || !colExists) {
      setActiveCell(null);
    }
  }, [stateId, table.rows, table.inputs, activeCell]);

  React.useEffect(() => {
    if (!newColumnFact || !availableColumnFacts.includes(newColumnFact)) {
      setNewColumnFact(availableColumnFacts[0] ?? "");
    }
  }, [availableColumnFacts, newColumnFact]);

  const gapDiagnostics = diagnostics.filter(
    (d) => d.stateId === stateId && d.gapSuggestion !== undefined,
  );

  const hitPolicyId = `${uid}-hit-policy`;
  const defaultTargetId = `${uid}-default-target`;
  const addColId = `${uid}-add-col`;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end gap-3 rounded-md border border-border bg-muted/20 p-2.5">
        <div className="flex flex-col gap-1">
          <Label htmlFor={hitPolicyId} className="text-[11px]">
            Hit Policy
          </Label>
          <Select
            id={hitPolicyId}
            value={table.hitPolicy}
            disabled={readOnly}
            onChange={(e) =>
              onChangeDocument(
                updateDecisionTableHitPolicy(
                  doc,
                  stateId,
                  e.target.value as HitPolicy,
                ),
              )
            }
            className={SELECT_CLASS}
          >
            <option value="FIRST">FIRST</option>
            <option value="UNIQUE">UNIQUE</option>
            <option value="COLLECT">COLLECT</option>
            <option value="PRIORITY">PRIORITY</option>
          </Select>
        </div>

        <div className="flex flex-col gap-1">
          <Label htmlFor={defaultTargetId} className="text-[11px]">
            Otherwise use
          </Label>
          <StateTargetSelect
            id={defaultTargetId}
            ariaLabel="Decision table default target"
            value={table.defaultTarget}
            stateIds={stateIds}
            allowEmpty
            readOnly={readOnly}
            onChange={(target) =>
              onChangeDocument(
                updateState(doc, stateId, { ...table, defaultTarget: target }),
              )
            }
          />
        </div>

        {!readOnly && (
          <>
            <div className="flex items-end gap-1.5">
              <div className="flex flex-col gap-1">
                <Label htmlFor={addColId} className="text-[11px]">
                  Add Column Fact
                </Label>
                <Select
                  id={addColId}
                  value={newColumnFact}
                  searchable
                  searchPlaceholder="Search facts..."
                  onChange={(e) => setNewColumnFact(e.target.value)}
                  className={cn(SELECT_CLASS, "max-w-[220px]")}
                >
                  {availableColumnFacts.length === 0 ? (
                    <option value="">All catalog facts added</option>
                  ) : (
                    (() => {
                      const groups = new Map<string, string[]>();
                      for (const factId of availableColumnFacts) {
                        const parts = factId.split(".");
                        const groupName =
                          parts.length >= 2
                            ? `${parts[0]}.${parts[1]}`
                            : (parts[0] ?? "other");
                        const arr = groups.get(groupName) ?? [];
                        arr.push(factId);
                        groups.set(groupName, arr);
                      }
                      return [...groups.entries()].map(([groupName, ids]) => (
                        <optgroup key={groupName} label={groupName}>
                          {ids.map((factId) => (
                            <option key={factId} value={factId}>
                              {catalog.facts[factId]?.label ?? factId} ({factId}
                              )
                            </option>
                          ))}
                        </optgroup>
                      ));
                    })()
                  )}
                </Select>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 px-2.5 text-xs"
                disabled={!newColumnFact}
                onClick={() =>
                  newColumnFact &&
                  onChangeDocument(
                    addDecisionTableColumn(doc, stateId, newColumnFact),
                  )
                }
              >
                <Plus className="mr-1 h-3.5 w-3.5" />
                Column
              </Button>
            </div>

            <Button
              type="button"
              size="sm"
              className="h-8 px-3 text-xs"
              onClick={() =>
                onChangeDocument(addDecisionTableRow(doc, stateId))
              }
            >
              <Plus className="mr-1 h-3.5 w-3.5" />
              Add Row
            </Button>
          </>
        )}
      </div>

      {gapDiagnostics.length > 0 && (
        <Alert variant="warning" role="note">
          <AlertTriangle aria-hidden="true" />
          <Collapsible>
            <CollapsibleTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="h-auto gap-1 px-1 py-1 text-sm [&[data-state=open]>svg]:rotate-180"
              >
                <ChevronDown aria-hidden="true" />
                {gapDiagnostics.length} uncovered domain{" "}
                {gapDiagnostics.length === 1 ? "gap" : "gaps"}
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent
              forceMount
              className="data-[state=closed]:hidden"
            >
              {gapDiagnostics.map((diag, idx) => (
                <div
                  key={`${diag.code}-${idx}`}
                  className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded border border-border bg-background p-2 text-xs"
                >
                  <div className="flex flex-col gap-0.5">
                    <span>{diag.message}</span>
                    {diag.gapSuggestion && (
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {Object.entries(diag.gapSuggestion)
                          .map(
                            ([col, pred]) =>
                              `${col}: ${formatPredicateSummary(pred, catalog)}`,
                          )
                          .join(" | ")}
                      </span>
                    )}
                  </div>
                  {!readOnly && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 px-2.5 text-xs"
                      onClick={() =>
                        onChangeDocument(applyGapSuggestion(doc, diag))
                      }
                    >
                      <Sparkles className="mr-1 h-3 w-3" />
                      Fill Gap Row
                    </Button>
                  )}
                </div>
              ))}
            </CollapsibleContent>
          </Collapsible>
        </Alert>
      )}

      <div className="rounded-md border">
        <Table className="w-full border-collapse text-left text-xs">
          <TableHeader className="bg-muted/40 text-[11px] font-semibold">
            <TableRow className="border-b border-border">
              <TableHead className="p-2">Row</TableHead>
              {table.hitPolicy === "PRIORITY" && (
                <TableHead className="p-2">Priority</TableHead>
              )}
              {table.inputs.map((colKey, colIdx) => {
                const def = catalog.facts[colKey];
                return (
                  <TableHead key={colKey} className="min-w-[160px] p-2">
                    <div className="flex items-center justify-between gap-1">
                      <div className="flex flex-col">
                        <span>{def?.label ?? colKey}</span>
                        <span className="font-mono text-[10px] font-normal text-muted-foreground">
                          {colKey}
                        </span>
                      </div>
                      {!readOnly && (
                        <div className="flex items-center gap-0.5">
                          <Button
                            variant="ghost"
                            size="sm"
                            type="button"
                            disabled={colIdx === 0}
                            onClick={() =>
                              onChangeDocument(
                                reorderDecisionTableColumn(
                                  doc,
                                  stateId,
                                  colIdx,
                                  colIdx - 1,
                                ),
                              )
                            }
                            aria-label={`Move column ${colKey} left`}
                            className="h-auto p-0 rounded p-0.5 hover:bg-accent disabled:opacity-30"
                          >
                            <ArrowLeft className="h-3 w-3" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            type="button"
                            disabled={colIdx === table.inputs.length - 1}
                            onClick={() =>
                              onChangeDocument(
                                reorderDecisionTableColumn(
                                  doc,
                                  stateId,
                                  colIdx,
                                  colIdx + 1,
                                ),
                              )
                            }
                            aria-label={`Move column ${colKey} right`}
                            className="h-auto p-0 rounded p-0.5 hover:bg-accent disabled:opacity-30"
                          >
                            <ArrowRight className="h-3 w-3" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            type="button"
                            onClick={() =>
                              onChangeDocument(
                                removeDecisionTableColumn(doc, stateId, colKey),
                              )
                            }
                            aria-label={`Remove column ${colKey}`}
                            className="h-auto p-0 rounded p-0.5 text-destructive hover:bg-destructive/10"
                          >
                            <Trash2 className="h-3 w-3" />
                          </Button>
                        </div>
                      )}
                    </div>
                  </TableHead>
                );
              })}
              <TableHead className="min-w-[130px] p-2">Target</TableHead>
              <TableHead className="min-w-[160px] p-2">Output</TableHead>
              {coverage && (
                <TableHead className="min-w-[120px] p-2">Coverage</TableHead>
              )}
              {!readOnly && <TableHead className="p-2">Actions</TableHead>}
            </TableRow>
          </TableHeader>

          <TableBody>
            {table.rows.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={
                    3 +
                    table.inputs.length +
                    (table.hitPolicy === "PRIORITY" ? 1 : 0) +
                    (coverage ? 1 : 0) +
                    (readOnly ? 0 : 1)
                  }
                  className="p-4 text-center text-xs text-muted-foreground"
                >
                  No rows yet. Add a row to define decision matrix rules.
                </TableCell>
              </TableRow>
            ) : (
              table.rows.map((row, rowIdx) => {
                const rowCov = lookupRowCoverage(coverage, stateId, row.id);
                const activeRowCell =
                  activeCell?.rowId === row.id ? activeCell.colKey : null;
                const activePredicate: ConditionPredicate = activeRowCell
                  ? (row.cells[activeRowCell] ?? {
                      op: "any",
                      fact: activeRowCell,
                    })
                  : { op: "any" };

                return (
                  <React.Fragment key={row.id}>
                    <TableRow
                      className={cn(
                        "border-b border-border align-top",
                        row.enabled === false && "opacity-50",
                      )}
                    >
                      <TableCell className="p-2">
                        <div className="flex flex-col gap-1">
                          <div className="flex items-center gap-1.5">
                            <Switch
                              aria-label={`Enable row ${row.id}`}
                              checked={row.enabled !== false}
                              disabled={readOnly}
                              onCheckedChange={(checked) =>
                                onChangeDocument(
                                  updateDecisionTableRow(doc, stateId, row.id, {
                                    enabled: checked,
                                  }),
                                )
                              }
                            />
                            <span className="font-mono text-[11px] font-semibold">
                              {row.id}
                            </span>
                          </div>
                          <Input
                            aria-label={`Row ${row.id} label`}
                            value={row.label ?? ""}
                            placeholder="Row label"
                            disabled={readOnly}
                            onChange={(e) =>
                              onChangeDocument(
                                updateDecisionTableRow(doc, stateId, row.id, {
                                  label: e.target.value || undefined,
                                }),
                              )
                            }
                            className="h-6 w-28 text-[11px]"
                          />
                        </div>
                      </TableCell>

                      {table.hitPolicy === "PRIORITY" && (
                        <TableCell className="p-2">
                          <Input
                            type="number"
                            aria-label={`Row ${row.id} priority`}
                            value={row.priority ?? 0}
                            disabled={readOnly}
                            onChange={(e) => {
                              const n = Number(e.target.value);
                              onChangeDocument(
                                updateDecisionTableRow(doc, stateId, row.id, {
                                  priority: Number.isFinite(n) ? n : 0,
                                }),
                              );
                            }}
                            className="h-7 w-16 text-xs"
                          />
                        </TableCell>
                      )}

                      {table.inputs.map((colKey) => {
                        const cell: ConditionPredicate = Object.hasOwn(
                          row.cells,
                          colKey,
                        )
                          ? (row.cells[colKey] ?? { op: "any", fact: colKey })
                          : { op: "any", fact: colKey };
                        const isOpen =
                          activeCell?.rowId === row.id &&
                          activeCell.colKey === colKey;

                        return (
                          <TableCell key={colKey} className="p-2">
                            <Button
                              variant="ghost"
                              size="sm"
                              type="button"
                              aria-expanded={isOpen}
                              onClick={() =>
                                setActiveCell(
                                  isOpen ? null : { rowId: row.id, colKey },
                                )
                              }
                              className={cn(
                                "h-auto p-0 w-full rounded-md border px-2 py-1 text-left text-[11px] transition-colors",
                                isOpen
                                  ? "border-primary bg-primary/10 font-medium"
                                  : "border-border bg-background hover:bg-accent",
                              )}
                            >
                              {formatPredicateSummary(cell, catalog)}
                            </Button>
                          </TableCell>
                        );
                      })}

                      <TableCell className="p-2">
                        <StateTargetSelect
                          ariaLabel={`Target for row ${row.id}`}
                          value={row.target}
                          stateIds={stateIds}
                          allowEmpty
                          readOnly={readOnly}
                          onChange={(target) =>
                            onChangeDocument(
                              updateDecisionTableRow(doc, stateId, row.id, {
                                target,
                              }),
                            )
                          }
                        />
                      </TableCell>

                      <TableCell className="p-2">
                        <JsonRecordInput
                          label={`Row ${row.id} output`}
                          value={row.output}
                          readOnly={readOnly}
                          rows={2}
                          onChange={(output) =>
                            onChangeDocument(
                              updateDecisionTableRow(doc, stateId, row.id, {
                                output,
                              }),
                            )
                          }
                        />
                        {(!readOnly || row.outputExpressions) && (
                          <OutputExpressionsInput
                            label="Computed output"
                            value={row.outputExpressions}
                            readOnly={readOnly}
                            onChange={(outputExpressions) =>
                              onChangeDocument(
                                updateDecisionTableRow(doc, stateId, row.id, {
                                  outputExpressions,
                                }),
                              )
                            }
                          />
                        )}
                      </TableCell>

                      {coverage && (
                        <TableCell className="p-2">
                          <div className="flex flex-col gap-1">
                            <Badge
                              variant={rowCov.isDead ? "warning" : "success"}
                              className="w-fit text-[10px]"
                            >
                              {rowCov.isDead
                                ? "0 hits (Dead)"
                                : `${rowCov.hits} hits`}
                            </Badge>
                            {rowCov.nearMisses > 0 && (
                              <Badge
                                variant="warning"
                                className="w-fit text-[10px]"
                              >
                                {rowCov.nearMisses} near-miss
                              </Badge>
                            )}
                          </div>
                        </TableCell>
                      )}

                      {!readOnly && (
                        <TableCell className="p-2">
                          <div className="flex items-center gap-0.5">
                            <Button
                              variant="ghost"
                              size="sm"
                              type="button"
                              disabled={rowIdx === 0}
                              onClick={() =>
                                onChangeDocument(
                                  moveDecisionTableRow(
                                    doc,
                                    stateId,
                                    rowIdx,
                                    rowIdx - 1,
                                  ),
                                )
                              }
                              aria-label={`Move row ${row.id} up`}
                              className="h-auto p-0 rounded p-1 hover:bg-accent disabled:opacity-30"
                            >
                              <ArrowUp className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              type="button"
                              disabled={rowIdx === table.rows.length - 1}
                              onClick={() =>
                                onChangeDocument(
                                  moveDecisionTableRow(
                                    doc,
                                    stateId,
                                    rowIdx,
                                    rowIdx + 1,
                                  ),
                                )
                              }
                              aria-label={`Move row ${row.id} down`}
                              className="h-auto p-0 rounded p-1 hover:bg-accent disabled:opacity-30"
                            >
                              <ArrowDown className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              type="button"
                              onClick={() =>
                                onChangeDocument(
                                  removeDecisionTableRow(doc, stateId, row.id),
                                )
                              }
                              aria-label={`Delete row ${row.id}`}
                              className="h-auto p-0 rounded p-1 text-destructive hover:bg-destructive/10"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
                        </TableCell>
                      )}
                    </TableRow>

                    {activeRowCell && (
                      <TableRow className="border-b border-border bg-muted/25">
                        <TableCell
                          colSpan={
                            3 +
                            table.inputs.length +
                            (table.hitPolicy === "PRIORITY" ? 1 : 0) +
                            (coverage ? 1 : 0) +
                            (readOnly ? 0 : 1)
                          }
                          className="p-3"
                        >
                          <div className="flex flex-col gap-2 rounded-lg border border-primary/40 bg-card p-3 shadow-sm">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-semibold">
                                Cell Editor — {row.id} /{" "}
                                {catalog.facts[activeRowCell]?.label ??
                                  activeRowCell}
                              </span>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="h-6 px-2 text-xs"
                                onClick={() => setActiveCell(null)}
                              >
                                Done
                              </Button>
                            </div>
                            <PredicateEditor
                              value={activePredicate}
                              fixedFact={activeRowCell}
                              catalog={catalog}
                              derivedFacts={doc.logic.variables.derived}
                              readOnly={readOnly}
                              onChange={(nextPred) =>
                                onChangeDocument(
                                  updateDecisionTableCell(
                                    doc,
                                    stateId,
                                    row.id,
                                    activeRowCell,
                                    nextPred,
                                  ),
                                )
                              }
                            />
                          </div>
                        </TableCell>
                      </TableRow>
                    )}
                  </React.Fragment>
                );
              })
            )}
          </TableBody>
        </Table>
      </div>

      <JsonRecordInput
        label="Decision Table defaultOutput"
        value={table.defaultOutput}
        readOnly={readOnly}
        onChange={(defaultOutput) =>
          onChangeDocument(
            updateState(doc, stateId, { ...table, defaultOutput }),
          )
        }
      />
      {(!readOnly || table.defaultOutputExpressions) && (
        <OutputExpressionsInput
          label="Computed default output"
          value={table.defaultOutputExpressions}
          readOnly={readOnly}
          onChange={(defaultOutputExpressions) =>
            onChangeDocument(
              updateState(doc, stateId, { ...table, defaultOutputExpressions }),
            )
          }
        />
      )}
    </div>
  );
}

// ============================================================================
// Compute Derived Expression Editor Helper
// ============================================================================

function defaultDerivedExpr(
  kind: DerivedExpr["kind"],
  fallbackFact: string,
): DerivedExpr {
  switch (kind) {
    case "fact":
      return { kind: "fact", fact: fallbackFact };
    case "const":
      return { kind: "const", value: 0 };
    case "sum":
      return { kind: "sum", inputs: [{ kind: "fact", fact: fallbackFact }] };
    case "weightedSum":
      return {
        kind: "weightedSum",
        terms: [{ fact: fallbackFact, weight: 1, defaultValue: 0 }],
      };
    case "clamp":
      return {
        kind: "clamp",
        expr: { kind: "fact", fact: fallbackFact },
        min: 0,
        max: 100,
      };
    case "coalesce":
      return {
        kind: "coalesce",
        inputs: [
          { kind: "fact", fact: fallbackFact },
          { kind: "const", value: 0 },
        ],
      };
    case "mapValue":
      return {
        kind: "mapValue",
        fact: fallbackFact,
        mapping: {},
        fallback: null,
      };
    case "dateAdd":
      return {
        kind: "dateAdd",
        fact: fallbackFact,
        days: { kind: "const", value: 0 },
      };
    case "nextWeekday":
      return { kind: "nextWeekday", fact: fallbackFact, weekday: 5 };
    case "dateBoundary":
      return {
        kind: "dateBoundary",
        fact: fallbackFact,
        unit: "week",
        boundary: "start",
      };
    case "dateDiff":
      return {
        kind: "dateDiff",
        fact: fallbackFact,
        unit: "calendarDays",
        timezone: "UTC",
      };
  }
}

interface DerivedExprJsonInputProps {
  ariaLabel: string;
  value: DerivedExpr;
  readOnly?: boolean;
  onChange: (next: DerivedExpr) => void;
}

function DerivedExprJsonInput({
  ariaLabel,
  value,
  readOnly = false,
  onChange,
}: DerivedExprJsonInputProps): React.JSX.Element {
  const serialized = React.useMemo(
    () => JSON.stringify(value, null, 2),
    [value],
  );
  const [draft, setDraft] = React.useState(serialized);
  const [error, setError] = React.useState<string | null>(null);
  const focusedRef = React.useRef(false);
  const lastCommittedSerializedRef = React.useRef(serialized);

  React.useEffect(() => {
    if (
      focusedRef.current &&
      serialized === lastCommittedSerializedRef.current
    ) {
      return;
    }
    lastCommittedSerializedRef.current = serialized;
    setDraft(serialized);
    setError(null);
  }, [serialized]);

  const validateAndCommit = (raw: string, formatOnValid: boolean) => {
    if (readOnly) return;
    try {
      const parsed: unknown = JSON.parse(raw);
      const sanitized = stripForbiddenKeys(parsed);
      const validated = DerivedExprSchema.safeParse(sanitized);
      if (!validated.success) {
        setError(
          validated.error.issues[0]?.message ?? "Invalid DerivedExpr JSON",
        );
        return;
      }
      const nextExpr = validated.data as DerivedExpr;
      const nextSerialized = JSON.stringify(nextExpr, null, 2);
      lastCommittedSerializedRef.current = nextSerialized;
      setError(null);
      if (formatOnValid) setDraft(nextSerialized);
      onChange(nextExpr);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid JSON");
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <Textarea
        rows={2}
        aria-label={ariaLabel}
        value={draft}
        disabled={readOnly}
        onFocus={() => {
          focusedRef.current = true;
        }}
        onChange={(e) => {
          setDraft(e.target.value);
          validateAndCommit(e.target.value, false);
        }}
        onBlur={(e) => {
          focusedRef.current = false;
          validateAndCommit(e.target.value, true);
        }}
        className="font-mono text-[11px]"
      />
      {error && <span className="text-[10px] text-destructive">{error}</span>}
    </div>
  );
}

// ============================================================================
// Main RuleMatrixEditor Component
// ============================================================================

export interface RuleMatrixEditorProps {
  doc: LogicDocument;
  stateId: string | null;
  catalog: FactCatalog;
  onChangeDocument: (next: LogicDocument) => void;
  diagnostics?: readonly StaticDiagnostic[];
  coverage?: CoverageReport | null;
  availableSubflows?: LogicStudioProps["availableSubflows"];
  onOpenSubflow?: LogicStudioProps["onOpenSubflow"];
  onSelectState?: (stateId: string) => void;
  readOnly?: boolean;
  className?: string;
}

/**
 * Inspector & editor for the currently selected state node:
 * supports N-dimensional `decisionTable`, `branch`, `compute`, `step`,
 * `subflow`, and `terminal` nodes.
 */
export function RuleMatrixEditor({
  doc,
  stateId,
  catalog,
  onChangeDocument,
  diagnostics = [],
  coverage = null,
  availableSubflows = [],
  onOpenSubflow,
  onSelectState,
  readOnly = false,
  className,
}: RuleMatrixEditorProps): React.JSX.Element {
  const uid = React.useId();
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const cancelDeleteRef = React.useRef<HTMLButtonElement>(null);
  const pendingBranchRule = React.useRef<string | undefined>(undefined);
  const [openBranchRules, setOpenBranchRules] = React.useState<{
    stateId: string;
    ruleIds: string[];
  } | null>(null);
  const stateIds = Object.keys(doc.logic.states);
  const resolvedStateId =
    stateId && Object.hasOwn(doc.logic.states, stateId)
      ? stateId
      : doc.logic.initialState;
  const state: LogicStateNode | undefined = doc.logic.states[resolvedStateId];
  const openRuleIds =
    openBranchRules?.stateId === resolvedStateId ? openBranchRules.ruleIds : [];

  if (!state) {
    return (
      <Card className={className}>
        <CardContent className="p-4 text-xs text-muted-foreground">
          Select a state node to inspect and edit its rules.
        </CardContent>
      </Card>
    );
  }

  const catalogFactIds = Object.keys(catalog.facts).sort();
  const firstFact = catalogFactIds[0] ?? "req.value";

  const renderStateSpecificBody = () => {
    switch (state.kind) {
      case "decisionTable":
        return (
          <DecisionTableView
            doc={doc}
            stateId={resolvedStateId}
            table={state}
            catalog={catalog}
            stateIds={stateIds}
            diagnostics={diagnostics}
            coverage={coverage}
            readOnly={readOnly}
            onChangeDocument={onChangeDocument}
          />
        );

      case "branch":
        return (
          <div key={resolvedStateId} className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs">
                <span className="font-semibold">
                  Rules ({state.rules.length})
                </span>
                <span className="text-muted-foreground">
                  First matching rule wins
                </span>
              </div>
              {!readOnly && (
                <Button
                  type="button"
                  size="sm"
                  className="h-7 px-2.5 text-xs"
                  onClick={() => {
                    const nextDocument = addBranchRule(doc, resolvedStateId);
                    const nextState =
                      nextDocument.logic.states[resolvedStateId];
                    const ruleId =
                      nextState?.kind === "branch"
                        ? nextState.rules.at(-1)?.id
                        : undefined;
                    if (ruleId) {
                      pendingBranchRule.current = ruleId;
                      setOpenBranchRules({
                        stateId: resolvedStateId,
                        ruleIds: [...openRuleIds, ruleId],
                      });
                    }
                    onChangeDocument(nextDocument);
                  }}
                >
                  <Plus className="mr-1 h-3.5 w-3.5" />
                  Add Rule
                </Button>
              )}
            </div>

            <Accordion
              type="multiple"
              value={openRuleIds}
              onValueChange={(ruleIds) =>
                setOpenBranchRules({ stateId: resolvedStateId, ruleIds })
              }
              className="grid gap-2"
            >
              {state.rules.map((rule, index) => (
                <AccordionItem
                  key={rule.id}
                  value={rule.id}
                  className="min-w-0 rounded-md border bg-card"
                >
                  <AccordionTrigger
                    ref={(element) => {
                      if (element && rule.id === pendingBranchRule.current) {
                        pendingBranchRule.current = undefined;
                        element.focus();
                      }
                    }}
                    className="grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2 rounded-md px-3 py-2.5 text-xs hover:bg-muted/50 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:grid-cols-[2rem_minmax(0,1fr)_minmax(10rem,1fr)_auto] [&>svg]:col-start-3 [&>svg]:row-start-1 sm:[&>svg]:col-start-4"
                  >
                    <span
                      aria-label={`Priority ${index + 1}`}
                      className="pt-0.5 font-mono tabular-nums text-muted-foreground"
                    >
                      {index + 1}
                    </span>
                    <span className="min-w-0 break-words">
                      <span className="font-medium">
                        {rule.label ?? rule.id}
                      </span>
                      {rule.enabled === false && (
                        <span className="ml-2 text-muted-foreground">
                          Disabled
                        </span>
                      )}
                      <span className="mt-0.5 block text-muted-foreground">
                        When {describeConditionNode(rule.when, catalog)}
                      </span>
                    </span>
                    <span className="col-start-2 row-start-2 min-w-0 break-words text-muted-foreground sm:col-start-3 sm:row-start-1 sm:pt-0.5">
                      Use{" "}
                      <span className="font-medium text-foreground">
                        {doc.logic.states[rule.target]?.label ?? rule.target}
                      </span>
                    </span>
                  </AccordionTrigger>
                  <AccordionContent
                    forceMount
                    style={
                      openRuleIds.includes(rule.id)
                        ? undefined
                        : { display: "none" }
                    }
                    className="flex flex-col gap-2 border-t p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <Switch
                          aria-label={`Enable rule ${rule.id}`}
                          checked={rule.enabled !== false}
                          disabled={readOnly}
                          onCheckedChange={(checked) =>
                            onChangeDocument(
                              updateBranchRule(doc, resolvedStateId, rule.id, {
                                enabled: checked,
                              }),
                            )
                          }
                        />
                        <Badge
                          variant="outline"
                          className="font-mono text-[11px]"
                        >
                          {rule.id}
                        </Badge>
                        <Input
                          aria-label={`Rule ${rule.id} label`}
                          value={rule.label ?? ""}
                          placeholder="Rule label"
                          disabled={readOnly}
                          onChange={(e) =>
                            onChangeDocument(
                              updateBranchRule(doc, resolvedStateId, rule.id, {
                                label: e.target.value || undefined,
                              }),
                            )
                          }
                          className="h-7 w-44 text-xs"
                        />
                        <span className="text-xs text-muted-foreground">
                          -&gt;
                        </span>
                        <StateTargetSelect
                          ariaLabel={`Target for rule ${rule.id}`}
                          value={rule.target}
                          stateIds={stateIds}
                          readOnly={readOnly}
                          onChange={(target) => {
                            if (!target) return;
                            onChangeDocument(
                              updateBranchRule(doc, resolvedStateId, rule.id, {
                                target,
                              }),
                            );
                          }}
                        />
                      </div>
                      {!readOnly && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="h-7 px-1.5 text-destructive"
                          aria-label={`Delete rule ${rule.id}`}
                          onClick={() =>
                            onChangeDocument(
                              removeBranchRule(doc, resolvedStateId, rule.id),
                            )
                          }
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      )}
                    </div>

                    <ConditionBuilder
                      value={rule.when}
                      catalog={catalog}
                      derivedFacts={doc.logic.variables.derived}
                      readOnly={readOnly}
                      onChange={(when) =>
                        onChangeDocument(
                          updateBranchRule(doc, resolvedStateId, rule.id, {
                            when,
                          }),
                        )
                      }
                    />

                    <JsonRecordInput
                      label={`Rule ${rule.id} output`}
                      value={rule.output}
                      readOnly={readOnly}
                      onChange={(output) =>
                        onChangeDocument(
                          updateBranchRule(doc, resolvedStateId, rule.id, {
                            output,
                          }),
                        )
                      }
                    />
                    {(!readOnly || rule.outputExpressions) && (
                      <OutputExpressionsInput
                        label="Computed output"
                        value={rule.outputExpressions}
                        readOnly={readOnly}
                        onChange={(outputExpressions) =>
                          onChangeDocument(
                            updateBranchRule(doc, resolvedStateId, rule.id, {
                              outputExpressions,
                            }),
                          )
                        }
                      />
                    )}
                  </AccordionContent>
                </AccordionItem>
              ))}
            </Accordion>

            <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/20 p-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <Label
                  htmlFor={`${uid}-branch-default`}
                  className="text-[11px]"
                >
                  Otherwise use
                </Label>
                <StateTargetSelect
                  id={`${uid}-branch-default`}
                  value={state.defaultTarget}
                  stateIds={stateIds}
                  readOnly={readOnly}
                  onChange={(defaultTarget) => {
                    if (!defaultTarget) return;
                    onChangeDocument(
                      updateState(doc, resolvedStateId, {
                        ...state,
                        defaultTarget,
                      }),
                    );
                  }}
                />
              </div>
              {(!readOnly ||
                state.defaultOutput ||
                state.defaultOutputExpressions) && (
                <Collapsible>
                  <CollapsibleTrigger asChild>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-auto gap-1 px-1 py-1 text-xs [&[data-state=open]>svg]:rotate-180"
                    >
                      <ChevronDown aria-hidden="true" />
                      Fallback output
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent
                    forceMount
                    className="mt-2 grid gap-2 md:grid-cols-2 data-[state=closed]:hidden"
                  >
                    <JsonRecordInput
                      label="Default Output"
                      value={state.defaultOutput}
                      readOnly={readOnly}
                      onChange={(defaultOutput) =>
                        onChangeDocument(
                          updateState(doc, resolvedStateId, {
                            ...state,
                            defaultOutput,
                          }),
                        )
                      }
                    />
                    {(!readOnly || state.defaultOutputExpressions) && (
                      <OutputExpressionsInput
                        label="Computed default output"
                        value={state.defaultOutputExpressions}
                        readOnly={readOnly}
                        onChange={(defaultOutputExpressions) =>
                          onChangeDocument(
                            updateState(doc, resolvedStateId, {
                              ...state,
                              defaultOutputExpressions,
                            }),
                          )
                        }
                      />
                    )}
                  </CollapsibleContent>
                </Collapsible>
              )}
            </div>
          </div>
        );

      case "compute":
        return (
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold">
                Derived Assignments ({state.assignments.length})
              </span>
              {!readOnly && (
                <Button
                  type="button"
                  size="sm"
                  className="h-7 px-2.5 text-xs"
                  onClick={() => {
                    const id = generateUniqueId(
                      "assign",
                      state.assignments.map((a) => a.id),
                    );
                    onChangeDocument(
                      updateState(doc, resolvedStateId, {
                        ...state,
                        assignments: [
                          ...state.assignments,
                          {
                            id,
                            key: `derived.${id}`,
                            expr: { kind: "fact", fact: firstFact },
                          },
                        ],
                      }),
                    );
                  }}
                >
                  <Plus className="mr-1 h-3.5 w-3.5" />
                  Add Assignment
                </Button>
              )}
            </div>

            {state.assignments.map((assign) => (
              <div
                key={assign.id}
                className="flex flex-col gap-2 rounded-md border border-border p-2.5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline" className="font-mono text-[11px]">
                    {assign.id}
                  </Badge>
                  <Input
                    aria-label={`Assignment ${assign.id} key`}
                    value={assign.key}
                    disabled={readOnly}
                    onChange={(e) =>
                      onChangeDocument(
                        updateState(doc, resolvedStateId, {
                          ...state,
                          assignments: state.assignments.map((a) =>
                            a.id === assign.id
                              ? { ...a, key: e.target.value }
                              : a,
                          ),
                        }),
                      )
                    }
                    className="h-7 w-48 font-mono text-xs"
                  />
                  <Select
                    aria-label={`Assignment ${assign.id} expression kind`}
                    value={assign.expr.kind}
                    disabled={readOnly}
                    onChange={(e) =>
                      onChangeDocument(
                        updateState(doc, resolvedStateId, {
                          ...state,
                          assignments: state.assignments.map((a) =>
                            a.id === assign.id
                              ? {
                                  ...a,
                                  expr: defaultDerivedExpr(
                                    e.target.value as DerivedExpr["kind"],
                                    firstFact,
                                  ),
                                }
                              : a,
                          ),
                        }),
                      )
                    }
                    className={SELECT_CLASS}
                  >
                    <option value="fact">fact</option>
                    <option value="const">const</option>
                    <option value="sum">sum</option>
                    <option value="weightedSum">weightedSum</option>
                    <option value="clamp">clamp</option>
                    <option value="coalesce">coalesce</option>
                    <option value="mapValue">mapValue</option>
                    <option value="dateDiff">dateDiff</option>
                    <option value="dateAdd">dateAdd</option>
                    <option value="nextWeekday">nextWeekday</option>
                    <option value="dateBoundary">dateBoundary</option>
                  </Select>

                  {assign.expr.kind === "fact" && (
                    <Input
                      aria-label={`Assignment ${assign.id} fact`}
                      value={assign.expr.fact}
                      disabled={readOnly}
                      onChange={(e) =>
                        onChangeDocument(
                          updateState(doc, resolvedStateId, {
                            ...state,
                            assignments: state.assignments.map((a) =>
                              a.id === assign.id
                                ? {
                                    ...a,
                                    expr: {
                                      kind: "fact",
                                      fact: e.target.value,
                                    },
                                  }
                                : a,
                            ),
                          }),
                        )
                      }
                      className="h-7 w-48 font-mono text-xs"
                    />
                  )}

                  {assign.expr.kind === "dateDiff" && (
                    <>
                      <Input
                        aria-label={`Assignment ${assign.id} date fact`}
                        value={assign.expr.fact}
                        disabled={readOnly}
                        onChange={(e) => {
                          if (assign.expr.kind !== "dateDiff") return;
                          const nextExpr: DerivedExpr = {
                            ...assign.expr,
                            fact: e.target.value,
                          };
                          onChangeDocument(
                            updateState(doc, resolvedStateId, {
                              ...state,
                              assignments: state.assignments.map((a) =>
                                a.id === assign.id
                                  ? { ...a, expr: nextExpr }
                                  : a,
                              ),
                            }),
                          );
                        }}
                        className="h-7 w-44 font-mono text-xs"
                      />
                      <Select
                        aria-label={`Assignment ${assign.id} date unit`}
                        value={assign.expr.unit}
                        disabled={readOnly}
                        onChange={(e) => {
                          if (assign.expr.kind !== "dateDiff") return;
                          const nextExpr: DerivedExpr = {
                            ...assign.expr,
                            unit: e.target.value as DateOffsetUnit,
                          };
                          onChangeDocument(
                            updateState(doc, resolvedStateId, {
                              ...state,
                              assignments: state.assignments.map((a) =>
                                a.id === assign.id
                                  ? { ...a, expr: nextExpr }
                                  : a,
                              ),
                            }),
                          );
                        }}
                        className={SELECT_CLASS}
                      >
                        <option value="calendarDays">calendarDays</option>
                        <option value="days">days</option>
                        <option value="hours">hours</option>
                      </Select>
                    </>
                  )}

                  {!readOnly && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="ml-auto h-7 px-1.5 text-destructive"
                      aria-label={`Remove assignment ${assign.id}`}
                      onClick={() =>
                        onChangeDocument(
                          updateState(doc, resolvedStateId, {
                            ...state,
                            assignments: state.assignments.filter(
                              (a) => a.id !== assign.id,
                            ),
                          }),
                        )
                      }
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>

                {assign.expr.kind !== "fact" &&
                  assign.expr.kind !== "dateDiff" && (
                    <DerivedExprJsonInput
                      ariaLabel={`Assignment ${assign.id} JSON`}
                      value={assign.expr}
                      readOnly={readOnly}
                      onChange={(nextExpr) =>
                        onChangeDocument(
                          updateState(doc, resolvedStateId, {
                            ...state,
                            assignments: state.assignments.map((a) =>
                              a.id === assign.id ? { ...a, expr: nextExpr } : a,
                            ),
                          }),
                        )
                      }
                    />
                  )}
              </div>
            ))}

            <div className="flex items-center gap-2">
              <Label htmlFor={`${uid}-compute-next`} className="text-[11px]">
                Next State
              </Label>
              <StateTargetSelect
                id={`${uid}-compute-next`}
                value={state.next}
                stateIds={stateIds}
                readOnly={readOnly}
                onChange={(next) => {
                  if (!next) return;
                  onChangeDocument(
                    updateState(doc, resolvedStateId, { ...state, next }),
                  );
                }}
              />
            </div>
          </div>
        );

      case "step":
        return (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Label htmlFor={`${uid}-step-screen`} className="text-[11px]">
                  Screen ID
                </Label>
                <Input
                  id={`${uid}-step-screen`}
                  value={state.screen ?? ""}
                  disabled={readOnly}
                  placeholder="screen_name"
                  onChange={(e) =>
                    onChangeDocument(
                      updateState(doc, resolvedStateId, {
                        ...state,
                        screen: e.target.value || undefined,
                      }),
                    )
                  }
                  className="h-8 w-56 text-xs"
                />
              </div>
              {!readOnly && (
                <Button
                  type="button"
                  size="sm"
                  className="h-7 px-2.5 text-xs"
                  onClick={() =>
                    onChangeDocument(addStepTransition(doc, resolvedStateId))
                  }
                >
                  <Plus className="mr-1 h-3.5 w-3.5" />
                  Add Transition
                </Button>
              )}
            </div>

            {state.transitions.map((tr) => (
              <div
                key={tr.id}
                className="flex flex-col gap-2 rounded-lg border border-border bg-muted/15 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="outline" className="font-mono text-[11px]">
                      {tr.id}
                    </Badge>
                    <Input
                      aria-label={`Transition ${tr.id} event`}
                      value={tr.event}
                      disabled={readOnly}
                      placeholder="EVENT_NAME"
                      onChange={(e) =>
                        onChangeDocument(
                          updateStepTransition(doc, resolvedStateId, tr.id, {
                            event: e.target.value,
                          }),
                        )
                      }
                      className="h-7 w-36 font-mono text-xs"
                    />
                    <span className="text-xs text-muted-foreground">-&gt;</span>
                    <StateTargetSelect
                      ariaLabel={`Transition ${tr.id} target`}
                      value={tr.target}
                      stateIds={stateIds}
                      readOnly={readOnly}
                      onChange={(target) => {
                        if (!target) return;
                        onChangeDocument(
                          updateStepTransition(doc, resolvedStateId, tr.id, {
                            target,
                          }),
                        );
                      }}
                    />
                    <div className="flex items-center gap-1">
                      <Switch
                        aria-label={`Guard condition for ${tr.id}`}
                        checked={Boolean(tr.when)}
                        disabled={readOnly}
                        onCheckedChange={(checked) =>
                          onChangeDocument(
                            updateStepTransition(doc, resolvedStateId, tr.id, {
                              when: checked
                                ? {
                                    op: "isSet",
                                    fact: firstFact,
                                  }
                                : undefined,
                            }),
                          )
                        }
                      />
                      <span className="text-[11px] text-muted-foreground">
                        Guard
                      </span>
                    </div>
                  </div>
                  {!readOnly && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-1.5 text-destructive"
                      aria-label={`Delete transition ${tr.id}`}
                      onClick={() =>
                        onChangeDocument(
                          removeStepTransition(doc, resolvedStateId, tr.id),
                        )
                      }
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>

                {tr.when && (
                  <ConditionBuilder
                    value={tr.when}
                    catalog={catalog}
                    derivedFacts={doc.logic.variables.derived}
                    readOnly={readOnly}
                    onChange={(when) =>
                      onChangeDocument(
                        updateStepTransition(doc, resolvedStateId, tr.id, {
                          when,
                        }),
                      )
                    }
                  />
                )}
                {(!readOnly || tr.outputExpressions) && (
                  <OutputExpressionsInput
                    label="Computed output"
                    value={tr.outputExpressions}
                    readOnly={readOnly}
                    onChange={(outputExpressions) =>
                      onChangeDocument(
                        updateStepTransition(doc, resolvedStateId, tr.id, {
                          outputExpressions,
                        }),
                      )
                    }
                  />
                )}
              </div>
            ))}

            <JsonRecordInput
              label="Step defaultOutput"
              value={state.defaultOutput}
              readOnly={readOnly}
              onChange={(defaultOutput) =>
                onChangeDocument(
                  updateState(doc, resolvedStateId, {
                    ...state,
                    defaultOutput,
                  }),
                )
              }
            />
            {(!readOnly || state.defaultOutputExpressions) && (
              <OutputExpressionsInput
                label="Computed default output"
                value={state.defaultOutputExpressions}
                readOnly={readOnly}
                onChange={(defaultOutputExpressions) =>
                  onChangeDocument(
                    updateState(doc, resolvedStateId, {
                      ...state,
                      defaultOutputExpressions,
                    }),
                  )
                }
              />
            )}
          </div>
        );

      case "subflow": {
        const selectSfId = `${uid}-subflow-pick`;
        return (
          <div className="flex flex-col gap-3">
            <div className="grid gap-2 rounded-md border border-border bg-muted/20 p-3 md:grid-cols-2">
              {availableSubflows.length > 0 && (
                <div className="flex flex-col gap-1">
                  <Label htmlFor={selectSfId} className="text-[11px]">
                    Available Subflows
                  </Label>
                  <Select
                    id={selectSfId}
                    value={state.flowRef.flowId}
                    disabled={readOnly}
                    onChange={(e) => {
                      const picked = availableSubflows.find(
                        (s) => s.id === e.target.value,
                      );
                      if (!picked) return;
                      onChangeDocument(
                        updateState(doc, resolvedStateId, {
                          ...state,
                          flowRef: {
                            flowId: picked.id,
                            version: String(picked.version),
                            pinnedLogicHash: picked.logicHash,
                          },
                        }),
                      );
                    }}
                    className={SELECT_CLASS}
                  >
                    {!availableSubflows.some(
                      (s) => s.id === state.flowRef.flowId,
                    ) && (
                      <option value={state.flowRef.flowId}>
                        {state.flowRef.flowId}
                      </option>
                    )}
                    {availableSubflows.map((sf) => (
                      <option key={sf.id} value={sf.id}>
                        {sf.name} ({sf.id} v{sf.version})
                      </option>
                    ))}
                  </Select>
                </div>
              )}

              <div className="flex flex-wrap items-end gap-2">
                <div className="flex min-w-[10rem] flex-1 flex-col gap-1">
                  <Label htmlFor={`${uid}-sf-flowid`} className="text-[11px]">
                    flowId
                  </Label>
                  <Input
                    id={`${uid}-sf-flowid`}
                    value={state.flowRef.flowId}
                    disabled={readOnly}
                    onChange={(e) =>
                      onChangeDocument(
                        updateState(doc, resolvedStateId, {
                          ...state,
                          flowRef: { ...state.flowRef, flowId: e.target.value },
                        }),
                      )
                    }
                    className="h-8 font-mono text-xs"
                  />
                </div>
                <div className="flex w-24 flex-col gap-1">
                  <Label htmlFor={`${uid}-sf-ver`} className="text-[11px]">
                    Version
                  </Label>
                  <Input
                    id={`${uid}-sf-ver`}
                    value={state.flowRef.version ?? ""}
                    disabled={readOnly}
                    placeholder="latest"
                    onChange={(e) =>
                      onChangeDocument(
                        updateState(doc, resolvedStateId, {
                          ...state,
                          flowRef: {
                            ...state.flowRef,
                            version: e.target.value || undefined,
                          },
                        }),
                      )
                    }
                    className="h-8 font-mono text-xs"
                  />
                </div>
                {onOpenSubflow && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-8 px-2.5 text-xs"
                    onClick={() =>
                      onOpenSubflow(state.flowRef.flowId, state.flowRef.version)
                    }
                  >
                    <ExternalLink className="mr-1 h-3.5 w-3.5" />
                    Open Subflow
                  </Button>
                )}
              </div>

              <div className="flex flex-col gap-1 md:col-span-2">
                <Label htmlFor={`${uid}-sf-hash`} className="text-[11px]">
                  Pinned Logic Hash
                </Label>
                <Input
                  id={`${uid}-sf-hash`}
                  value={state.flowRef.pinnedLogicHash ?? ""}
                  disabled={readOnly}
                  placeholder="sha256:..."
                  onChange={(e) =>
                    onChangeDocument(
                      updateState(doc, resolvedStateId, {
                        ...state,
                        flowRef: {
                          ...state.flowRef,
                          pinnedLogicHash: e.target.value || undefined,
                        },
                      }),
                    )
                  }
                  className="h-8 font-mono text-xs"
                />
              </div>
            </div>

            <StringMapEditor
              title="inputMap (childFactId -> parentFactId / literal)"
              entries={state.inputMap ?? {}}
              keyPlaceholder="child.factId"
              valuePlaceholder="parent.factId"
              readOnly={readOnly}
              onChange={(inputMap) =>
                onChangeDocument(
                  updateState(doc, resolvedStateId, { ...state, inputMap }),
                )
              }
            />

            <StringMapEditor
              title="outputRoutes (exitPort -> target state)"
              entries={state.outputRoutes}
              keyPlaceholder="EXIT_PORT"
              valuePlaceholder="target_state"
              targetOptions={stateIds}
              readOnly={readOnly}
              onChange={(outputRoutes) =>
                onChangeDocument(
                  updateState(doc, resolvedStateId, { ...state, outputRoutes }),
                )
              }
            />

            <div className="flex items-center gap-2">
              <Label htmlFor={`${uid}-sf-default`} className="text-[11px]">
                Default Target
              </Label>
              <StateTargetSelect
                id={`${uid}-sf-default`}
                value={state.defaultTarget}
                stateIds={stateIds}
                allowEmpty
                readOnly={readOnly}
                onChange={(defaultTarget) =>
                  onChangeDocument(
                    updateState(doc, resolvedStateId, {
                      ...state,
                      defaultTarget,
                    }),
                  )
                }
              />
            </div>

            <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/15 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold">
                  Playground / Test Stub
                </span>
                <div className="flex items-center gap-1.5">
                  <Switch
                    aria-label="Enable subflow stub"
                    checked={Boolean(state.stub?.enabled)}
                    disabled={readOnly}
                    onCheckedChange={(enabled) =>
                      onChangeDocument(
                        updateState(doc, resolvedStateId, {
                          ...state,
                          stub: {
                            enabled,
                            exitPort: state.stub?.exitPort ?? "DONE",
                            outcome: state.stub?.outcome ?? {},
                          },
                        }),
                      )
                    }
                  />
                  <span className="text-[11px] text-muted-foreground">
                    Stub Enabled
                  </span>
                </div>
              </div>
              {state.stub && (
                <div className="grid gap-2 md:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <Label htmlFor={`${uid}-stub-port`} className="text-[11px]">
                      Stub exitPort
                    </Label>
                    <Input
                      id={`${uid}-stub-port`}
                      value={state.stub.exitPort}
                      disabled={readOnly}
                      onChange={(e) => {
                        if (!state.stub) return;
                        onChangeDocument(
                          updateState(doc, resolvedStateId, {
                            ...state,
                            stub: { ...state.stub, exitPort: e.target.value },
                          }),
                        );
                      }}
                      className="h-8 font-mono text-xs"
                    />
                  </div>
                  <JsonRecordInput
                    label="Stub outcome"
                    value={state.stub.outcome}
                    readOnly={readOnly}
                    onChange={(outcome) => {
                      if (!state.stub) return;
                      onChangeDocument(
                        updateState(doc, resolvedStateId, {
                          ...state,
                          stub: { ...state.stub, outcome },
                        }),
                      );
                    }}
                  />
                </div>
              )}
            </div>
          </div>
        );
      }

      case "terminal":
        return (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <Label htmlFor={`${uid}-term-port`} className="text-[11px]">
                Exit Port
              </Label>
              <Input
                id={`${uid}-term-port`}
                value={state.exitPort}
                disabled={readOnly}
                onChange={(e) =>
                  onChangeDocument(
                    updateState(doc, resolvedStateId, {
                      ...state,
                      exitPort: e.target.value,
                    }),
                  )
                }
                className="h-8 max-w-xs font-mono text-xs"
              />
            </div>

            <JsonRecordInput
              label="Terminal Output"
              value={state.output}
              readOnly={readOnly}
              rows={3}
              onChange={(output) =>
                onChangeDocument(
                  updateState(doc, resolvedStateId, { ...state, output }),
                )
              }
            />
            {(!readOnly || state.outputExpressions) && (
              <OutputExpressionsInput
                label="Computed output"
                value={state.outputExpressions}
                readOnly={readOnly}
                onChange={(outputExpressions) =>
                  onChangeDocument(
                    updateState(doc, resolvedStateId, {
                      ...state,
                      outputExpressions,
                    }),
                  )
                }
              />
            )}
          </div>
        );
    }
  };

  return (
    <Card className={cn("overflow-hidden rounded-lg shadow-none", className)}>
      <CardHeader className="border-b border-border bg-muted/25 px-3 py-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-sm">
              {state.label ?? resolvedStateId}
            </CardTitle>
            <Badge variant="outline" className="font-mono text-[11px]">
              {resolvedStateId}
            </Badge>
            <Badge variant="secondary" className="text-[11px]">
              {state.kind}
            </Badge>
            {doc.logic.initialState === resolvedStateId && (
              <Badge variant="default" className="text-[11px]">
                Initial State
              </Badge>
            )}
          </div>

          {!readOnly && (
            <div className="flex flex-wrap items-center gap-2">
              <Input
                aria-label="State label"
                value={state.label ?? ""}
                placeholder="Display label"
                onChange={(e) =>
                  onChangeDocument(
                    updateState(doc, resolvedStateId, {
                      ...state,
                      label: e.target.value || undefined,
                    }),
                  )
                }
                className="h-8 w-44 max-w-full text-xs"
              />
              {doc.logic.initialState !== resolvedStateId && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-8 px-2.5 text-xs"
                  onClick={() =>
                    onChangeDocument(setInitialState(doc, resolvedStateId))
                  }
                >
                  Set Initial
                </Button>
              )}
              {stateIds.length > 1 && (
                <Dialog open={deleteOpen} onOpenChange={setDeleteOpen}>
                  <DialogTrigger asChild>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-8 border-danger/40 bg-danger/10 px-2.5 text-xs text-danger-foreground hover:bg-danger/20 hover:text-danger-foreground"
                    >
                      <Trash2 className="mr-1 h-3.5 w-3.5" />
                      Delete State
                    </Button>
                  </DialogTrigger>
                  <DialogContent
                    onOpenAutoFocus={(event) => {
                      event.preventDefault();
                      cancelDeleteRef.current?.focus();
                    }}
                  >
                    <DialogHeader>
                      <DialogTitle>Delete state?</DialogTitle>
                      <DialogDescription>
                        Delete {state.label ?? resolvedStateId} from this flow?
                      </DialogDescription>
                    </DialogHeader>
                    <DialogFooter>
                      <Button ref={cancelDeleteRef} variant="outline" onClick={() => setDeleteOpen(false)}>
                        Cancel
                      </Button>
                      <Button
                        variant="outline"
                        className="border-danger/40 bg-danger/10 text-danger-foreground hover:bg-danger/20 hover:text-danger-foreground"
                        onClick={() => {
                          const nextDoc = removeState(doc, resolvedStateId);
                          setDeleteOpen(false);
                          onChangeDocument(nextDoc);
                          onSelectState?.(nextDoc.logic.initialState);
                        }}
                      >
                        Delete State
                      </Button>
                    </DialogFooter>
                  </DialogContent>
                </Dialog>
              )}
            </div>
          )}
        </div>
      </CardHeader>

      <CardContent className="p-3">{renderStateSpecificBody()}</CardContent>
    </Card>
  );
}
