import type { SemanticDiffChange, diffLogicDocuments } from "../core";
import type { StudioDraftChange } from "./studioDraft";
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
  ["nodes", "Steps"],
  ["edges", "Connections"],
  ["rules", "Rules"],
  ["facts", "Inputs and calculated values"],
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
  outcome_added: { label: "Outcome added", variant: "outline" },
  outcome_removed: { label: "Outcome removed", variant: "warning" },
  outcome_changed: { label: "Outcome changed", variant: "info" },
  initial_rule_added: { label: "Initial rule added", variant: "outline" },
  initial_rule_removed: { label: "Initial rule removed", variant: "warning" },
  initial_rule_changed: { label: "Initial rule changed", variant: "info" },
  transition_added: { label: "Transition added", variant: "outline" },
  transition_removed: { label: "Transition removed", variant: "warning" },
  transition_when_changed: {
    label: "Transition condition changed",
    variant: "info",
  },
  transition_changed: { label: "Transition changed", variant: "info" },
};

export function LogicDocumentDiff({
  diff,
  semanticChanges,
  compact = false,
}: {
  diff: ReturnType<typeof diffLogicDocuments>;
  semanticChanges?: readonly StudioDraftChange[];
  compact?: boolean;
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

  const structuralChanges =
    changes.length > 0 ? (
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
                <TableCell className="align-top font-medium">{label}</TableCell>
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
    ) : null;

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
                      <div className="font-medium">{item.summary}</div>
                      {item.parameters?.map((parameter) => (
                        <div className="mt-2 text-sm" key={parameter.outputKey}>
                          <div>{parameter.label}</div>
                          <DraftComparison
                            before={parameter.before}
                            after={parameter.after}
                          />
                        </div>
                      ))}
                      {(item.before !== undefined ||
                        item.after !== undefined) && (
                        <DraftComparison
                          before={item.before}
                          after={item.after}
                        />
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}

      {compact && structuralChanges && hasSemantic ? (
        <details className="rounded-md border border-border px-3 py-2">
          <summary className="cursor-pointer text-sm font-medium">
            Affected steps, rules and inputs
          </summary>
          <div className="mt-2 space-y-2">
            <p className="text-xs text-muted-foreground">
              A rule edit can also affect its step, connections, and the inputs
              or calculated values the flow uses.
            </p>
            {structuralChanges}
          </div>
        </details>
      ) : (
        structuralChanges
      )}
    </div>
  );
}

function DraftComparison({
  before,
  after,
}: {
  before?: string;
  after?: string;
}) {
  return (
    <dl className="mt-1 grid gap-x-4 gap-y-1 text-xs text-muted-foreground sm:grid-cols-2">
      {before !== undefined && (
        <div>
          <dt className="font-medium">Before</dt>
          <dd>{before}</dd>
        </div>
      )}
      {after !== undefined && (
        <div>
          <dt className="font-medium">After</dt>
          <dd>{after}</dd>
        </div>
      )}
    </dl>
  );
}
