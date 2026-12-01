import { isForbiddenObjectKey } from "./canonical";
import { type FactCatalog, isSensitiveFact } from "./catalog";
import { Redacted } from "./observability";
import type { FactSnapshot } from "./ports";
import type {
  ExecutionTrace,
  LeafTrace,
  LogicDocument,
  StaticDiagnostic,
} from "./types";

const MASK = "***";
const own = (value: object, key: string) => Object.hasOwn(value, key);

function updateFactPath(
  value: Record<string, unknown>,
  path: readonly string[],
  replace: (value: unknown) => unknown,
): Record<string, unknown> {
  const [key, ...rest] = path;
  if (!key || isForbiddenObjectKey(key) || !own(value, key)) return value;
  if (!rest.length) return { ...value, [key]: replace(value[key]) };
  const child = value[key];
  if (!child || typeof child !== "object") return value;
  const redacted = updateFactPath(
    child as Record<string, unknown>,
    rest,
    replace,
  );
  if (redacted === child) return value;
  if (Array.isArray(child)) {
    return {
      ...value,
      [key]: Object.defineProperties(
        [...child],
        Object.getOwnPropertyDescriptors(redacted),
      ),
    };
  }
  return { ...value, [key]: redacted };
}

function mapSensitiveFacts(
  snapshot: FactSnapshot,
  catalog: FactCatalog,
  replace: (value: unknown) => unknown,
): FactSnapshot {
  const result = { ...snapshot };
  const sensitiveFacts = Object.values(catalog.facts)
    .filter(isSensitiveFact)
    .sort((left, right) => right.id.length - left.id.length);
  for (const fact of sensitiveFacts) {
    const values = result[fact.namespace];
    if (!values) continue;
    const shortKey = fact.id.slice(fact.namespace.length + 1);
    result[fact.namespace] = updateFactPath(
      updateFactPath(
        updateFactPath(values, [fact.id], replace),
        [shortKey],
        replace,
      ),
      shortKey.split("."),
      replace,
    );
  }
  return result;
}

export function redactFactSnapshot(
  snapshot: FactSnapshot,
  catalog: FactCatalog,
): FactSnapshot {
  return mapSensitiveFacts(snapshot, catalog, () => MASK);
}

export function protectFactSnapshot(
  snapshot: FactSnapshot,
  catalog: FactCatalog,
): FactSnapshot {
  return mapSensitiveFacts(snapshot, catalog, (value) =>
    value instanceof Redacted ? value : Redacted.make(value),
  );
}

export function redactExecutionTrace(
  trace: ExecutionTrace,
  catalog: FactCatalog,
): ExecutionTrace {
  function redactLeaf(leaf: LeafTrace): LeafTrace {
    if (!isSensitiveFact(catalog.facts[leaf.fact])) return leaf;
    const { detail: _detail, ...safe } = leaf;
    return {
      ...safe,
      actual: MASK,
      ...(Object.hasOwn(leaf, "expected") && { expected: MASK }),
    };
  }
  return {
    ...trace,
    steps: trace.steps.map((step) => ({
      ...step,
      leafTraces: step.leafTraces?.map(redactLeaf),
      rowTraces: step.rowTraces?.map((row) => ({
        ...row,
        cellTraces: row.cellTraces.map(redactLeaf),
      })),
      ruleTraces: step.ruleTraces?.map((rule) => ({
        ...rule,
        leafTraces: rule.leafTraces.map(redactLeaf),
      })),
      subflowTrace:
        step.subflowTrace && redactExecutionTrace(step.subflowTrace, catalog),
    })),
  };
}

export function redactStaticDiagnostics(
  diagnostics: readonly StaticDiagnostic[],
  catalog: FactCatalog,
): StaticDiagnostic[] {
  return diagnostics.map((diagnostic) => {
    if (
      diagnostic.factId &&
      isSensitiveFact(catalog.facts[diagnostic.factId])
    ) {
      return {
        ...diagnostic,
        message: `Sensitive fact diagnostic (${diagnostic.code}).`,
        gapSuggestion: undefined,
      };
    }
    if (!diagnostic.gapSuggestion) return diagnostic;
    const gapSuggestion = Object.fromEntries(
      Object.entries(diagnostic.gapSuggestion).filter(
        ([id, node]) => !isSensitiveFact(catalog.facts[node.fact ?? id]),
      ),
    );
    return {
      ...diagnostic,
      gapSuggestion: Object.keys(gapSuggestion).length
        ? gapSuggestion
        : undefined,
    };
  });
}

/** Remove snapshot-bearing vectors. Sensitive predicate literals cannot be shared. */
export function createShareableLogicDocument(
  document: LogicDocument,
  catalog?: FactCatalog,
): LogicDocument {
  function assertSafe(value: unknown): void {
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (
      typeof record.op === "string" &&
      typeof record.fact === "string" &&
      isSensitiveFact(catalog?.facts[record.fact]) &&
      ["value", "min", "max", "date", "minDate", "maxDate"].some((key) =>
        own(record, key),
      )
    ) {
      throw new Error(
        "This document contains a sensitive comparison literal and cannot be shared.",
      );
    }
    for (const child of Object.values(record)) assertSafe(child);
  }
  if (catalog) assertSafe(document.logic);
  return {
    ...document,
    contract: { ...document.contract, conformanceVectors: [] },
  };
}
