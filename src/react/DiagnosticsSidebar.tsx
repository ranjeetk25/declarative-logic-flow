import {
  AlertTriangle,
  Check,
  ChevronDown,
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
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card";
import { cn } from "./ui/cn";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "./ui/collapsible";
import { Separator } from "./ui/separator";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";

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
      <Tabs defaultValue="diagnostics">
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
              <Badge
                variant={counts.info > 0 ? "info" : "outline"}
                className="px-1.5 py-0 text-[10px]"
              >
                {counts.info} info
              </Badge>
            </div>
          </div>

          <TabsList aria-label="Analysis views" className="w-fit max-w-full">
            <TabsTrigger value="diagnostics">Findings</TabsTrigger>
            <TabsTrigger value="mermaid">Mermaid</TabsTrigger>
            <TabsTrigger value="manifest">Manifest</TabsTrigger>
          </TabsList>
        </CardHeader>

        <CardContent className="flex flex-1 flex-col gap-3 p-3">
          <TabsContent value="diagnostics" className="mt-0">
            <>
              <div className="flex flex-wrap items-center gap-1">
                {(["all", "error", "warn", "info"] as const).map((sev) => (
                  <Button
                    variant="ghost"
                    size="sm"
                    key={sev}
                    type="button"
                    aria-pressed={severityFilter === sev}
                    onClick={() => setSeverityFilter(sev)}
                    className={cn(
                      "h-auto p-0 rounded-full border px-2 py-0.5 text-[11px] capitalize",
                      severityFilter === sev
                        ? "border-primary bg-primary/10 font-semibold text-primary"
                        : "border-border text-muted-foreground hover:bg-accent",
                    )}
                  >
                    {sev}
                  </Button>
                ))}
              </div>

              {filteredDiagnostics.length === 0 ? (
                <Alert
                  variant={diagnostics.length > 0 ? "info" : "success"}
                  role="note"
                  aria-live="polite"
                >
                  {diagnostics.length > 0 ? (
                    <Info aria-hidden="true" />
                  ) : (
                    <Check aria-hidden="true" />
                  )}
                  <AlertTitle>
                    {diagnostics.length > 0
                      ? "No matching findings"
                      : "No validation findings"}
                  </AlertTitle>
                  <AlertDescription>
                    {diagnostics.length > 0
                      ? "Choose another severity to see findings."
                      : "Static analysis finished without findings."}
                  </AlertDescription>
                </Alert>
              ) : (
                <div className="flex flex-col gap-2">
                  {filteredDiagnostics.map((diag, idx) => (
                    <Alert
                      key={`${diag.code}-${diag.stateId ?? "flow"}-${diag.rowId ?? diag.ruleId ?? idx}`}
                      variant={
                        diag.severity === "error"
                          ? "destructive"
                          : diag.severity === "warn"
                            ? "warning"
                            : "info"
                      }
                      role="note"
                    >
                      {diag.severity === "error" ? (
                        <ShieldAlert aria-hidden="true" />
                      ) : diag.severity === "warn" ? (
                        <AlertTriangle aria-hidden="true" />
                      ) : (
                        <Info aria-hidden="true" />
                      )}
                      <div className="grid min-w-0 gap-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-1">
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs font-medium">
                              {diag.severity === "error"
                                ? "Error"
                                : diag.severity === "warn"
                                  ? "Warning"
                                  : "Info"}
                            </span>
                            {diag.code !== "UNCOVERED_DOMAIN_GAP" && (
                              <Badge
                                variant="outline"
                                className="px-1.5 py-0 font-mono text-[10px]"
                              >
                                {diag.code}
                              </Badge>
                            )}
                          </div>
                          {diag.stateId && onSelectState && (
                            <Button
                              variant="ghost"
                              size="sm"
                              type="button"
                              onClick={() =>
                                diag.stateId && onSelectState(diag.stateId)
                              }
                              className="h-auto p-0 font-mono text-[11px] text-primary hover:underline"
                            >
                              @{diag.stateId}
                            </Button>
                          )}
                        </div>

                        <AlertTitle className="mb-0 break-words leading-snug">
                          {diag.code === "UNCOVERED_DOMAIN_GAP"
                            ? "Some inputs use the default route"
                            : diag.message}
                        </AlertTitle>
                        {diag.code === "UNCOVERED_DOMAIN_GAP" && (
                          <Collapsible className="text-xs text-muted-foreground">
                            <CollapsibleTrigger asChild>
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-auto gap-1 px-1 py-1 text-xs [&[data-state=open]>svg]:rotate-180"
                              >
                                <ChevronDown aria-hidden="true" /> Details
                              </Button>
                            </CollapsibleTrigger>
                            <CollapsibleContent
                              forceMount
                              className="data-[state=closed]:hidden"
                            >
                              <p className="mt-1 font-mono">{diag.code}</p>
                              <p>{diag.message}</p>
                              {diag.gapSuggestion && (
                                <p className="mt-1 break-all">
                                  Example gap:{" "}
                                  {JSON.stringify(diag.gapSuggestion)}
                                </p>
                              )}
                            </CollapsibleContent>
                          </Collapsible>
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
                    </Alert>
                  ))}
                </div>
              )}
            </>
          </TabsContent>

          <TabsContent value="mermaid" className="mt-0">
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
          </TabsContent>

          <TabsContent value="manifest" className="mt-0">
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
          </TabsContent>
        </CardContent>
      </Tabs>
    </Card>
  );
}
