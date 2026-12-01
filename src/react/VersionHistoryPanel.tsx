import { ChevronDown } from "lucide-react";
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

const runtimeLabels: Record<RuntimeMode, string> = {
  active: "Active",
  shadow: "Shadow",
  off: "Off",
};

const disclosureClass =
  "inline-flex cursor-pointer list-none items-center gap-1.5 rounded-md text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring [&::-webkit-details-marker]:hidden";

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
  const lastActivation = audit.find(
    (entry) =>
      (entry.action === "activate" || entry.action === "rollback") &&
      entry.toVersion === activeVersion &&
      entry.createdAt === release.lastActivatedAt &&
      entry.actor === release.lastActivatedBy,
  );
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
  const comparisonHeading = React.useRef<HTMLHeadingElement>(null);
  React.useEffect(() => {
    if (comparison) comparisonHeading.current?.focus();
  }, [comparison]);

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
      className={cn(
        "mx-auto grid w-full max-w-7xl gap-4 text-foreground",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl font-semibold tracking-tight">
          Version history
        </h2>
        <a
          href="#version-audit-log"
          className="rounded-sm text-xs font-medium text-muted-foreground underline underline-offset-4 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          View audit log
        </a>
      </div>
      <section
        aria-label="Current release"
        className="rounded-lg bg-card ring-1 ring-inset ring-border"
      >
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-lg bg-[#102d29] bg-[radial-gradient(ellipse_at_92%_0%,#284b70,transparent_84%),linear-gradient(105deg,#102d29,#1b493d)] px-4 py-3 text-white sm:grid-cols-[auto_auto_minmax(0,1fr)_minmax(0,1fr)]">
          <div className="min-w-0 space-y-1">
            <dt className="text-xs text-[#cce3dc]">Active version</dt>
            <dd className="text-sm font-semibold tabular-nums">
              {activeVersion === null
                ? "No published version"
                : versionLabel(activeVersion)}
            </dd>
          </div>
          <div className="min-w-0 space-y-1">
            <dt className="text-xs text-[#cce3dc]">Runtime mode</dt>
            <dd className="space-y-1">
              <Badge
                variant="outline"
                className={cn(
                  "border-white/25 px-1.5 py-0 font-medium text-white",
                  runtimeMode === "active" &&
                    "border-transparent bg-emerald-100 text-emerald-950",
                )}
              >
                {runtimeLabels[runtimeMode]}
              </Badge>
              {activeVersion !== null && runtimeMode !== "active" && (
                <p className="max-w-44 text-xs text-[#cce3dc]">
                  {runtimeMode === "shadow"
                    ? "Published version eligible for shadow checks only."
                    : "Published version retained. Database execution is off."}
                </p>
              )}
            </dd>
          </div>
          <div className="min-w-0 space-y-1">
            <dt className="text-xs text-[#cce3dc]">Flow</dt>
            <dd className="break-words text-sm font-medium">{release.name}</dd>
            {release.name !== release.flowId && (
              <dd className="break-words font-mono text-xs text-[#cce3dc]">
                {release.flowId}
              </dd>
            )}
          </div>
          {(release.lastActivatedBy || release.lastActivatedAt) && (
            <div className="min-w-0 space-y-1">
              <dt className="text-xs text-[#cce3dc]">Last activation</dt>
              <dd className="flex flex-wrap items-baseline gap-x-2 break-words text-xs">
                {release.lastActivatedBy && (
                  <span className="font-medium">{release.lastActivatedBy}</span>
                )}
                {release.lastActivatedAt && (
                  <time
                    dateTime={release.lastActivatedAt}
                    className="text-[#cce3dc]"
                  >
                    {formatDate(release.lastActivatedAt)}
                  </time>
                )}
              </dd>
              {lastActivation?.reason && (
                <dd className="break-words text-xs text-[#cce3dc]">
                  {lastActivation.reason}
                </dd>
              )}
            </div>
          )}
        </dl>
        {onSetRuntimeMode && hasFlowCapability(capability, "releaser") && (
          <details className="group/runtime border-t border-border px-4 py-2">
            <summary className={cn(disclosureClass, "min-h-7")}>
              Runtime controls
              <ChevronDown
                aria-hidden="true"
                className="size-3.5 group-open/runtime:rotate-180"
              />
            </summary>
            <form
              className="grid max-w-lg gap-2 pb-2 pt-1"
              onSubmit={(event) => void changeMode(event)}
            >
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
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
                  <label
                    htmlFor={`${fieldId}-mode-reason`}
                    className="grid gap-1 text-xs"
                  >
                    Reason for mode change
                    <Textarea
                      required
                      id={`${fieldId}-mode-reason`}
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
          </details>
        )}
      </section>
      <section
        aria-label="Published versions"
        className="min-w-0 rounded-lg border border-border bg-card"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
          <h3 className="text-sm font-semibold">Published versions</h3>
          {versions.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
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
          <div className="border-t border-border">
            <table className="block w-full text-left text-xs lg:table">
              <thead className="hidden bg-muted/50 text-muted-foreground lg:table-header-group">
                <tr>
                  <th scope="col" className="px-4 py-2 font-medium">
                    Version
                  </th>
                  <th scope="col" className="px-3 py-2 font-medium">
                    Release notes
                  </th>
                  <th scope="col" className="px-3 py-2 font-medium">
                    Validation
                  </th>
                  <th scope="col" className="px-3 py-2 font-medium">
                    Published
                  </th>
                  <th scope="col" className="px-3 py-2 font-medium">
                    Inspect
                  </th>
                  {onActivate && hasFlowCapability(capability, "releaser") && (
                    <th scope="col" className="px-4 py-2 font-medium">
                      Release
                    </th>
                  )}
                </tr>
              </thead>
              <tbody className="block divide-y divide-border lg:table-row-group">
                {versions.map((version) => (
                  <tr
                    key={version.version}
                    className={cn(
                      "grid gap-1.5 border-border px-4 py-2.5 align-top lg:table-row",
                      version.isActive && "bg-muted/25",
                    )}
                  >
                    <th
                      scope="row"
                      className="block min-w-0 text-left font-normal lg:table-cell lg:px-4 lg:py-2.5"
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-semibold tabular-nums">
                          {versionLabel(version.version)}
                        </span>
                        {version.isActive && (
                          <Badge
                            variant="secondary"
                            className="px-1.5 py-0 font-medium"
                          >
                            Active
                          </Badge>
                        )}
                      </div>
                      <details className="text-xs text-muted-foreground">
                        <summary
                          className={cn(
                            disclosureClass,
                            "underline underline-offset-2",
                          )}
                        >
                          View hash
                        </summary>
                        <code className="block max-w-44 select-all break-all">
                          {version.logicHash}
                        </code>
                      </details>
                    </th>
                    <td className="block min-w-0 break-words lg:table-cell lg:px-3 lg:py-2.5">
                      {version.changelog || (
                        <span className="text-muted-foreground">
                          No release notes
                        </span>
                      )}
                    </td>
                    <td className="block lg:table-cell lg:px-3 lg:py-2.5">
                      <span className="mr-1.5 text-muted-foreground lg:hidden">
                        Validation
                      </span>
                      <Badge
                        variant={
                          version.parityStatus === "passed"
                            ? "success"
                            : "outline"
                        }
                        className={cn(
                          "whitespace-nowrap px-1.5 py-0 font-medium",
                          version.parityStatus === "failed" &&
                            "border-destructive/30 text-destructive",
                        )}
                      >
                        {version.parityStatus === "passed"
                          ? "Passed"
                          : version.parityStatus === "failed"
                            ? "Failed"
                            : "Not verified"}
                      </Badge>
                    </td>
                    <td className="block min-w-0 break-words lg:table-cell lg:px-3 lg:py-2.5">
                      <span className="mr-1.5 text-muted-foreground lg:hidden">
                        Published by
                      </span>
                      <span className="font-medium">
                        {version.createdBy || "—"}
                      </span>
                      <time
                        className="block tabular-nums text-muted-foreground"
                        dateTime={version.createdAt}
                      >
                        {formatDate(version.createdAt)}
                      </time>
                    </td>
                    <td className="block lg:table-cell lg:px-3 lg:py-2.5">
                      <div className="flex flex-wrap items-start gap-1.5 lg:grid lg:justify-items-start">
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
                            <details className="group/actions">
                              <summary
                                className={cn(
                                  disclosureClass,
                                  "min-h-8 gap-1 px-2 lg:min-h-6 lg:px-0",
                                )}
                              >
                                More actions
                                <ChevronDown
                                  aria-hidden="true"
                                  className="size-3.5 group-open/actions:rotate-180"
                                />
                              </summary>
                              <div className="mt-1 grid gap-1.5">
                                {onFork &&
                                  hasFlowCapability(capability, "author") && (
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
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
                                      variant="outline"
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
                                        className="mt-1 block w-full min-w-0 rounded-md border border-input bg-background px-2 py-1.5"
                                        value={cloneId}
                                        onChange={(event) =>
                                          setCloneId(event.currentTarget.value)
                                        }
                                      />
                                    </label>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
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
                      </div>
                    </td>
                    {onActivate &&
                      hasFlowCapability(capability, "releaser") && (
                        <td className="block lg:table-cell lg:px-4 lg:py-2.5">
                          {version.version !== activeVersion && (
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
                        </td>
                      )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="border-t border-border px-4 py-3 text-sm text-muted-foreground">
            No published versions.
          </p>
        )}
      </section>
      {comparison && (
        <section
          className="min-w-0 rounded-lg border border-border bg-card"
          aria-labelledby={`${fieldId}-comparison`}
        >
          <div className="grid gap-2 px-4 py-3">
            <h3
              id={`${fieldId}-comparison`}
              ref={comparisonHeading}
              tabIndex={-1}
              className="text-sm font-semibold focus-visible:outline-none"
            >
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
          </div>
          {activation && comparison.from !== activeVersion && (
            <p
              role="alert"
              className="border-t border-border px-4 py-3 text-sm text-destructive"
            >
              The active version changed. Review this transition again.
            </p>
          )}
          {activation && comparison.from === activeVersion && (
            <form
              className="grid gap-3 border-t border-border bg-muted/30 px-4 py-3"
              onSubmit={(event) => void activate(event)}
            >
              <h4 className="text-sm font-semibold">
                {activeVersion !== null && comparison.to < activeVersion
                  ? "Review rollback"
                  : "Review activation"}
              </h4>
              <div className="grid gap-1 text-xs">
                <h5 className="font-medium">Parent flows</h5>
                {dependents.length ? (
                  <ul className="list-inside list-disc">
                    {dependents.map(({ flowId, version, logicHash }) => (
                      <li key={`${flowId}:${version}:${logicHash}`}>
                        {flowId} {versionLabel(version)}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-muted-foreground">
                    No parent flows reference this flow.
                  </p>
                )}
              </div>
              <label
                htmlFor={`${fieldId}-activation-reason`}
                className="grid max-w-lg gap-1 text-xs"
              >
                Reason for{" "}
                {activeVersion !== null && comparison.to < activeVersion
                  ? "rollback"
                  : "activation"}
                <Textarea
                  required
                  id={`${fieldId}-activation-reason`}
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
        </section>
      )}
      {(onExportBundle ||
        (onImportBundle && hasFlowCapability(capability, "releaser"))) && (
        <details
          className="group/bundle rounded-lg border border-border bg-card px-4 py-2"
          open={Boolean(bundle)}
        >
          <summary className={cn(disclosureClass, "min-h-7 text-foreground")}>
            Promotion bundle
            <ChevronDown
              aria-hidden="true"
              className="size-3.5 group-open/bundle:rotate-180"
            />
          </summary>
          <div className="mt-2 grid max-w-2xl gap-2 pb-2">
            <Textarea
              aria-label="Signed promotion bundle"
              value={bundle}
              onChange={(e) => setBundle(e.currentTarget.value)}
            />
            {onImportBundle && hasFlowCapability(capability, "releaser") && (
              <>
                <label
                  htmlFor={`${fieldId}-bundle-reason`}
                  className="grid gap-1 text-xs"
                >
                  Import reason
                  <Textarea
                    id={`${fieldId}-bundle-reason`}
                    value={bundleReason}
                    onChange={(e) => setBundleReason(e.currentTarget.value)}
                  />
                </label>
                <Button
                  type="button"
                  size="sm"
                  className="w-fit"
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
        className="min-w-0 scroll-mt-4 rounded-lg border border-border bg-card"
      >
        <h3 className="border-b border-border px-4 py-2.5 text-sm font-semibold">
          Audit log
        </h3>
        {audit.length ? (
          <ul className="divide-y divide-border">
            {audit.map((entry, index) => (
              <li
                key={`${entry.createdAt}:${entry.action}:${index}`}
                className="grid gap-x-3 gap-y-1 px-4 py-2.5 text-xs sm:grid-cols-[9.5rem_minmax(0,1fr)_minmax(8rem,auto)]"
              >
                <div className="flex flex-wrap items-baseline gap-x-2 sm:items-start sm:gap-x-1">
                  <strong className="font-medium">
                    {auditLabels[entry.action]}
                  </strong>
                  {(entry.fromVersion !== null || entry.toVersion !== null) && (
                    <span className="whitespace-nowrap tabular-nums text-muted-foreground sm:basis-full">
                      {entry.fromVersion === entry.toVersion
                        ? versionLabel(entry.toVersion)
                        : `${versionLabel(entry.fromVersion)} → ${versionLabel(entry.toVersion)}`}
                    </span>
                  )}
                </div>
                <div className="min-w-0 break-words">
                  <p className="font-medium">{entry.actor}</p>
                  {entry.reason && (
                    <p className="mt-0.5 text-muted-foreground">
                      {entry.reason}
                    </p>
                  )}
                  {entry.logicHash && (
                    <details className="mt-0.5 text-muted-foreground">
                      <summary
                        className={cn(
                          disclosureClass,
                          "underline underline-offset-2",
                        )}
                      >
                        View hash
                      </summary>
                      <code className="block select-all break-all">
                        {entry.logicHash}
                      </code>
                    </details>
                  )}
                </div>
                <time
                  className="tabular-nums text-muted-foreground sm:text-right"
                  dateTime={entry.createdAt}
                >
                  {formatDate(entry.createdAt)}
                </time>
              </li>
            ))}
          </ul>
        ) : (
          <p className="px-4 py-3 text-sm text-muted-foreground">
            No audit events.
          </p>
        )}
      </section>
    </section>
  );
}
