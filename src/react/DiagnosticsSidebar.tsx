import {
  AlertTriangle,
  Check,
  Code2,
  Copy,
  FileCode2,
  Info,
  ShieldAlert,
  Sparkles,
} from "lucide-react";
import * as React from "react";
import {
  type FactCatalog,
  type LogicDocument,
  type StaticDiagnostic,
  analyzeLogicDocument,
  extractFactManifest,
  flowToMermaid,
} from "../core";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card";
import { cn } from "./ui/cn";
import { Separator } from "./ui/separator";

export interface DiagnosticsSidebarProps {
  doc: LogicDocument;
  catalog: FactCatalog;
  diagnostics?: readonly StaticDiagnostic[];
  onSelectState?: (stateId: string) => void;
  onApplyGapSuggestion?: (diagnostic: StaticDiagnostic) => void;
  readOnly?: boolean;
  className?: string;
}

/**
 * Right-hand inspector sidebar displaying live `analyzeLogicDocument`
 * diagnostics (with 1-click "Apply Gap Rule"), `flowToMermaid` diagram source,
 * and static fact manifest details.
 */
export function DiagnosticsSidebar({
  doc,
  catalog,
  diagnostics: providedDiagnostics,
  onSelectState,
  onApplyGapSuggestion,
  readOnly = false,
  className,
}: DiagnosticsSidebarProps): React.JSX.Element {
  const [activeTab, setActiveTab] = React.useState<
    "diagnostics" | "mermaid" | "manifest"
  >("diagnostics");
  const [severityFilter, setSeverityFilter] = React.useState<
    "all" | "error" | "warn" | "info"
  >("all");
  const [copiedMermaid, setCopiedMermaid] = React.useState(false);

  const diagnostics = React.useMemo(
    () => providedDiagnostics ?? analyzeLogicDocument(doc, catalog),
    [providedDiagnostics, doc, catalog],
  );

  const mermaidSource = React.useMemo(() => flowToMermaid(doc), [doc]);
  const manifest = React.useMemo(
    () => extractFactManifest(doc, catalog),
    [doc, catalog],
  );

  const counts = React.useMemo(() => {
    let error = 0;
    let warn = 0;
    let info = 0;
    for (const d of diagnostics) {
      if (d.severity === "error") error++;
      else if (d.severity === "warn") warn++;
      else info++;
    }
    return { error, warn, info };
  }, [diagnostics]);

  const filteredDiagnostics = React.useMemo(() => {
    if (severityFilter === "all") return diagnostics;
    return diagnostics.filter((d) => d.severity === severityFilter);
  }, [diagnostics, severityFilter]);

  const handleCopyMermaid = async () => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      try {
        await navigator.clipboard.writeText(mermaidSource);
        setCopiedMermaid(true);
        setTimeout(() => setCopiedMermaid(false), 1500);
      } catch {
        // Ignore clipboard errors in restricted browsers.
      }
    }
  };

  return (
    <Card className={cn("flex flex-col overflow-hidden", className)}>
      <CardHeader className="border-b border-border bg-muted/25 px-3 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm">Static Analysis</CardTitle>
          <div className="flex items-center gap-1">
            <Badge
              variant={counts.error > 0 ? "destructive" : "outline"}
              className="px-1.5 py-0 text-[10px]"
            >
              {counts.error} err
            </Badge>
            <Badge
              variant={counts.warn > 0 ? "warning" : "outline"}
              className="px-1.5 py-0 text-[10px]"
            >
              {counts.warn} warn
            </Badge>
            <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
              {counts.info} info
            </Badge>
          </div>
        </div>

        <div role="tablist" className="mt-2 flex items-center gap-1">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "diagnostics"}
            onClick={() => setActiveTab("diagnostics")}
            className={cn(
              "rounded border px-2 py-1 text-[11px] font-medium",
              activeTab === "diagnostics"
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border bg-background hover:bg-accent",
            )}
          >
            Findings
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "mermaid"}
            onClick={() => setActiveTab("mermaid")}
            className={cn(
              "rounded border px-2 py-1 text-[11px] font-medium",
              activeTab === "mermaid"
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border bg-background hover:bg-accent",
            )}
          >
            Mermaid
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "manifest"}
            onClick={() => setActiveTab("manifest")}
            className={cn(
              "rounded border px-2 py-1 text-[11px] font-medium",
              activeTab === "manifest"
                ? "border-primary bg-primary text-primary-foreground"
                : "border-border bg-background hover:bg-accent",
            )}
          >
            Manifest
          </button>
        </div>
      </CardHeader>

      <CardContent className="flex flex-1 flex-col gap-3 p-3">
        {activeTab === "diagnostics" && (
          <>
            <div className="flex flex-wrap items-center gap-1">
              {(["all", "error", "warn", "info"] as const).map((sev) => (
                <button
                  key={sev}
                  type="button"
                  aria-pressed={severityFilter === sev}
                  onClick={() => setSeverityFilter(sev)}
                  className={cn(
                    "rounded-full border px-2 py-0.5 text-[11px] capitalize",
                    severityFilter === sev
                      ? "border-primary bg-primary/10 font-semibold text-primary"
                      : "border-border text-muted-foreground hover:bg-accent",
                  )}
                >
                  {sev}
                </button>
              ))}
            </div>

            {filteredDiagnostics.length === 0 ? (
              <div className="rounded-md border border-emerald-500/30 bg-emerald-500/5 p-3 text-xs text-emerald-700 dark:text-emerald-300">
                No diagnostics matching filter. Graph &amp; tables look healthy.
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {filteredDiagnostics.map((diag, idx) => (
                  <div
                    key={`${diag.code}-${diag.stateId ?? "flow"}-${diag.rowId ?? diag.ruleId ?? idx}`}
                    className="flex flex-col gap-1.5 rounded-md border border-border bg-background p-2.5 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1">
                      <div className="flex items-center gap-1.5">
                        {diag.severity === "error" ? (
                          <ShieldAlert className="h-3.5 w-3.5 text-destructive" />
                        ) : diag.severity === "warn" ? (
                          <AlertTriangle className="h-3.5 w-3.5 text-amber-600" />
                        ) : (
                          <Info className="h-3.5 w-3.5 text-sky-600" />
                        )}
                        {diag.code !== "UNCOVERED_DOMAIN_GAP" && (
                          <Badge
                            variant={
                              diag.severity === "error"
                                ? "destructive"
                                : diag.severity === "warn"
                                  ? "warning"
                                  : "secondary"
                            }
                            className="px-1.5 py-0 font-mono text-[10px]"
                          >
                            {diag.code}
                          </Badge>
                        )}
                      </div>
                      {diag.stateId && onSelectState && (
                        <button
                          type="button"
                          onClick={() =>
                            diag.stateId && onSelectState(diag.stateId)
                          }
                          className="font-mono text-[11px] text-primary hover:underline"
                        >
                          @{diag.stateId}
                        </button>
                      )}
                    </div>

                    <p className="text-[11px] leading-snug text-foreground">
                      {diag.code === "UNCOVERED_DOMAIN_GAP"
                        ? "Some inputs use the default route"
                        : diag.message}
                    </p>
                    {diag.code === "UNCOVERED_DOMAIN_GAP" && (
                      <details className="text-[11px] text-muted-foreground">
                        <summary className="cursor-pointer">Details</summary>
                        <p className="mt-1 font-mono">{diag.code}</p>
                        <p>{diag.message}</p>
                        {diag.gapSuggestion && (
                          <p className="mt-1 break-all">
                            Example gap: {JSON.stringify(diag.gapSuggestion)}
                          </p>
                        )}
                      </details>
                    )}

                    {(diag.rowId || diag.ruleId || diag.factId) && (
                      <div className="flex flex-wrap items-center gap-1 font-mono text-[10px] text-muted-foreground">
                        {diag.rowId && <span>row:{diag.rowId}</span>}
                        {diag.ruleId && <span>rule:{diag.ruleId}</span>}
                        {diag.factId && <span>fact:{diag.factId}</span>}
                      </div>
                    )}

                    {diag.gapSuggestion &&
                      !readOnly &&
                      onApplyGapSuggestion && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="mt-1 h-7 w-fit px-2 text-[11px]"
                          onClick={() => onApplyGapSuggestion(diag)}
                        >
                          <Sparkles className="mr-1 h-3 w-3" />
                          Apply Gap Rule
                        </Button>
                      )}
                  </div>
                ))}
              </div>
            )}
          </>
        )}

        {activeTab === "mermaid" && (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="flex items-center gap-1 text-xs font-semibold">
                <Code2 className="h-3.5 w-3.5" />
                Mermaid flowchart LR
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 px-2 text-xs"
                onClick={() => void handleCopyMermaid()}
              >
                {copiedMermaid ? (
                  <Check className="mr-1 h-3 w-3" />
                ) : (
                  <Copy className="mr-1 h-3 w-3" />
                )}
                {copiedMermaid ? "Copied" : "Copy"}
              </Button>
            </div>
            <pre className="max-h-[420px] overflow-auto rounded-md border border-border bg-muted/30 p-2.5 font-mono text-[11px] leading-relaxed">
              {mermaidSource}
            </pre>
          </div>
        )}

        {activeTab === "manifest" && (
          <div className="flex flex-col gap-2.5 text-xs">
            <div className="flex items-center gap-1.5 font-semibold">
              <FileCode2 className="h-3.5 w-3.5" />
              Static Fact Manifest
            </div>
            <div>
              <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                DB Facts ({manifest.dbFactIds.length})
              </div>
              <div className="flex flex-wrap gap-1">
                {manifest.dbFactIds.map((id) => (
                  <Badge
                    key={id}
                    variant="outline"
                    className="font-mono text-[10px]"
                  >
                    {id}
                  </Badge>
                ))}
              </div>
            </div>
            <Separator />
            <div>
              <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                Request Facts ({manifest.reqFactIds.length})
              </div>
              <div className="flex flex-wrap gap-1">
                {manifest.reqFactIds.map((id) => (
                  <Badge
                    key={id}
                    variant="outline"
                    className="font-mono text-[10px]"
                  >
                    {id}
                  </Badge>
                ))}
              </div>
            </div>
            {manifest.derivedFactIds.length > 0 && (
              <>
                <Separator />
                <div>
                  <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                    Derived Facts ({manifest.derivedFactIds.length})
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {manifest.derivedFactIds.map((id) => (
                      <Badge
                        key={id}
                        variant="secondary"
                        className="font-mono text-[10px]"
                      >
                        {id}
                      </Badge>
                    ))}
                  </div>
                </div>
              </>
            )}
            {manifest.unknownFactIds.length > 0 && (
              <>
                <Separator />
                <div>
                  <div className="mb-1 text-[11px] font-medium text-destructive">
                    Unknown Facts ({manifest.unknownFactIds.length})
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {manifest.unknownFactIds.map((id) => (
                      <Badge
                        key={id}
                        variant="destructive"
                        className="font-mono text-[10px]"
                      >
                        {id}
                      </Badge>
                    ))}
                  </div>
                </div>
              </>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
