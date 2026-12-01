import type { diffLogicDocuments } from "../core";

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
  const hasChanges = sections.some(([key]) =>
    actions.some(([action]) => diff[key][action].length > 0),
  );
  if (!hasChanges)
    return <p className="text-sm text-muted-foreground">No logic changes.</p>;

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {sections.map(([key, label]) => {
        const changes = actions.filter(
          ([action]) => diff[key][action].length > 0,
        );
        if (!changes.length) return null;
        return (
          <section
            key={key}
            className="min-w-0 rounded-md border border-border p-3"
          >
            <h4 className="mb-1 font-medium">{label}</h4>
            {changes.map(([action, actionLabel]) => (
              <p key={action} className="break-words text-sm">
                <span className="text-muted-foreground">{actionLabel}</span>{" "}
                {diff[key][action].join(", ")}
              </p>
            ))}
          </section>
        );
      })}
    </div>
  );
}
