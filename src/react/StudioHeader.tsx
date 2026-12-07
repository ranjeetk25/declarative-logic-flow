import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Download,
  Globe,
  Info,
  LayoutGrid,
  Link2,
  Lock,
  Pencil,
  Redo2,
  Rocket,
  Save,
  Search,
  Undo2,
  Upload,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import {
  type FactCatalog,
  type LogicDocument,
  createShareableLogicDocument,
} from "../core";
import { type QaAutomationPack, generateQaAutomationPack } from "../qa";
import {
  decodeStudioHashUrl,
  encodeStudioHashUrl,
  pluralize,
  syncLogicDocument,
  updateDocumentMeta,
} from "./studioState";
import type { StudioLensView } from "./types";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Badge, badgeVariants } from "./ui/badge";
import { Button } from "./ui/button";
import { cn } from "./ui/cn";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import { Select } from "./ui/select";
import { Switch } from "./ui/switch";
import { Textarea } from "./ui/textarea";

const HEADER_TIMEZONES = [
  "UTC",
  "Asia/Kolkata",
  "America/New_York",
  "Europe/London",
  "Asia/Singapore",
] as const;

const PERSONA_LENSES: ReadonlyArray<{
  id: StudioLensView;
  label: string;
  title: string;
}> = [
  {
    id: "explain",
    label: "Explain",
    title: "Plain-language outcome & why explanation",
  },
  {
    id: "policy",
    label: "Policy",
    title: "Human-readable rules & scenario matrix",
  },
  {
    id: "logic",
    label: "Logic",
    title: "Full flow workbench & rule editor",
  },
  {
    id: "trust",
    label: "Trust",
    title: "Verification, governance & semantic diff",
  },
];

export interface StudioHeaderProps {
  doc: LogicDocument;
  catalog: FactCatalog;
  canUndo: boolean;
  canRedo: boolean;
  errorCount?: number;
  readOnly?: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onChangeDocument: (next: LogicDocument) => void;
  onAutoLayout?: () => Promise<void> | void;
  onExportQaPack?: (pack: QaAutomationPack) => void;
  onSave?: (doc: LogicDocument) => Promise<void> | void;
  onPublish?: (doc: LogicDocument) => Promise<void> | void;
  advancedMode?: boolean;
  onAdvancedModeChange?: (next: boolean) => void;
  lensView?: StudioLensView;
  onLensViewChange?: (view: StudioLensView) => void;
  editMode?: boolean;
  onEditModeChange?: (next: boolean) => void;
  editTarget?: string;
  draftChangeCount?: number;
  draftReview?: React.ReactNode;
  saveAction?: "save" | "download";
  writable?: boolean;
  breadcrumbs?: ReadonlyArray<{
    id: string;
    label: string;
    onClick?: () => void;
  }>;
  onBack?: () => void;
  invalidInputCount?: number;
  onOpenCommandPalette?: () => void;
  className?: string;
}

/**
 * Studio top toolbar providing semantic `<h1>` title, breadcrumb navigation,
 * persona lens switcher, invalid-input alert badge, `Cmd+K` search trigger,
 * Simple/Advanced mode switch, Edit toggle, undo/redo, share/export menu, and save/publish actions.
 */
export function StudioHeader({
  doc,
  catalog,
  canUndo,
  canRedo,
  errorCount = 0,
  readOnly = false,
  onUndo,
  onRedo,
  onChangeDocument,
  onAutoLayout,
  onExportQaPack,
  onSave,
  onPublish,
  advancedMode,
  onAdvancedModeChange,
  lensView,
  onLensViewChange,
  editMode = false,
  onEditModeChange,
  editTarget,
  draftChangeCount,
  draftReview,
  saveAction = "save",
  writable = true,
  breadcrumbs,
  onBack,
  invalidInputCount = 0,
  onOpenCommandPalette,
  className,
}: StudioHeaderProps): React.JSX.Element {
  const uid = React.useId();
  const [uncontrolledAdvanced, setUncontrolledAdvanced] = React.useState(false);
  const isAdvanced = advancedMode ?? uncontrolledAdvanced;
  const activeLens: StudioLensView = lensView ?? "logic";
  const isExplainLens = activeLens === "explain";
  const isLogicLens = activeLens === "logic";
  const canShowAuthoringChrome = isLogicLens && !readOnly;
  const isEditingHere = canShowAuthoringChrome && editMode;
  const hasUnsavedChanges = (draftChangeCount ?? 0) > 0;
  const showDraftStatus =
    hasUnsavedChanges ||
    (isLogicLens && writable && draftChangeCount !== undefined);
  const canSave =
    Boolean(onSave) &&
    writable &&
    (canShowAuthoringChrome || hasUnsavedChanges);

  const [shareOpen, setShareOpen] = React.useState(false);
  const [shareUrl, setShareUrl] = React.useState<string>("");
  const [importDraft, setImportDraft] = React.useState<string>("");
  const [shareError, setShareError] = React.useState<string | null>(null);
  const [copiedShare, setCopiedShare] = React.useState(false);

  const [qaPackPreview, setQaPackPreview] =
    React.useState<QaAutomationPack | null>(null);
  const [saving, setSaving] = React.useState(false);
  const saveDisabled =
    saving || (saveAction === "save" && draftChangeCount === 0);
  const savingRef = React.useRef(false);
  const [historyMessage, setHistoryMessage] = React.useState<{
    text: string;
    sequence: number;
  } | null>(null);
  const [publishing, setPublishing] = React.useState(false);
  const [actionMessage, setActionMessage] = React.useState<{
    kind: "success" | "destructive";
    title: string;
    description?: string;
    successfulSave?: boolean;
  } | null>(null);
  const visibleActionMessage =
    hasUnsavedChanges && actionMessage?.successfulSave ? null : actionMessage;

  const timezone = doc.timezone ?? catalog.defaultTimezone ?? "UTC";

  const hasParentBreadcrumbs = Boolean(
    breadcrumbs &&
      (breadcrumbs.length > 1 || breadcrumbs.some((item) => item.onClick)),
  );
  const backAction =
    onBack ??
    (breadcrumbs && breadcrumbs.length > 1
      ? breadcrumbs[breadcrumbs.length - 2]?.onClick
      : undefined);

  const handleToggleAdvanced = (next: boolean) => {
    if (advancedMode === undefined) {
      setUncontrolledAdvanced(next);
    }
    onAdvancedModeChange?.(next);
  };

  const handleGenerateShareUrl = async () => {
    const base =
      typeof window !== "undefined"
        ? (window.location.href.split("#")[0] ?? "")
        : "https://logic-flow.local/studio";
    let url: string;
    try {
      url = encodeStudioHashUrl(
        base,
        createShareableLogicDocument(doc, catalog),
      );
    } catch (err) {
      setShareError(err instanceof Error ? err.message : String(err));
      setShareOpen(true);
      return;
    }
    setShareUrl(url);
    setShareError(null);
    setShareOpen(true);

    if (typeof navigator !== "undefined" && navigator.clipboard) {
      try {
        await navigator.clipboard.writeText(url);
        setCopiedShare(true);
        setTimeout(() => setCopiedShare(false), 1500);
      } catch {
        // Ignore clipboard errors in headless/sandbox environments.
      }
    }
  };

  const handleImportHashUrl = () => {
    if (readOnly || !importDraft.trim()) return;
    try {
      const decoded = decodeStudioHashUrl(importDraft.trim());
      onChangeDocument(syncLogicDocument(decoded, { syncManifest: false }));
      setShareError(null);
      setImportDraft("");
      setShareOpen(false);
      toast.success("Flow imported");
    } catch (err) {
      setShareError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleExportQa = () => {
    setActionMessage(null);
    try {
      const pack = generateQaAutomationPack(doc, { catalog });
      setQaPackPreview(pack);
      onExportQaPack?.(pack);
    } catch (err) {
      setActionMessage({
        kind: "destructive",
        title: isAdvanced
          ? "Could not export QA pack"
          : "Could not export test pack",
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleSave = async () => {
    if (!onSave || !canSave || saveDisabled || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setActionMessage(null);
    try {
      await onSave(doc);
      setActionMessage({
        kind: "success",
        title:
          saveAction === "save"
            ? "Flow document saved"
            : "Flow JSON downloaded",
        successfulSave: saveAction === "save",
      });
    } catch (err) {
      setActionMessage({
        kind: "destructive",
        title:
          saveAction === "save"
            ? "Could not save flow document"
            : "Could not download flow JSON",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleHistoryAction = (action: "undo" | "redo") => {
    const apply = action === "undo" ? onUndo : onRedo;
    apply();
    setActionMessage(null);
    setHistoryMessage((previous) => ({
      text: action === "undo" ? "Last edit undone" : "Edit redone",
      sequence: (previous?.sequence ?? 0) + 1,
    }));
  };

  const handlePublish = async () => {
    if (!onPublish || readOnly || publishing || errorCount > 0) return;
    setPublishing(true);
    setActionMessage(null);
    try {
      await onPublish(doc);
      setActionMessage({ kind: "success", title: "Flow document published" });
    } catch (err) {
      setActionMessage({
        kind: "destructive",
        title: "Could not publish flow document",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setPublishing(false);
    }
  };

  return (
    <header
      className={cn(
        "flex flex-col gap-2 rounded-lg border bg-card px-3 py-2.5",
        isEditingHere ? "border-info/60 ring-1 ring-info/20" : "border-border",
        className,
      )}
    >
      {(backAction || hasParentBreadcrumbs) && (
        <nav
          aria-label="Breadcrumb"
          className="flex flex-wrap items-center gap-1.5 border-b border-border pb-2 text-xs text-muted-foreground"
        >
          {backAction && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 gap-1 px-2.5 text-xs"
              onClick={backAction}
              aria-label="Back to parent flow"
              title="Back to parent flow"
            >
              <ArrowLeft aria-hidden="true" className="h-3.5 w-3.5" />
              Back
            </Button>
          )}
          {breadcrumbs && breadcrumbs.length > 0 && (
            <ol className="flex min-w-0 flex-wrap items-center gap-1">
              {breadcrumbs.map((crumb, index) => {
                const isLast = index === breadcrumbs.length - 1;
                return (
                  <li
                    key={`${crumb.id}-${index}`}
                    className="flex min-w-0 items-center gap-1"
                  >
                    {index > 0 && (
                      <ChevronRight
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                      />
                    )}
                    {crumb.onClick && !isLast ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-8 max-w-[45vw] truncate px-2 text-xs font-medium text-muted-foreground hover:text-foreground"
                        onClick={crumb.onClick}
                      >
                        {crumb.label}
                      </Button>
                    ) : (
                      <span
                        aria-current={isLast ? "page" : undefined}
                        className={cn(
                          "max-w-[55vw] truncate px-1.5 py-1",
                          isLast ? "font-semibold text-foreground" : "",
                        )}
                      >
                        {crumb.label}
                      </span>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
        </nav>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h1 className="max-w-full break-words text-base font-semibold tracking-tight text-foreground">
            {doc.name}
          </h1>

          <Dialog>
            <DialogTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-8 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                aria-label="Flow info"
                title="View flow details"
              >
                <Info aria-hidden="true" className="h-3.5 w-3.5" />
                Flow info
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Flow details</DialogTitle>
                <DialogDescription>{doc.name}</DialogDescription>
              </DialogHeader>
              <div className="space-y-3 text-sm">
                {canShowAuthoringChrome && (
                  <>
                    <div className="space-y-1">
                      <Label htmlFor={`${uid}-flow-name-edit`}>Flow name</Label>
                      <Input
                        id={`${uid}-flow-name-edit`}
                        value={doc.name}
                        onChange={(e) =>
                          onChangeDocument(
                            updateDocumentMeta(doc, { name: e.target.value }),
                          )
                        }
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={`${uid}-flow-desc-edit`}>
                        Description
                      </Label>
                      <Textarea
                        id={`${uid}-flow-desc-edit`}
                        rows={3}
                        value={doc.description ?? ""}
                        placeholder="Describe what this flow calculates or decides…"
                        onChange={(e) =>
                          onChangeDocument(
                            updateDocumentMeta(doc, {
                              description: e.target.value || undefined,
                            }),
                          )
                        }
                      />
                    </div>
                  </>
                )}
                <dl className="grid gap-2.5 text-sm text-muted-foreground sm:grid-cols-2">
                  <div>
                    <dt className="text-xs font-medium">Version</dt>
                    <dd className="text-foreground">v{doc.version ?? 1}</dd>
                  </div>
                  <div>
                    <dt className="text-xs font-medium">Timezone</dt>
                    <dd className="text-foreground">{timezone}</dd>
                  </div>
                  {isAdvanced && (
                    <>
                      <div className="sm:col-span-2">
                        <dt className="text-xs font-medium">Flow ID</dt>
                        <dd className="break-all font-mono text-xs text-foreground">
                          {doc.id}
                        </dd>
                      </div>
                      <div className="sm:col-span-2">
                        <dt className="text-xs font-medium">Logic hash</dt>
                        <dd className="break-all font-mono text-xs text-foreground">
                          {doc.contract.logicHash}
                        </dd>
                      </div>
                    </>
                  )}
                </dl>
              </div>
            </DialogContent>
          </Dialog>

          {readOnly && (!showDraftStatus || !writable) && (
            <Badge
              variant="secondary"
              className="min-h-7 gap-1 px-2 text-[11px]"
            >
              <Lock aria-hidden="true" className="h-3 w-3" />
              Read-Only
            </Badge>
          )}

          {invalidInputCount > 0 && (
            <output aria-live="polite" className="inline-flex">
              <Badge
                variant="destructive"
                className="min-h-7 gap-1 px-2.5 font-semibold"
              >
                <CircleAlert aria-hidden="true" className="h-3.5 w-3.5" />
                {pluralize(invalidInputCount, "invalid input")}
              </Badge>
            </output>
          )}

          <Badge
            variant={errorCount > 0 ? "destructive" : "success"}
            className="min-h-7 gap-1 px-2.5 font-medium"
          >
            {errorCount > 0 ? (
              <>
                <CircleAlert aria-hidden="true" className="h-3 w-3" />
                {pluralize(errorCount, "validation error")}
              </>
            ) : (
              <>
                <Check aria-hidden="true" className="h-3 w-3" /> No validation
                errors
              </>
            )}
          </Badge>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {(onLensViewChange || lensView !== undefined) && (
            <fieldset
              aria-label="Persona view"
              className="flex items-center rounded-md border border-border bg-muted/30 p-0.5"
            >
              {PERSONA_LENSES.map((item) => {
                const selected = activeLens === item.id;
                return (
                  <Button
                    key={item.id}
                    type="button"
                    size="sm"
                    variant={selected ? "secondary" : "ghost"}
                    className={cn(
                      "h-7 px-2.5 text-xs",
                      selected
                        ? "bg-background font-semibold text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                    aria-pressed={selected}
                    title={item.title}
                    onClick={() => onLensViewChange?.(item.id)}
                  >
                    {item.label}
                  </Button>
                );
              })}
            </fieldset>
          )}

          {onOpenCommandPalette && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-foreground"
              onClick={onOpenCommandPalette}
              aria-label="Search flows, steps, rules, and inputs"
              title="Search flows, steps, rules, and inputs (⌘K)"
            >
              <Search aria-hidden="true" className="h-3.5 w-3.5" />
              <span>Search</span>
              <Badge
                variant="secondary"
                className="px-1.5 py-0 font-mono text-[10px]"
              >
                ⌘K
              </Badge>
            </Button>
          )}

          {isLogicLens && writable && onEditModeChange && (
            <div
              className={cn(
                "flex h-8 items-center gap-2 rounded-md border px-2.5",
                isEditingHere
                  ? "border-info/60 bg-info/[0.15] text-info-foreground"
                  : "border-border bg-muted/30 text-foreground",
              )}
            >
              <Switch
                id={`${uid}-edit-switch`}
                checked={editMode}
                onCheckedChange={onEditModeChange}
                aria-label="Edit mode"
              />
              <Label
                htmlFor={`${uid}-edit-switch`}
                className="flex cursor-pointer select-none items-center gap-1 text-xs font-medium"
              >
                <Pencil aria-hidden="true" className="h-3 w-3" />
                {editMode ? "Editing" : "Edit"}
              </Label>
            </div>
          )}

          {!isExplainLens && (
            <div className="flex h-8 items-center gap-2 rounded-md border border-border bg-muted/30 px-2.5">
              <Switch
                id={`${uid}-advanced-switch`}
                checked={isAdvanced}
                onCheckedChange={handleToggleAdvanced}
                aria-label="Advanced"
                aria-describedby={`${uid}-advanced-description`}
              />
              <Label
                htmlFor={`${uid}-advanced-switch`}
                className="cursor-pointer select-none text-xs font-medium text-foreground"
              >
                Advanced
              </Label>
              <span id={`${uid}-advanced-description`} className="sr-only">
                Show technical details such as internal IDs and calculation
                settings.
              </span>
              <Popover>
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="-mr-1 h-6 w-6 p-0 text-muted-foreground"
                    aria-label="What Advanced shows"
                  >
                    <Info aria-hidden="true" className="h-3.5 w-3.5" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="end" className="w-64 p-3 text-xs">
                  <p className="font-medium">Advanced view</p>
                  <p className="mt-1 text-muted-foreground">
                    Shows internal IDs, calculation settings, and QA exports.
                    This changes what Studio displays.
                  </p>
                </PopoverContent>
              </Popover>
            </div>
          )}

          {isAdvanced && !isExplainLens ? (
            <div className="flex items-center gap-1 pr-0.5">
              <Globe
                aria-hidden="true"
                className="h-3.5 w-3.5 text-muted-foreground"
              />
              <Label htmlFor={`${uid}-header-tz`} className="sr-only">
                Flow Timezone
              </Label>
              <Select
                id={`${uid}-header-tz`}
                value={timezone}
                disabled={!canShowAuthoringChrome}
                searchable
                searchPlaceholder="Search timezone..."
                className="h-8"
                onChange={(e) =>
                  onChangeDocument(
                    updateDocumentMeta(doc, { timezone: e.target.value }),
                  )
                }
              >
                {HEADER_TIMEZONES.map((tz) => (
                  <option key={tz} value={tz}>
                    {tz}
                  </option>
                ))}
                {!HEADER_TIMEZONES.some((t) => t === timezone) && (
                  <option value={timezone}>{timezone}</option>
                )}
              </Select>
            </div>
          ) : (
            <Badge
              variant="outline"
              className="h-8 gap-1 px-2.5 font-normal text-muted-foreground"
              title="Evaluation timezone"
            >
              <Globe aria-hidden="true" className="h-3.5 w-3.5" />
              {timezone}
            </Badge>
          )}

          {canShowAuthoringChrome && (
            <>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 w-8 p-0"
                disabled={!canUndo}
                onClick={() => handleHistoryAction("undo")}
                aria-label="Undo"
                title="Undo"
              >
                <Undo2 aria-hidden="true" className="h-3.5 w-3.5" />
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 w-8 p-0"
                disabled={!canRedo}
                onClick={() => handleHistoryAction("redo")}
                aria-label="Redo"
                title="Redo"
              >
                <Redo2 aria-hidden="true" className="h-3.5 w-3.5" />
              </Button>
            </>
          )}

          {onAutoLayout && canShowAuthoringChrome && isAdvanced && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 px-2.5 text-xs"
              onClick={() => void onAutoLayout()}
              title="Auto-layout graph"
            >
              <LayoutGrid aria-hidden="true" className="mr-1 h-3.5 w-3.5" />
              Auto-Layout
            </Button>
          )}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 gap-1 px-2.5 text-xs"
                title="Share or export"
              >
                Export
                <ChevronDown
                  aria-hidden="true"
                  className="h-3.5 w-3.5 text-muted-foreground"
                />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => void handleGenerateShareUrl()}>
                <Link2 aria-hidden="true" className="h-3.5 w-3.5" />
                {isAdvanced && !isExplainLens
                  ? "Share #pako"
                  : "Copy shareable link"}
              </DropdownMenuItem>
              {isAdvanced && !isExplainLens && (
                <DropdownMenuItem onSelect={handleExportQa}>
                  <Download aria-hidden="true" className="h-3.5 w-3.5" />
                  Export QA Pack
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>

          {canSave && (
            <Button
              type="button"
              size="sm"
              variant={
                hasUnsavedChanges && saveAction === "save"
                  ? "default"
                  : "secondary"
              }
              className="h-8 px-3 text-xs"
              disabled={saveDisabled}
              onClick={() => void handleSave()}
              title={
                saveAction === "download"
                  ? "Download flow JSON"
                  : editTarget
                    ? `Save ${editTarget}`
                    : "Save flow document"
              }
            >
              {saveAction === "download" ? (
                <Download aria-hidden="true" className="mr-1 h-3.5 w-3.5" />
              ) : (
                <Save aria-hidden="true" className="mr-1 h-3.5 w-3.5" />
              )}
              {saveAction === "download"
                ? "Download JSON"
                : saving
                  ? "Saving…"
                  : "Save"}
            </Button>
          )}

          {onPublish && canShowAuthoringChrome && (
            <Button
              type="button"
              size="sm"
              className="h-8 px-3 text-xs"
              disabled={publishing || errorCount > 0}
              onClick={() => void handlePublish()}
              title="Publish flow document"
            >
              <Rocket aria-hidden="true" className="mr-1 h-3.5 w-3.5" />
              {publishing ? "Publishing..." : "Publish"}
            </Button>
          )}
        </div>
      </div>

      {showDraftStatus && (
        <div
          className={cn(
            "flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-md border px-2.5 py-2 text-xs",
            isEditingHere
              ? "border-info/50 bg-info/[0.15]"
              : "border-border bg-muted/25",
          )}
        >
          <span
            className={cn(
              "inline-flex items-center gap-1.5 font-semibold",
              isEditingHere && "text-info-foreground",
            )}
          >
            {isEditingHere && (
              <Pencil aria-hidden="true" className="size-3.5" />
            )}
            {isEditingHere ? "Editing rules" : "Preview"}
          </span>
          {editTarget ? (
            <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
              <span className="text-muted-foreground">
                {saveAction === "save" && onSave ? "Saves to" : "File"}
              </span>
              <span className="break-all font-mono">{editTarget}</span>
            </span>
          ) : (
            <span className="min-w-0 break-all text-muted-foreground">
              {doc.name}
            </span>
          )}
          <output
            aria-live="polite"
            className={cn(
              "inline-flex items-center gap-1.5",
              hasUnsavedChanges
                ? badgeVariants({ variant: "warning" })
                : "text-muted-foreground",
            )}
          >
            {hasUnsavedChanges ? (
              <>
                <span
                  aria-hidden="true"
                  className="size-1.5 rounded-full bg-current"
                />
                {pluralize(draftChangeCount ?? 0, "unsaved change")}
              </>
            ) : (
              "No unsaved changes"
            )}
          </output>
          <span aria-live="polite" className="sr-only">
            {historyMessage && (
              <span key={historyMessage.sequence}>{historyMessage.text}</span>
            )}
          </span>
          {historyMessage && (
            <span aria-hidden="true" className="text-muted-foreground">
              {historyMessage.text}
            </span>
          )}
          {hasUnsavedChanges && draftReview && (
            <Dialog>
              <DialogTrigger asChild>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="ml-auto h-8"
                >
                  Review changes
                </Button>
              </DialogTrigger>
              <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
                <DialogHeader>
                  <DialogTitle>Review unsaved changes</DialogTitle>
                  <DialogDescription>
                    Compare this draft with the saved version of{" "}
                    {editTarget ?? doc.name}.
                  </DialogDescription>
                </DialogHeader>
                {draftReview}
              </DialogContent>
            </Dialog>
          )}
        </div>
      )}

      {visibleActionMessage && (
        <Alert
          variant={visibleActionMessage.kind}
          role={visibleActionMessage.kind === "success" ? "status" : "alert"}
        >
          {visibleActionMessage.kind === "success" ? (
            <CircleCheck aria-hidden="true" />
          ) : (
            <CircleAlert aria-hidden="true" />
          )}
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 break-words">
              <AlertTitle>{visibleActionMessage.title}</AlertTitle>
              {visibleActionMessage.description && (
                <AlertDescription>
                  {visibleActionMessage.description}
                </AlertDescription>
              )}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-8"
              onClick={() => setActionMessage(null)}
            >
              Dismiss
            </Button>
          </div>
        </Alert>
      )}

      {shareOpen && (
        <div className="flex flex-col gap-2 rounded-md border border-border bg-muted/25 p-2.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold">
              {isAdvanced
                ? "Shareable Compressed URL (#pako:)"
                : "Shareable flow link"}
            </span>
            <div className="flex items-center gap-2">
              {copiedShare && (
                <span className="flex items-center gap-1 text-muted-foreground">
                  <Check aria-hidden="true" className="h-3 w-3" /> Copied
                </span>
              )}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-8 px-2 text-xs"
                onClick={() => setShareOpen(false)}
              >
                Close
              </Button>
            </div>
          </div>
          <Input
            aria-label="Encoded share URL"
            readOnly
            value={shareUrl}
            className="h-8 font-mono text-[11px]"
          />
          {canShowAuthoringChrome && isAdvanced && (
            <div className="flex flex-wrap items-center gap-1.5">
              <Input
                aria-label="Import #pako URL"
                value={importDraft}
                onChange={(e) => setImportDraft(e.target.value)}
                placeholder="Paste #pako:... URL or fragment to load"
                className="h-8 flex-1 font-mono text-[11px]"
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-8 px-2.5 text-xs"
                onClick={handleImportHashUrl}
              >
                <Upload aria-hidden="true" className="mr-1 h-3 w-3" />
                Load #pako
              </Button>
            </div>
          )}
          {shareError && (
            <Alert variant="destructive">
              <CircleAlert aria-hidden="true" />
              <AlertTitle>Share link could not be processed</AlertTitle>
              <AlertDescription>{shareError}</AlertDescription>
            </Alert>
          )}
        </div>
      )}

      {qaPackPreview && isAdvanced && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">QA Pack Generated:</span>
            <Badge variant="outline">
              {pluralize(qaPackPreview.vectors.length, "vector")}
            </Badge>
            <Badge variant="outline">
              {pluralize(qaPackPreview.brunoFiles.length, ".bru file")}
            </Badge>
            <Badge variant="outline">
              OpenAPI {String(qaPackPreview.openApiSpec.openapi ?? "3.1.0")}
            </Badge>
            <Badge variant="outline">Playwright + Postman + CSV</Badge>
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-8 px-2 text-xs"
            onClick={() => setQaPackPreview(null)}
          >
            Hide
          </Button>
        </div>
      )}
    </header>
  );
}
