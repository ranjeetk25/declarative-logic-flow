import type { RuleTrace } from "../core";

export function traceEntryStatus(
  entry: Pick<RuleTrace, "enabled" | "matched" | "selected" | "skipped">,
): string {
  if (!entry.enabled) return "Disabled";
  if (entry.skipped) return "Skipped after earlier match";
  if (entry.selected) return "Selected";
  if (entry.matched) return "Matched";
  return "Did not match";
}
