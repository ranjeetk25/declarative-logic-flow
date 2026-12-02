import { type FactCatalog, formatFactLabel } from "../core/catalog";
import type { LogicDocument } from "../core/types";

export { formatExitPortLabel, formatStateLabel } from "../core/explain";

export function formatOutputLabel(
  key: string,
  doc: Pick<LogicDocument, "interface"> | null | undefined,
  catalog?: FactCatalog,
  summaryLabel?: string,
): string {
  const definitions = doc?.interface.outputDefs;
  const authored =
    definitions && Object.hasOwn(definitions, key)
      ? definitions[key]?.label?.trim()
      : undefined;
  return authored || summaryLabel?.trim() || formatFactLabel(key, catalog);
}
