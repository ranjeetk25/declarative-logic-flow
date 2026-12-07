import type { LogicDocument } from "../core";
import type { StudioParityReport, StudioServiceRule } from "./types";

export function getStudioTrustStatus(
  doc: LogicDocument,
  report: StudioParityReport | undefined,
  currentLogicHash: string,
  catalogVersion?: string,
) {
  const approvalHash = doc.meta?.approvedLogicHash;
  const timezone = doc.timezone ?? null;
  const approvalChanged =
    approvalHash !== currentLogicHash ||
    (doc.meta?.approvedTimezone !== undefined &&
      doc.meta.approvedTimezone !== timezone) ||
    (doc.meta?.approvedCatalogVersion !== undefined &&
      doc.meta.approvedCatalogVersion !== catalogVersion);
  const approval = !doc.meta?.approvedBy
    ? "Pending approval"
    : !approvalHash
      ? "Approval version unrecorded"
      : approvalChanged
        ? "Changed since approval"
        : "Approved for this version";

  const scopedReport =
    report && (!report.flowId || report.flowId === doc.id) ? report : undefined;
  const sourceRevision = doc.meta?.sourceRevision;
  const staleReasons = [];
  if (scopedReport?.logicHash && scopedReport.logicHash !== currentLogicHash) {
    staleReasons.push("Flow logic changed");
  }
  if (
    scopedReport?.timezone !== undefined &&
    scopedReport.timezone !== timezone
  ) {
    staleReasons.push("Flow timezone changed");
  }
  if (
    scopedReport?.catalogVersion !== undefined &&
    scopedReport.catalogVersion !== catalogVersion
  ) {
    staleReasons.push("Fact catalog changed");
  }
  if (
    scopedReport?.serviceRevision &&
    sourceRevision &&
    scopedReport.serviceRevision !== sourceRevision
  ) {
    staleReasons.push("Service revision changed");
  }
  return { approval, approvalHash, report: scopedReport, staleReasons };
}

export function compareStudioServiceRules(
  flowRules: readonly StudioServiceRule[],
  serviceRules: readonly StudioServiceRule[],
) {
  const identity = (rule: StudioServiceRule) =>
    JSON.stringify([rule.flowId, rule.ruleId]);
  const flowIds = new Set(flowRules.map(identity));
  const serviceIds = new Set(serviceRules.map(identity));
  return {
    onlyInService: serviceRules.filter((rule) => !flowIds.has(identity(rule))),
    onlyInFlow: flowRules.filter((rule) => !serviceIds.has(identity(rule))),
  };
}

export function renderPrintableStudioReport(lines: readonly string[]): string {
  const entities: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
  };
  const escapeHtml = (value: string) =>
    value.replace(/[&<>"]/g, (character) => entities[character] ?? character);
  const [title = "Flow sign-off", ...details] = lines;
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>
@page { margin: 15mm; }
body { color: #111; font: 11pt system-ui, sans-serif; max-width: 165mm; margin: 2rem auto; padding: 0 1rem; }
h1 { font-size: 18pt; } li { overflow-wrap: anywhere; margin: .25rem 0; }
@media print { body { margin: 0; padding: 0; } }
</style><main><h1>${escapeHtml(title)}</h1><ul>${details.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul>
<p>Reviewed by ____________________ &nbsp; Date ______________</p></main></html>`;
}
