import * as React from "react";
import { diffLogicDocuments } from "../core";
import { hasFlowCapability } from "../core/ports";
import type {
  ActivateVersionOptions,
  FlowAuditEntry,
  FlowCapability,
  FlowReleaseState,
  FlowTransition,
  FlowVersionRecord,
  LogicPromotionBundle,
  RuntimeMode,
} from "../core/ports";
import type { LogicDocument } from "../core/types";
import { LogicDocumentDiff } from "./LogicDocumentDiff";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { cn } from "./ui/cn";
import { Select } from "./ui/select";
import { Textarea } from "./ui/textarea";

export type FlowVersionSummary = Omit<FlowVersionRecord, "document"> & {
  isActive: boolean;
};

export interface VersionHistoryPanelProps {
  release: FlowReleaseState;
  versions: readonly FlowVersionSummary[];
  audit: readonly FlowAuditEntry[];
  dependents: readonly { flowId: string; version: number; logicHash: string }[];
  /** Effective active document when there is no published active version. */
  activeDocument?: LogicDocument | null;
  onLoadVersion: (version: number) => Promise<LogicDocument>;
  capability?: FlowCapability;
  onFork?: (version: number) => Promise<void>;
  onClone?: (version: number, newFlowId: string) => Promise<void>;
  onExportBundle?: (version: number) => Promise<LogicPromotionBundle>;
  onImportBundle?: (
    bundle: LogicPromotionBundle,
    reason: string,
  ) => Promise<void>;
  /** The host attaches the authenticated actor to these transitions. */
  onActivate?: (
    version: number,
    options: Pick<ActivateVersionOptions, "reason" | "expectedActiveVersion">,
  ) => Promise<void>;
  onSetRuntimeMode?: (
    mode: RuntimeMode,
    options: Pick<FlowTransition, "reason">,
  ) => Promise<void>;
  className?: string;
}

type VersionComparison = {
  from: number | null;
  to: number;
  diff: ReturnType<typeof diffLogicDocuments> | null;
};

const auditLabels: Record<FlowAuditEntry["action"], string> = {
  save_draft: "Draft saved",
  publish: "Published",
  activate: "Activated",
  rollback: "Rolled back",
  mode_change: "Runtime mode changed",
  bundle_import: "Bundle imported",
};

const versionLabel = (version: number | null) =>
  version === null ? "—" : `v${version}`;

const formatDate = (value: string) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(date);
};

/** Compare immutable versions, review transitions, and inspect audit history. */
export function VersionHistoryPanel(props: VersionHistoryPanelProps) {
  return <VersionHistory key={props.release.flowId} {...props} />;
}

function VersionHistory({
  release,
  versions,
  audit,
  dependents,
  activeDocument,
  onLoadVersion,
  onActivate,
  onSetRuntimeMode,
  capability = "releaser",
  onFork,
  onClone,
  onExportBundle,
  onImportBundle,
  className,
}: VersionHistoryPanelProps) {
  const { activeVersion, runtimeMode } = release;
  const fieldId = React.useId();
  const [baseline, setBaseline] = React.useState<number | "active">("active");
  const [comparison, setComparison] = React.useState<VersionComparison | null>(
    null,
  );
  const [activation, setActivation] = React.useState(false);
  const [mode, setMode] = React.useState<RuntimeMode>(runtimeMode);
  const [reason, setReason] = React.useState("");
  const [modeReason, setModeReason] = React.useState("");
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [message, setMessage] = React.useState<string | null>(null);
  const [bundle, setBundle] = React.useState("");
  const [bundleReason, setBundleReason] = React.useState("");
  const [cloneId, setCloneId] = React.useState("");
  const [cloneSource, setCloneSource] = React.useState<number | null>(null);
  const runAction = async (action: () => Promise<void>) => {
    setPending(true);
    setError(null);
    try {
      await action();
      setMessage("Action completed.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };

  const resetFeedback = () => {
    setError(null);
    setMessage(null);
  };

  const compare = async (version: number, prepareActivation: boolean) => {
    const from =
      prepareActivation || baseline === "active" ? activeVersion : baseline;
    resetFeedback();
    setComparison(null);
    setActivation(false);
    setReason("");
    setPending(true);
    try {
      const [previous, next] = await Promise.all([
        from === null ? activeDocument : onLoadVersion(from),
        onLoadVersion(version),
      ]);
      setComparison({
        from,
        to: version,
        diff: previous ? diffLogicDocuments(previous, next) : null,
      });
      setActivation(prepareActivation);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };

  const activate = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (
      !onActivate ||
      !comparison ||
      !activation ||
      pending ||
      comparison.from !== activeVersion ||
      !reason.trim()
    )
      return;
    resetFeedback();
    setPending(true);
    try {
      await onActivate(comparison.to, {
        reason: reason.trim(),
        expectedActiveVersion: activeVersion,
      });
      setActivation(false);
      setReason("");
      setMessage(`Activated ${versionLabel(comparison.to)}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };

  const changeMode = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (
      !onSetRuntimeMode ||
      mode === runtimeMode ||
      pending ||
      !modeReason.trim()
    )
      return;
    resetFeedback();
    setPending(true);
    try {
      await onSetRuntimeMode(mode, { reason: modeReason.trim() });
      setModeReason("");
      setMessage(`Runtime mode set to ${mode}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <section
      aria-label="Version and audit history"
      className={cn("mx-auto grid w-full max-w-7xl gap-5", className)}
    >
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight">
            Version history
          </h2>
          <p className="text-sm text-muted-foreground">
            Active {versionLabel(activeVersion)} · Runtime {runtimeMode}
          </p>
        </div>
        <a
          href="#version-audit-log"
          className="text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground"
        >
          View audit log
        </a>
      </div>
      <div className="flex flex-wrap items-start gap-x-6 gap-y-3 rounded-lg border border-border bg-card/50 p-3">
        {onSetRuntimeMode && hasFlowCapability(capability, "releaser") && (
          <form
            className="grid gap-2"
            onSubmit={(event) => void changeMode(event)}
          >
            <div className="grid w-fit gap-1 text-sm">
              <label htmlFor={`${fieldId}-runtime`}>Runtime mode</label>
              <Select
                id={`${fieldId}-runtime`}
                className="min-w-28"
                value={mode}
                disabled={pending}
                onValueChange={(value) => setMode(value as RuntimeMode)}
              >
                <option value="active">Active</option>
                <option value="shadow">Shadow</option>
                <option value="off">Off</option>
              </Select>
            </div>
            {mode !== runtimeMode && (
              <>
                <label htmlFor="modeReason" className="grid gap-1 text-sm">
                  Reason for mode change
                  <Textarea
                    required
                    id="modeReason"
                    value={modeReason}
                    onChange={(event) =>
                      setModeReason(event.currentTarget.value)
                    }
                  />
                </label>
                <Button
                  type="submit"
                  size="sm"
                  className="w-fit"
                  disabled={pending || !modeReason.trim()}
                >
                  Change runtime mode
                </Button>
              </>
            )}
          </form>
        )}
        {versions.length > 0 && (
          <div className="grid w-fit gap-1 text-sm">
            <label htmlFor={`${fieldId}-baseline`}>Compare against</label>
            <Select
              id={`${fieldId}-baseline`}
              className="min-w-36"
              value={baseline}
              disabled={pending}
              onValueChange={(value) => {
                setBaseline(value === "active" ? value : Number(value));
                setComparison(null);
                setActivation(false);
              }}
            >
              <option value="active">Active version</option>
              {versions.map(({ version }) => (
                <option key={version} value={version}>
                  {versionLabel(version)}
                </option>
              ))}
            </Select>
          </div>
        )}
      </div>
      {versions.length ? (
        <>
          <div className="overflow-hidden rounded-lg border border-border">
            <table className="block w-full text-left text-sm md:table">
              <thead className="hidden bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground md:table-header-group">
                <tr>
                  <th scope="col" className="p-2">
                    Version
                  </th>
                  <th scope="col" className="p-2">
                    Release notes
                  </th>
                  <th scope="col" className="p-2">
                    Validation
                  </th>
                  <th scope="col" className="p-2">
                    Published
                  </th>
                  <th scope="col" className="p-2">
                    Actions
                  </th>
                </tr>
              </thead>
              <tbody className="block md:table-row-group">
                {versions.map((version) => (
                  <tr
                    key={version.version}
                    className="grid gap-1 border-t border-border py-2 align-top md:table-row"
                  >
                    <td className="block px-2 md:table-cell md:py-2">
                      <span className="font-medium">
                        {versionLabel(version.version)}
                      </span>{" "}
                      {version.isActive && (
                        <Badge variant="secondary">Active</Badge>
                      )}
                      <details className="text-xs text-muted-foreground">
                        <summary className="cursor-pointer list-none underline underline-offset-2 [&::-webkit-details-marker]:hidden">
                          View hash
                        </summary>
                        <code className="block select-all break-all">
                          {version.logicHash}
                        </code>
                      </details>
                    </td>
                    <td className="block px-2 md:table-cell md:py-2">
                      {version.changelog || "No release notes."}
                    </td>
                    <td className="block px-2 md:table-cell md:py-2">
                      <span className="md:hidden">Validation: </span>
                      {version.parityStatus === "passed"
                        ? "Passed"
                        : version.parityStatus === "failed"
                          ? "Failed"
                          : "Not verified"}
                    </td>
                    <td className="block px-2 md:table-cell md:py-2">
                      <span className="md:hidden">Published by </span>
                      {version.createdBy || "—"}
                      <time
                        className="block text-xs text-muted-foreground"
                        dateTime={version.createdAt}
                      >
                        {formatDate(version.createdAt)}
                      </time>
                    </td>
                    <td className="block px-2 md:table-cell md:py-2">
                      <div className="flex flex-wrap gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={pending}
                          onClick={() => void compare(version.version, false)}
                        >
                          Compare {versionLabel(version.version)}
                        </Button>
                        {(onFork || onClone || onExportBundle) &&
                          hasFlowCapability(capability, "author") && (
                            <details>
                              <summary className="cursor-pointer px-2 py-1.5 text-muted-foreground hover:text-foreground">
                                More actions
                              </summary>
                              <div className="mt-2 grid gap-2">
                                {onFork &&
                                  hasFlowCapability(capability, "author") && (
                                    <Button
                                      type="button"
                                      size="sm"
                                      disabled={pending}
                                      onClick={() =>
                                        void runAction(() =>
                                          onFork(version.version),
                                        )
                                      }
                                    >
                                      Fork draft
                                    </Button>
                                  )}
                                {onClone &&
                                  hasFlowCapability(capability, "author") && (
                                    <Button
                                      type="button"
                                      size="sm"
                                      disabled={pending}
                                      onClick={() => {
                                        setCloneSource(version.version);
                                        setCloneId("");
                                      }}
                                    >
                                      Clone
                                    </Button>
                                  )}
                                {onClone && cloneSource === version.version && (
                                  <div className="grid gap-2">
                                    <label>
                                      New flow ID for clone
                                      <input
                                        className="block w-full rounded-md border border-input bg-background px-3 py-2"
                                        value={cloneId}
                                        onChange={(event) =>
                                          setCloneId(event.currentTarget.value)
                                        }
                                      />
                                    </label>
                                    <Button
                                      type="button"
                                      size="sm"
                                      disabled={pending || !cloneId.trim()}
                                      onClick={() =>
                                        void runAction(() =>
                                          onClone(
                                            version.version,
                                            cloneId.trim(),
                                          ),
                                        )
                                      }
                                    >
                                      Create clone
                                    </Button>
                                  </div>
                                )}
                                {onExportBundle &&
                                  hasFlowCapability(capability, "author") && (
                                    <Button
                                      type="button"
                                      size="sm"
                                      disabled={pending}
                                      onClick={() =>
                                        void runAction(async () =>
                                          setBundle(
                                            JSON.stringify(
                                              await onExportBundle(
                                                version.version,
                                              ),
                                              null,
                                              2,
                                            ),
                                          ),
                                        )
                                      }
                                    >
                                      Export signed bundle
                                    </Button>
                                  )}
                              </div>
                            </details>
                          )}
                        {onActivate &&
                          hasFlowCapability(capability, "releaser") &&
                          version.version !== activeVersion && (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              disabled={pending}
                              onClick={() =>
                                void compare(version.version, true)
                              }
                            >
                              {activeVersion !== null &&
                              version.version < activeVersion
                                ? "Review rollback"
                                : "Review activation"}
                            </Button>
                          )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : (
        <p className="text-sm text-muted-foreground">No published versions.</p>
      )}
      {comparison && (
        <div className="grid gap-3 rounded-md border border-border p-3">
          <h3 className="font-medium">
            {comparison.from === null
              ? "Active document"
              : versionLabel(comparison.from)}{" "}
            compared with {versionLabel(comparison.to)}
          </h3>
          {comparison.diff ? (
            <LogicDocumentDiff diff={comparison.diff} />
          ) : (
            <p className="text-sm text-muted-foreground">
              No active document to compare.
            </p>
          )}
          {activation && comparison.from !== activeVersion && (
            <p role="alert" className="text-sm text-destructive">
              The active version changed. Review this transition again.
            </p>
          )}
          {activation && comparison.from === activeVersion && (
            <form
              className="grid gap-3"
              onSubmit={(event) => void activate(event)}
            >
              <div>
                <h4 className="font-medium">Parent flows</h4>
                {dependents.length ? (
                  <ul className="list-inside list-disc text-sm">
                    {dependents.map(({ flowId, version, logicHash }) => (
                      <li key={`${flowId}:${version}:${logicHash}`}>
                        {flowId} {versionLabel(version)}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    No parent flows reference this flow.
                  </p>
                )}
              </div>
              <label htmlFor="activation-reason" className="grid gap-1 text-sm">
                Reason for{" "}
                {activeVersion !== null && comparison.to < activeVersion
                  ? "rollback"
                  : "activation"}
                <Textarea
                  required
                  id="activation-reason"
                  value={reason}
                  onChange={(event) => setReason(event.currentTarget.value)}
                />
              </label>
              <div className="flex gap-2">
                <Button
                  type="submit"
                  size="sm"
                  disabled={pending || !reason.trim()}
                >
                  {activeVersion !== null && comparison.to < activeVersion
                    ? "Roll back to"
                    : "Activate"}{" "}
                  {versionLabel(comparison.to)}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setActivation(false)}
                >
                  Cancel
                </Button>
              </div>
            </form>
          )}
        </div>
      )}
      {(onExportBundle ||
        (onImportBundle && hasFlowCapability(capability, "releaser"))) && (
        <details className="border-t border-border pt-3" open={Boolean(bundle)}>
          <summary className="cursor-pointer text-sm font-medium">
            Promotion bundle
          </summary>
          <div className="mt-2 grid gap-2">
            <Textarea
              aria-label="Signed promotion bundle"
              value={bundle}
              onChange={(e) => setBundle(e.currentTarget.value)}
            />
            {onImportBundle && hasFlowCapability(capability, "releaser") && (
              <>
                <label htmlFor="bundleReason">
                  Import reason
                  <Textarea
                    id="bundleReason"
                    value={bundleReason}
                    onChange={(e) => setBundleReason(e.currentTarget.value)}
                  />
                </label>
                <Button
                  type="button"
                  size="sm"
                  disabled={pending || !bundle.trim() || !bundleReason.trim()}
                  onClick={() =>
                    void runAction(async () => {
                      await onImportBundle(
                        JSON.parse(bundle),
                        bundleReason.trim(),
                      );
                    })
                  }
                >
                  Import verified bundle
                </Button>
              </>
            )}
          </div>
        </details>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {message && (
        <output className="text-sm text-muted-foreground">{message}</output>
      )}
      <section
        id="version-audit-log"
        aria-label="Audit log"
        className="border-t border-border pt-3"
      >
        <h3 className="font-medium">Audit log</h3>
        {audit.length ? (
          <ul className="divide-y divide-border">
            {audit.map((entry, index) => (
              <li
                key={`${entry.createdAt}:${entry.action}:${index}`}
                className="py-2 text-sm"
              >
                <strong>{auditLabels[entry.action]}</strong>{" "}
                <span>
                  {versionLabel(entry.fromVersion)} →{" "}
                  {versionLabel(entry.toVersion)}
                </span>{" "}
                <span>by {entry.actor}</span>
                <time
                  className="block text-xs text-muted-foreground"
                  dateTime={entry.createdAt}
                >
                  {formatDate(entry.createdAt)}
                </time>
                {entry.reason && <p>{entry.reason}</p>}
                {entry.logicHash && (
                  <code className="break-all text-xs text-muted-foreground">
                    {entry.logicHash}
                  </code>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">No audit events.</p>
        )}
      </section>
    </section>
  );
}
