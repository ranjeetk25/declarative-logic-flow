import type { SemanticDiffChange, diffLogicDocuments } from "../core";
import { Badge } from "./ui/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./ui/table";

const sections = [
  ["nodes", "Nodes"],
  ["edges", "Edges"],
  ["rules", "Rules"],
  ["facts", "Facts"],
] as const;

const actions = [
  ["added", "Added"],
  ["removed", "Removed"],
  ["changed", "Changed"],
] as const;

const semanticKindLabels: Record<
  SemanticDiffChange["kind"],
  { label: string; variant: "outline" | "info" | "warning" }
> = {
  metadata: { label: "Metadata", variant: "outline" },
  interface: { label: "Interface", variant: "info" },
  state_added: { label: "Step added", variant: "outline" },
  state_removed: { label: "Step removed", variant: "warning" },
  state_changed: { label: "Step changed", variant: "info" },
  rule_added: { label: "Rule added", variant: "outline" },
  rule_removed: { label: "Rule removed", variant: "warning" },
  rule_reordered: { label: "Rule reordered", variant: "info" },
  rule_when_changed: { label: "Condition changed", variant: "info" },
  rule_then_changed: { label: "Outcome changed", variant: "info" },
};

export function LogicDocumentDiff({
  diff,
  semanticChanges,
}: {
  diff: ReturnType<typeof diffLogicDocuments>;
  semanticChanges?: readonly SemanticDiffChange[];
}) {
  const changes = sections.flatMap(([key, label]) =>
    actions.flatMap(([action, actionLabel]) => {
      const entries = diff[key][action];
      return entries.length
        ? [{ key, label, action, actionLabel, entries }]
        : [];
    }),
  );

  const hasSemantic = Boolean(semanticChanges && semanticChanges.length > 0);
  if (changes.length === 0 && !hasSemantic) {
    return <p className="text-sm text-muted-foreground">No logic changes.</p>;
  }

  return (
    <div className="space-y-3">
      {hasSemantic && semanticChanges && (
        <div className="min-w-0 rounded-md border">
          <Table aria-label="Semantic logic changes" className="table-fixed">
            <TableHeader>
              <TableRow>
                <TableHead scope="col" className="w-32 sm:w-40">
                  Change type
                </TableHead>
                <TableHead scope="col">Summary</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {semanticChanges.map((item, index) => {
                const meta = semanticKindLabels[item.kind];
                return (
                  <TableRow
                    key={`${item.kind}:${item.stateId ?? ""}:${item.ruleId ?? ""}:${index}`}
                  >
                    <TableCell className="align-top">
                      <Badge variant={meta.variant}>{meta.label}</Badge>
                    </TableCell>
                    <TableCell className="whitespace-normal align-top [overflow-wrap:anywhere]">
                      <div>{item.summary}</div>
                      {(item.before !== undefined ||
                        item.after !== undefined) && (
                        <div className="mt-1 text-xs text-muted-foreground">
                          {item.before !== undefined && (
                            <span>Before: {item.before}</span>
                          )}
                          {item.before !== undefined &&
                            item.after !== undefined && <span> → </span>}
                          {item.after !== undefined && (
                            <span>After: {item.after}</span>
                          )}
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}

      {changes.length > 0 && (
        <div className="min-w-0 rounded-md border">
          <Table aria-label="Logic changes" className="table-fixed">
            <TableHeader>
              <TableRow>
                <TableHead scope="col" className="w-16 sm:w-24">
                  Area
                </TableHead>
                <TableHead scope="col" className="w-24 sm:w-32">
                  Change
                </TableHead>
                <TableHead scope="col">Items</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {changes.map(({ key, label, action, actionLabel, entries }) => (
                <TableRow key={`${key}:${action}`}>
                  <TableCell className="align-top font-medium">
                    {label}
                  </TableCell>
                  <TableCell className="align-top">
                    <Badge
                      variant={
                        action === "removed"
                          ? "warning"
                          : action === "changed"
                            ? "info"
                            : "outline"
                      }
                    >
                      {actionLabel}
                    </Badge>
                  </TableCell>
                  <TableCell className="whitespace-normal align-top [overflow-wrap:anywhere]">
                    {entries.join(", ")}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
