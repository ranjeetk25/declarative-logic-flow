import type { diffLogicDocuments } from "../core";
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

export function LogicDocumentDiff({
  diff,
}: {
  diff: ReturnType<typeof diffLogicDocuments>;
}) {
  const changes = sections.flatMap(([key, label]) =>
    actions.flatMap(([action, actionLabel]) => {
      const entries = diff[key][action];
      return entries.length
        ? [{ key, label, action, actionLabel, entries }]
        : [];
    }),
  );
  if (changes.length === 0)
    return <p className="text-sm text-muted-foreground">No logic changes.</p>;

  return (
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
  );
}
