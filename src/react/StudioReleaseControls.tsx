import * as React from "react";
import { canonicalizeJson, diffLogicDocuments } from "../core";
import type { LogicDocument } from "../core/types";
import { LogicDocumentDiff } from "./LogicDocumentDiff";
import type { LogicStudioRelease } from "./types";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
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
      setMessage("Draft saved.");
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
      setMessage(
        `Published version v${version.version}. Activate it in Version History.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(null);
    }
  };

  return (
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
        {behind && <Badge variant="destructive">Draft Behind Live</Badge>}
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
            <Button
              type="button"
              size="sm"
              disabled={!saved || Boolean(pending) || errorCount > 0}
              onClick={() => {
                setAllowStaleBase(false);
                setReviewKey(currentKey);
              }}
            >
              Review changes
            </Button>
          </div>
        )}
      </div>
      {!saved && !readOnly && (
        <p className="text-sm text-muted-foreground">
          Save this draft before publishing.
        </p>
      )}
      {errorCount > 0 && !readOnly && (
        <p className="text-sm text-muted-foreground">
          Resolve verification errors before publishing.
        </p>
      )}
      {reviewing && !readOnly && (
        <form
          className="grid gap-3 border-t border-border pt-3"
          onSubmit={(event) => void doPublish(event)}
        >
          <h3 className="font-medium">Review changes</h3>
          <p className="text-sm text-muted-foreground">
            Publishing creates a version. The current live version stays active
            until you activate the new version in Version History.
          </p>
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
            <label className="flex items-start gap-2 text-sm">
              <input
                className="mt-1"
                type="checkbox"
                checked={allowStaleBase}
                onChange={(event) =>
                  setAllowStaleBase(event.currentTarget.checked)
                }
              />
              This draft is based on{" "}
              {draft?.baseVersion == null
                ? "no version"
                : `v${draft.baseVersion}`}
              ; live is{" "}
              {activeVersion == null ? "not set" : `v${activeVersion}`}. I
              reviewed the live version and want to publish this older draft.
            </label>
          )}
          <label htmlFor="changelog" className="grid gap-1 text-sm">
            Changelog (optional)
            <Textarea
              id="changelog"
              value={changelog}
              onChange={(event) => setChangelog(event.currentTarget.value)}
            />
          </label>
          <div className="flex gap-2">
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
          </div>
        </form>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {message && (
        <output className="text-sm text-muted-foreground">{message}</output>
      )}
    </section>
  );
}
