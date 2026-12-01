const MAX_DEPTH = 64;
const MAX_VALUES = 50_000;

/** Bound recursive work on JSON-compatible documents before traversing them. */
export function logicDocumentBudgetError(raw: unknown): string | undefined {
  const pending = [{ value: raw, depth: 0 }];
  let remaining = MAX_VALUES - 1;
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || current.value === null || typeof current.value !== "object")
      continue;
    if (current.depth >= MAX_DEPTH)
      return `Logic document nesting exceeds ${MAX_DEPTH} levels.`;

    const record = current.value as Readonly<Record<string, unknown>>;
    const depth = current.depth + 1;
    if (Array.isArray(record)) {
      remaining -= record.length;
      if (remaining >= 0) {
        for (const value of record) pending.push({ value, depth });
        continue;
      }
    } else {
      for (const key in record) {
        if (!Object.hasOwn(record, key)) continue;
        if (--remaining < 0) break;
        pending.push({ value: record[key], depth });
      }
      if (remaining >= 0) continue;
    }
    return "Logic document exceeds 50,000 values.";
  }
}
