import { AlertTriangle, CircleAlert, Info } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import {
  type FactCatalog,
  type SemanticDiffChange,
  computeSemanticFlowDiff,
  diffLogicDocuments,
} from "../core";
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
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "./ui/accordion";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Card, CardContent, CardHeader } from "./ui/card";
import { cn } from "./ui/cn";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/collapsible";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/radix-select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./ui/table";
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
  catalog?: FactCatalog;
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
  semanticChanges?: readonly SemanticDiffChange[];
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

const runtimeImpact: Record<RuntimeMode, string> = {
  active: "Bound callers can use the selected published version at runtime.",
  shadow: "Bound callers can run the selected version for shadow checks only.",
  off: "Off mode disables active and shadow execution while retaining the selected published version.",
};

function HashDisclosure({
  hash,
  className,
}: {
  hash: string;
  className?: string;
}) {
  return (
    <Collapsible className={cn("text-xs text-muted-foreground", className)}>
      <CollapsibleTrigger asChild>
        <Button
          variant="link"
          size="sm"
          className="h-auto p-0 text-muted-foreground underline underline-offset-2 hover:text-foreground"
        >
          View hash
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent forceMount className="data-[state=closed]:hidden">
        <code className="block select-all break-all">{hash}</code>
      </CollapsibleContent>
    </Collapsible>
  );
}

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
  catalog,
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
  const [bundle, setBundle] = React.useState("");
  const [bundleOpen, setBundleOpen] = React.useState(false);
  const [bundleReason, setBundleReason] = React.useState("");
  const [cloneId, setCloneId] = React.useState("");
  const [cloneSource, setCloneSource] = React.useState<number | null>(null);
  const comparisonHeading = React.useRef<HTMLHeadingElement>(null);
  const errorAlert = React.useRef<HTMLDivElement>(null);
  const reviewingRollback =
    comparison !== null &&
    activeVersion !== null &&
    comparison.to < activeVersion;
  React.useEffect(() => {
    if (comparison) comparisonHeading.current?.focus();
  }, [comparison]);
  React.useEffect(() => {
    if (error) errorAlert.current?.focus();
  }, [error]);

  const runAction = async (
    action: () => Promise<void>,
    confirmation?: string,
  ) => {
    setPending(true);
    setError(null);
    try {
      await action();
      if (confirmation) toast.success(confirmation);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };

  const compare = async (version: number, prepareActivation: boolean) => {
    const from =
      prepareActivation || baseline === "active" ? activeVersion : baseline;
    setError(null);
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
        semanticChanges: previous
          ? computeSemanticFlowDiff(previous, next, catalog)
          : undefined,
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
    setError(null);
    setPending(true);
    try {
      await onActivate(comparison.to, {
        reason: reason.trim(),
        expectedActiveVersion: activeVersion,
      });
      setActivation(false);
      setReason("");
      toast.success(
        `${reviewingRollback ? "Rolled back to" : "Activated"} ${versionLabel(comparison.to)}.`,
      );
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
    setError(null);
    setPending(true);
    try {
      await onSetRuntimeMode(mode, { reason: modeReason.trim() });
      setModeReason("");
      toast.success(`Runtime mode set to ${runtimeLabels[mode]}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <section
      aria-label="Version and audit history"
      className={cn("grid w-full min-w-0 gap-4", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl font-semibold tracking-tight">
          Version history
        </h2>
        <Button asChild variant="outline" size="sm">
          <a href="#version-audit-log">View audit log</a>
        </Button>
      </div>
      {error && (
        <Alert ref={errorAlert} tabIndex={-1} variant="destructive">
          <CircleAlert aria-hidden="true" />
          <AlertTitle>Action failed</AlertTitle>
          <AlertDescription className="[overflow-wrap:anywhere]">
            {error}
          </AlertDescription>
        </Alert>
      )}
      <section aria-label="Current release" className="min-w-0">
        <Card>
          <CardHeader className="p-4 pb-2">
            <h3 className="text-sm font-semibold">Current release</h3>
          </CardHeader>
          <CardContent className="p-4 pt-0">
            <dl className="grid grid-cols-2 gap-4 py-2 sm:grid-cols-[auto_auto_minmax(0,1fr)_minmax(0,1fr)]">
              <div className="min-w-0 space-y-1">
                <dt className="text-xs text-muted-foreground">
                  Active version
                </dt>
                <dd className="text-sm font-semibold tabular-nums">
                  {activeVersion === null
                    ? "No published version"
                    : versionLabel(activeVersion)}
                </dd>
              </div>
              <div className="min-w-0 space-y-1">
                <dt className="text-xs text-muted-foreground">Runtime mode</dt>
                <dd className="space-y-1">
                  <Badge
                    variant={
                      runtimeMode === "off"
                        ? "warning"
                        : runtimeMode === "shadow"
                          ? "info"
                          : "success"
                    }
                  >
                    {runtimeLabels[runtimeMode]}
                  </Badge>
                  {activeVersion !== null && runtimeMode !== "active" && (
                    <p className="max-w-44 text-xs text-muted-foreground">
                      {runtimeMode === "shadow"
                        ? "Published version eligible for shadow checks only."
                        : "Published version retained. Database execution is off."}
                    </p>
                  )}
                </dd>
              </div>
              <div className="min-w-0 space-y-1">
                <dt className="text-xs text-muted-foreground">Flow</dt>
                <dd className="break-words text-sm font-medium">
                  {release.name}
                </dd>
                {release.name !== release.flowId && (
                  <dd className="break-words font-mono text-xs text-muted-foreground">
                    {release.flowId}
                  </dd>
                )}
              </div>
              {(release.lastActivatedBy || release.lastActivatedAt) && (
                <div className="min-w-0 space-y-1">
                  <dt className="text-xs text-muted-foreground">
                    Last activation
                  </dt>
                  <dd className="flex flex-wrap items-baseline gap-x-2 break-words text-xs">
                    {release.lastActivatedBy && (
                      <span className="font-medium">
                        {release.lastActivatedBy}
                      </span>
                    )}
                    {release.lastActivatedAt && (
                      <time
                        dateTime={release.lastActivatedAt}
                        className="text-muted-foreground"
                      >
                        {formatDate(release.lastActivatedAt)}
                      </time>
                    )}
                  </dd>
                  {lastActivation?.reason && (
                    <dd className="break-words text-xs text-muted-foreground">
                      {lastActivation.reason}
                    </dd>
                  )}
                </div>
              )}
            </dl>
            {onSetRuntimeMode && hasFlowCapability(capability, "releaser") && (
              <Accordion type="single" collapsible className="mt-2 border-t">
                <AccordionItem value="runtime" className="border-b-0">
                  <AccordionTrigger className="py-2">
                    Runtime controls
                  </AccordionTrigger>
                  <AccordionContent className="pb-0">
                    <form
                      className="grid max-w-lg gap-2 pb-2 pt-1"
                      onSubmit={(event) => void changeMode(event)}
                    >
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                        <Label htmlFor={`${fieldId}-runtime`}>
                          Runtime mode
                        </Label>
                        <Select
                          value={mode}
                          disabled={pending}
                          onValueChange={(value) =>
                            setMode(value as RuntimeMode)
                          }
                        >
                          <SelectTrigger
                            id={`${fieldId}-runtime`}
                            className="w-auto min-w-28 gap-2"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="active">Active</SelectItem>
                            <SelectItem value="shadow">Shadow</SelectItem>
                            <SelectItem value="off">Off</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      {mode !== runtimeMode && (
                        <>
                          {activeVersion !== null && (
                            <Alert
                              variant={mode === "active" ? "info" : "warning"}
                            >
                              {mode === "active" ? (
                                <Info aria-hidden="true" />
                              ) : (
                                <AlertTriangle aria-hidden="true" />
                              )}
                              <AlertTitle>
                                Switch to {runtimeLabels[mode]} mode
                              </AlertTitle>
                              <AlertDescription>
                                {runtimeImpact[mode]}
                              </AlertDescription>
                            </Alert>
                          )}
                          <Label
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
                          </Label>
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
                  </AccordionContent>
                </AccordionItem>
              </Accordion>
            )}
          </CardContent>
        </Card>
      </section>
      <section aria-label="Published versions" className="min-w-0">
        <Card>
          <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0 p-4">
            <h3 className="text-sm font-semibold">Published versions</h3>
            {versions.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <Label htmlFor={`${fieldId}-baseline`}>Compare against</Label>
                <Select
                  value={String(baseline)}
                  disabled={pending}
                  onValueChange={(value) => {
                    setBaseline(value === "active" ? value : Number(value));
                    setComparison(null);
                    setActivation(false);
                  }}
                >
                  <SelectTrigger
                    id={`${fieldId}-baseline`}
                    className="w-auto min-w-36 gap-2"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="active">Active version</SelectItem>
                    {versions.map(({ version }) => (
                      <SelectItem key={version} value={String(version)}>
                        {versionLabel(version)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
          </CardHeader>
          {versions.length ? (
            <div className="border-t border-border">
              <Table className="block w-full text-left text-xs lg:table">
                <TableHeader className="hidden lg:table-header-group">
                  <TableRow>
                    <TableHead scope="col" className="px-4 py-2 font-medium">
                      Version
                    </TableHead>
                    <TableHead scope="col" className="px-3 py-2 font-medium">
                      Release notes
                    </TableHead>
                    <TableHead scope="col" className="px-3 py-2 font-medium">
                      Validation
                    </TableHead>
                    <TableHead scope="col" className="px-3 py-2 font-medium">
                      Published
                    </TableHead>
                    <TableHead scope="col" className="px-3 py-2 font-medium">
                      Inspect
                    </TableHead>
                    {onActivate &&
                      hasFlowCapability(capability, "releaser") && (
                        <TableHead
                          scope="col"
                          className="px-4 py-2 font-medium"
                        >
                          Release
                        </TableHead>
                      )}
                  </TableRow>
                </TableHeader>
                <TableBody className="block lg:table-row-group">
                  {versions.map((version) => (
                    <TableRow
                      key={version.version}
                      className={cn(
                        "grid gap-1.5 border-border px-4 py-2.5 align-top lg:table-row",
                        version.isActive && "bg-muted/25",
                      )}
                    >
                      <TableHead
                        scope="row"
                        className="block h-auto min-w-0 p-0 text-left font-normal text-foreground lg:table-cell lg:px-4 lg:py-2.5"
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
                        <HashDisclosure
                          hash={version.logicHash}
                          className="max-w-44"
                        />
                      </TableHead>
                      <TableCell className="block min-w-0 whitespace-normal p-0 [overflow-wrap:anywhere] lg:table-cell lg:px-3 lg:py-2.5">
                        {version.changelog || (
                          <span className="text-muted-foreground">
                            No release notes
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="block p-0 lg:table-cell lg:px-3 lg:py-2.5">
                        <span className="mr-1.5 text-muted-foreground lg:hidden">
                          Validation
                        </span>
                        <Badge
                          variant={
                            version.parityStatus === "failed"
                              ? "destructive"
                              : version.parityStatus === "passed"
                                ? "success"
                                : "outline"
                          }
                        >
                          {version.parityStatus === "passed"
                            ? "Passed"
                            : version.parityStatus === "failed"
                              ? "Failed"
                              : "Not verified"}
                        </Badge>
                      </TableCell>
                      <TableCell className="block min-w-0 whitespace-normal p-0 [overflow-wrap:anywhere] lg:table-cell lg:px-3 lg:py-2.5">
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
                      </TableCell>
                      <TableCell className="block p-0 lg:table-cell lg:px-3 lg:py-2.5">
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
                              <Accordion
                                type="single"
                                collapsible
                                className="min-w-0"
                              >
                                <AccordionItem
                                  value="actions"
                                  className="border-b-0"
                                >
                                  <AccordionTrigger className="justify-start gap-1.5 px-2 py-2 text-xs lg:px-0">
                                    More actions
                                  </AccordionTrigger>
                                  <AccordionContent className="pb-0">
                                    <div className="mt-1 grid gap-1.5">
                                      {onFork &&
                                        hasFlowCapability(
                                          capability,
                                          "author",
                                        ) && (
                                          <Button
                                            type="button"
                                            size="sm"
                                            variant="outline"
                                            disabled={pending}
                                            onClick={() =>
                                              void runAction(
                                                () => onFork(version.version),
                                                `Draft forked from ${versionLabel(version.version)}.`,
                                              )
                                            }
                                          >
                                            Fork draft
                                          </Button>
                                        )}
                                      {onClone &&
                                        hasFlowCapability(
                                          capability,
                                          "author",
                                        ) && (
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
                                      {onClone &&
                                        cloneSource === version.version && (
                                          <div className="grid gap-2">
                                            <Label
                                              htmlFor={`${fieldId}-clone-${version.version}`}
                                              className="grid gap-1.5"
                                            >
                                              New flow ID for clone
                                              <Input
                                                id={`${fieldId}-clone-${version.version}`}
                                                className="min-w-0"
                                                value={cloneId}
                                                onChange={(event) =>
                                                  setCloneId(
                                                    event.currentTarget.value,
                                                  )
                                                }
                                              />
                                            </Label>
                                            <Button
                                              type="button"
                                              size="sm"
                                              variant="outline"
                                              disabled={
                                                pending || !cloneId.trim()
                                              }
                                              onClick={() =>
                                                void runAction(
                                                  () =>
                                                    onClone(
                                                      version.version,
                                                      cloneId.trim(),
                                                    ),
                                                  `Flow ${cloneId.trim()} created.`,
                                                )
                                              }
                                            >
                                              Create clone
                                            </Button>
                                          </div>
                                        )}
                                      {onExportBundle &&
                                        hasFlowCapability(
                                          capability,
                                          "author",
                                        ) && (
                                          <Button
                                            type="button"
                                            size="sm"
                                            disabled={pending}
                                            onClick={() =>
                                              void runAction(async () => {
                                                setBundle(
                                                  JSON.stringify(
                                                    await onExportBundle(
                                                      version.version,
                                                    ),
                                                    null,
                                                    2,
                                                  ),
                                                );
                                                setBundleOpen(true);
                                              })
                                            }
                                          >
                                            Export signed bundle
                                          </Button>
                                        )}
                                    </div>
                                  </AccordionContent>
                                </AccordionItem>
                              </Accordion>
                            )}
                        </div>
                      </TableCell>
                      {onActivate &&
                        hasFlowCapability(capability, "releaser") && (
                          <TableCell className="block p-0 max-lg:empty:hidden lg:table-cell lg:px-4 lg:py-2.5">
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
                          </TableCell>
                        )}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          ) : (
            <p className="border-t border-border px-4 py-3 text-sm text-muted-foreground">
              No published versions.
            </p>
          )}
        </Card>
      </section>
      {comparison && (
        <section className="min-w-0" aria-labelledby={`${fieldId}-comparison`}>
          <Card>
            <CardHeader className="p-4">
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
            </CardHeader>
            {activation && comparison.from !== activeVersion && (
              <CardContent className="px-4 pb-4">
                <Alert variant="destructive">
                  <CircleAlert aria-hidden="true" />
                  <AlertTitle>The active version changed</AlertTitle>
                  <AlertDescription>
                    Reopen the release review to compare against{" "}
                    {activeVersion === null
                      ? "the current active document"
                      : versionLabel(activeVersion)}
                    .
                  </AlertDescription>
                </Alert>
              </CardContent>
            )}
            <CardContent className="px-4 pb-4">
              {comparison.diff ? (
                <LogicDocumentDiff
                  diff={comparison.diff}
                  semanticChanges={comparison.semanticChanges}
                />
              ) : (
                <p className="text-sm text-muted-foreground">
                  No active document to compare.
                </p>
              )}
            </CardContent>
            {activation && comparison.from === activeVersion && (
              <form
                className="grid gap-3 border-t px-4 py-3"
                onSubmit={(event) => void activate(event)}
              >
                <Alert variant={reviewingRollback ? "warning" : "info"}>
                  {reviewingRollback ? (
                    <AlertTriangle aria-hidden="true" />
                  ) : (
                    <Info aria-hidden="true" />
                  )}
                  <AlertTitle>
                    {reviewingRollback
                      ? "Review rollback to"
                      : "Review activation of"}{" "}
                    {versionLabel(comparison.to)}
                  </AlertTitle>
                  <AlertDescription>
                    {runtimeImpact[runtimeMode]}
                  </AlertDescription>
                </Alert>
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
                <Label
                  htmlFor={`${fieldId}-activation-reason`}
                  className="grid max-w-lg gap-1 text-xs"
                >
                  Reason for {reviewingRollback ? "rollback" : "activation"}
                  <Textarea
                    required
                    id={`${fieldId}-activation-reason`}
                    value={reason}
                    onChange={(event) => setReason(event.currentTarget.value)}
                  />
                </Label>
                <div className="flex gap-2">
                  <Button
                    type="submit"
                    size="sm"
                    disabled={pending || !reason.trim()}
                  >
                    {reviewingRollback ? "Roll back to" : "Activate"}{" "}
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
          </Card>
        </section>
      )}
      {(onExportBundle ||
        (onImportBundle && hasFlowCapability(capability, "releaser"))) && (
        <Card>
          <CardContent className="px-4 pb-0">
            <Accordion
              type="single"
              collapsible
              value={bundleOpen ? "promotion" : ""}
              onValueChange={(value) => setBundleOpen(value === "promotion")}
            >
              <AccordionItem value="promotion" className="border-b-0">
                <AccordionTrigger>Promotion bundle</AccordionTrigger>
                <AccordionContent>
                  <div className="mt-2 grid max-w-2xl gap-2 pb-2">
                    <Textarea
                      aria-label="Signed promotion bundle"
                      value={bundle}
                      onChange={(e) => setBundle(e.currentTarget.value)}
                    />
                    {onImportBundle &&
                      hasFlowCapability(capability, "releaser") && (
                        <>
                          <Label
                            htmlFor={`${fieldId}-bundle-reason`}
                            className="grid gap-1 text-xs"
                          >
                            Import reason
                            <Textarea
                              id={`${fieldId}-bundle-reason`}
                              value={bundleReason}
                              onChange={(e) =>
                                setBundleReason(e.currentTarget.value)
                              }
                            />
                          </Label>
                          <Button
                            type="button"
                            size="sm"
                            className="w-fit"
                            disabled={
                              pending || !bundle.trim() || !bundleReason.trim()
                            }
                            onClick={() =>
                              void runAction(
                                () =>
                                  onImportBundle(
                                    JSON.parse(bundle),
                                    bundleReason.trim(),
                                  ),
                                "Verified bundle imported.",
                              )
                            }
                          >
                            Import verified bundle
                          </Button>
                        </>
                      )}
                  </div>
                </AccordionContent>
              </AccordionItem>
            </Accordion>
          </CardContent>
        </Card>
      )}
      <section
        id="version-audit-log"
        aria-label="Audit log"
        className="min-w-0 scroll-mt-4"
      >
        <Card>
          <CardHeader className="border-b p-4">
            <h3 className="text-sm font-semibold">Audit log</h3>
          </CardHeader>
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
                    {(entry.fromVersion !== null ||
                      entry.toVersion !== null) && (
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
                      <HashDisclosure
                        hash={entry.logicHash}
                        className="mt-0.5"
                      />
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
        </Card>
      </section>
    </section>
  );
}
