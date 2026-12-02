import { AlertTriangle, CircleAlert, CircleCheck, Info } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { canonicalizeJson, diffLogicDocuments } from "../core";
import type { LogicDocument } from "../core/types";
import { LogicDocumentDiff } from "./LogicDocumentDiff";
import type { LogicStudioRelease } from "./types";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog";
import { Label } from "./ui/label";
import { Textarea } from "./ui/textarea";

export function StudioReleaseControls({
  document,
  release,
  errorCount,
  readOnly,
}: {
  document: LogicDocument;
  release: LogicStudioRelease;
  errorCount: number;
  readOnly: boolean;
}) {
  const { state, activeDocument } = release;
  const { activeVersion } = state;
  const incomingDraft = state.draft;
  const [lastSaved, setLastSaved] = React.useState(incomingDraft);
  const [pending, setPending] = React.useState<"save" | "publish" | null>(null);
  const [message, setMessage] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [reviewKey, setReviewKey] = React.useState<string | null>(null);
  const [allowStaleBase, setAllowStaleBase] = React.useState(false);
  const [changelog, setChangelog] = React.useState("");
  const changelogId = React.useId();
  const staleBaseId = React.useId();

  const canonical = canonicalizeJson(document);
  // A changed server hash is valid for this editor only once it has loaded that document.
  const draft =
    incomingDraft && canonicalizeJson(incomingDraft.document) === canonical
      ? incomingDraft
      : lastSaved;
  const saved =
    draft !== null && canonicalizeJson(draft.document) === canonical;
  const behind = draft !== null && draft.baseVersion !== activeVersion;
  const currentKey = JSON.stringify([
    activeVersion,
    draft?.draftHash,
    canonical,
  ]);
  const reviewing = reviewKey === currentKey;

  const doSave = async () => {
    if (readOnly || pending) return;
    setPending("save");
    setError(null);
    setMessage(null);
    try {
      setLastSaved(
        await release.onSaveDraft(document, {
          expectedDraftHash: draft?.draftHash ?? null,
        }),
      );
      toast.success("Draft saved");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(null);
    }
  };

  const doPublish = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (
      readOnly ||
      pending ||
      !draft ||
      !saved ||
      errorCount ||
      !reviewing ||
      (behind && !allowStaleBase)
    )
      return;
    setPending("publish");
    setMessage(null);
    setError(null);
    try {
      const version = await release.onPublishVersion({
        changelog: changelog.trim() || undefined,
        expectedDraftHash: draft.draftHash,
        allowStaleBase: behind && allowStaleBase,
      });
      setReviewKey(null);
      setChangelog("");
      setMessage(`Published version v${version.version}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(null);
    }
  };

  return (
    <Dialog
      open={reviewing && !readOnly}
      onOpenChange={(open) => {
        if (open) {
          setAllowStaleBase(false);
          setReviewKey(currentKey);
        } else {
          setReviewKey(null);
        }
      }}
    >
      <section
        aria-label="Draft release"
        className="grid gap-3 rounded-xl border border-border bg-card p-4"
      >
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary">DRAFT — NOT LIVE</Badge>
          <span className="text-sm text-muted-foreground">
            Live version {activeVersion === null ? "—" : `v${activeVersion}`}
            {" · "}
            Draft base{" "}
            {draft?.baseVersion == null ? "—" : `v${draft.baseVersion}`}
          </span>
          {behind && (
            <Badge variant="warning" className="gap-1">
              <AlertTriangle aria-hidden="true" className="size-3" /> Draft
              Behind Live
            </Badge>
          )}
          {!readOnly && (
            <div className="ml-auto flex gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={Boolean(pending)}
                onClick={() => void doSave()}
              >
                {pending === "save" ? "Saving…" : "Save draft"}
              </Button>
              <DialogTrigger asChild>
                <Button
                  type="button"
                  size="sm"
                  disabled={!saved || Boolean(pending) || errorCount > 0}
                >
                  Review changes
                </Button>
              </DialogTrigger>
            </div>
          )}
        </div>
        {errorCount > 0 && !readOnly && (
          <Alert variant="destructive" role="note">
            <CircleAlert aria-hidden="true" />
            <AlertTitle>Publishing blocked</AlertTitle>
            <AlertDescription>
              Resolve verification errors before publishing.
            </AlertDescription>
          </Alert>
        )}
        {!saved && !readOnly && errorCount === 0 && (
          <Alert variant="info" role="note">
            <Info aria-hidden="true" />
            <AlertTitle>Draft has unsaved changes</AlertTitle>
            <AlertDescription>
              Save this draft before reviewing changes.
            </AlertDescription>
          </Alert>
        )}
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
          <form
            className="grid min-w-0 gap-4"
            onSubmit={(event) => void doPublish(event)}
          >
            <DialogHeader>
              <DialogTitle>Review changes</DialogTitle>
              <DialogDescription>
                Publishing creates a version. The current live version stays
                active until you activate the new version in Version History.
              </DialogDescription>
            </DialogHeader>
            {activeDocument ? (
              <LogicDocumentDiff
                diff={diffLogicDocuments(activeDocument, document)}
              />
            ) : (
              <p className="text-sm text-muted-foreground">
                No active document to compare.
              </p>
            )}
            {behind && (
              <div className="flex items-start gap-2">
                <Checkbox
                  id={staleBaseId}
                  className="mt-0.5"
                  checked={allowStaleBase}
                  onCheckedChange={(checked) =>
                    setAllowStaleBase(checked === true)
                  }
                />
                <Label htmlFor={staleBaseId} className="leading-normal">
                  This draft is based on{" "}
                  {draft?.baseVersion == null
                    ? "no version"
                    : `v${draft.baseVersion}`}
                  ; live is{" "}
                  {activeVersion == null ? "not set" : `v${activeVersion}`}. I
                  reviewed the live version and want to publish this older
                  draft.
                </Label>
              </div>
            )}
            <div className="grid gap-1.5">
              <Label htmlFor={changelogId}>Changelog (optional)</Label>
              <Textarea
                id={changelogId}
                value={changelog}
                onChange={(event) => setChangelog(event.currentTarget.value)}
              />
            </div>
            {error && (
              <Alert variant="destructive">
                <CircleAlert aria-hidden="true" />
                <AlertTitle>Could not publish version</AlertTitle>
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
            <DialogFooter>
              <Button
                type="submit"
                size="sm"
                disabled={Boolean(pending) || (behind && !allowStaleBase)}
              >
                {pending === "publish" ? "Publishing…" : "Publish version"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setReviewKey(null)}
              >
                Cancel
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
        {error && !reviewing && (
          <Alert variant="destructive">
            <CircleAlert aria-hidden="true" />
            <AlertTitle>Draft release action failed</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
        {message && (
          <Alert variant="success" role="note" aria-live="polite">
            <CircleCheck aria-hidden="true" />
            <AlertTitle>{message}</AlertTitle>
            <AlertDescription>Activate it in Version History.</AlertDescription>
          </Alert>
        )}
      </section>
    </Dialog>
  );
}
