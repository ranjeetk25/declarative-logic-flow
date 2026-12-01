import {
  Check,
  ChevronDown,
  CircleAlert,
  CircleCheck,
  Download,
  Globe,
  LayoutGrid,
  Link2,
  Lock,
  Redo2,
  Rocket,
  Save,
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
  syncLogicDocument,
  updateDocumentMeta,
} from "./studioState";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Badge } from "./ui/badge";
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
import { Select } from "./ui/select";

const HEADER_TIMEZONES = [
  "UTC",
  "Asia/Kolkata",
  "America/New_York",
  "Europe/London",
  "Asia/Singapore",
] as const;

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
  className?: string;
}

/**
 * Studio top toolbar providing title/timezone controls, undo/redo,
 * auto-layout, `#pako:` URL sharing, QA Automation Pack export, and save/publish hooks.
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
  className,
}: StudioHeaderProps): React.JSX.Element {
  const uid = React.useId();
  const [shareOpen, setShareOpen] = React.useState(false);
  const [shareUrl, setShareUrl] = React.useState<string>("");
  const [importDraft, setImportDraft] = React.useState<string>("");
  const [shareError, setShareError] = React.useState<string | null>(null);
  const [copiedShare, setCopiedShare] = React.useState(false);

  const [qaPackPreview, setQaPackPreview] =
    React.useState<QaAutomationPack | null>(null);
  const [saving, setSaving] = React.useState(false);
  const [publishing, setPublishing] = React.useState(false);
  const [actionMessage, setActionMessage] = React.useState<{
    kind: "success" | "destructive";
    title: string;
    description?: string;
  } | null>(null);

  const timezone = doc.timezone ?? catalog.defaultTimezone ?? "UTC";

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
        title: "Could not export QA pack",
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleSave = async () => {
    if (!onSave || readOnly || saving) return;
    setSaving(true);
    setActionMessage(null);
    try {
      await onSave(doc);
      setActionMessage({ kind: "success", title: "Flow document saved" });
    } catch (err) {
      setActionMessage({
        kind: "destructive",
        title: "Could not save flow document",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSaving(false);
    }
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
        "flex flex-col gap-2 rounded-lg border border-border bg-card px-3 py-2",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {readOnly ? (
            <h1 className="text-sm font-semibold">{doc.name}</h1>
          ) : (
            <Input
              aria-label="Flow name"
              value={doc.name}
              onChange={(e) =>
                onChangeDocument(
                  updateDocumentMeta(doc, { name: e.target.value }),
                )
              }
              className="h-8 w-56 max-w-full border-transparent bg-transparent px-2 text-sm font-semibold shadow-none hover:border-border focus-visible:border-border"
            />
          )}

          <Dialog>
            <DialogTrigger asChild>
              <Button type="button" variant="ghost" size="sm">
                Flow info
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Flow info</DialogTitle>
                <DialogDescription>{doc.name}</DialogDescription>
              </DialogHeader>
              <dl className="space-y-3 text-sm text-muted-foreground">
                <div>
                  <dt>Flow ID</dt>
                  <dd className="break-all font-mono text-foreground">
                    {doc.id}
                  </dd>
                </div>
                <div>
                  <dt>Version</dt>
                  <dd className="text-foreground">{doc.version ?? 1}</dd>
                </div>
                <div>
                  <dt>Logic hash</dt>
                  <dd className="break-all font-mono text-foreground">
                    {doc.contract.logicHash}
                  </dd>
                </div>
              </dl>
            </DialogContent>
          </Dialog>

          {readOnly && (
            <Badge variant="secondary" className="gap-1 text-[11px]">
              <Lock className="h-3 w-3" />
              Read-Only
            </Badge>
          )}
          <Badge
            variant={errorCount > 0 ? "destructive" : "success"}
            className="gap-1 font-medium"
          >
            {errorCount > 0 ? (
              <>
                <CircleAlert aria-hidden="true" className="size-3" />
                {errorCount} validation {errorCount === 1 ? "error" : "errors"}
              </>
            ) : (
              <>
                <Check aria-hidden="true" className="size-3" /> No validation
                errors
              </>
            )}
          </Badge>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="flex items-center gap-1 pr-1">
            <Globe className="h-3.5 w-3.5 text-muted-foreground" />
            <Label htmlFor={`${uid}-header-tz`} className="sr-only">
              Flow Timezone
            </Label>
            <Select
              id={`${uid}-header-tz`}
              value={timezone}
              disabled={readOnly}
              searchable
              searchPlaceholder="Search timezone..."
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

          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 px-2"
            disabled={readOnly || !canUndo}
            onClick={onUndo}
            aria-label="Undo"
          >
            <Undo2 className="h-3.5 w-3.5" />
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 px-2"
            disabled={readOnly || !canRedo}
            onClick={onRedo}
            aria-label="Redo"
          >
            <Redo2 className="h-3.5 w-3.5" />
          </Button>

          {onAutoLayout && !readOnly && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-8 px-2.5 text-xs"
              onClick={() => void onAutoLayout()}
            >
              <LayoutGrid className="mr-1 h-3.5 w-3.5" />
              Auto-Layout
            </Button>
          )}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" size="sm" variant="outline">
                Export
                <ChevronDown
                  aria-hidden="true"
                  className="size-3.5 text-muted-foreground"
                />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => void handleGenerateShareUrl()}>
                <Link2 aria-hidden="true" className="size-3.5" />
                Share #pako
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={handleExportQa}>
                <Download aria-hidden="true" className="size-3.5" />
                Export QA Pack
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          {onSave && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="h-8 px-3 text-xs"
              disabled={readOnly || saving}
              onClick={() => void handleSave()}
            >
              <Save className="mr-1 h-3.5 w-3.5" />
              {saving ? "Saving..." : "Save"}
            </Button>
          )}

          {onPublish && (
            <Button
              type="button"
              size="sm"
              className="h-8 px-3 text-xs"
              disabled={readOnly || publishing || errorCount > 0}
              onClick={() => void handlePublish()}
            >
              <Rocket className="mr-1 h-3.5 w-3.5" />
              {publishing ? "Publishing..." : "Publish"}
            </Button>
          )}
        </div>
      </div>

      {actionMessage && (
        <Alert
          variant={actionMessage.kind}
          role={actionMessage.kind === "success" ? "status" : "alert"}
        >
          {actionMessage.kind === "success" ? (
            <CircleCheck aria-hidden="true" />
          ) : (
            <CircleAlert aria-hidden="true" />
          )}
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 break-words">
              <AlertTitle>{actionMessage.title}</AlertTitle>
              {actionMessage.description && (
                <AlertDescription>{actionMessage.description}</AlertDescription>
              )}
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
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
              Shareable Compressed URL (#pako:)
            </span>
            <div className="flex items-center gap-2">
              {copiedShare && (
                <span className="flex items-center gap-1 text-muted-foreground">
                  <Check className="h-3 w-3" /> Copied
                </span>
              )}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-xs"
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
            className="h-7 font-mono text-[11px]"
          />
          {!readOnly && (
            <div className="flex flex-wrap items-center gap-1.5">
              <Input
                aria-label="Import #pako URL"
                value={importDraft}
                onChange={(e) => setImportDraft(e.target.value)}
                placeholder="Paste #pako:... URL or fragment to load"
                className="h-7 flex-1 font-mono text-[11px]"
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2.5 text-xs"
                onClick={handleImportHashUrl}
              >
                <Upload className="mr-1 h-3 w-3" />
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

      {qaPackPreview && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">QA Pack Generated:</span>
            <Badge variant="outline">
              {qaPackPreview.vectors.length} vectors
            </Badge>
            <Badge variant="outline">
              {qaPackPreview.brunoFiles.length} .bru files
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
            className="h-6 px-2 text-xs"
            onClick={() => setQaPackPreview(null)}
          >
            Hide
          </Button>
        </div>
      )}
    </header>
  );
}
