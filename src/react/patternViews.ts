import {
  type DetectedFlowPattern,
  type DetectedFlowPatternKind,
  type LogicDocument,
  type PatternViewId,
  detectFlowPatterns,
  isForbiddenObjectKey,
} from "../core";

export interface PatternViewSpec {
  id: PatternViewId;
  patternKind?: DetectedFlowPatternKind;
  label: string;
  simpleLabel: string;
  description: string;
  supportsEdit: boolean;
}

export const PATTERN_VIEW_REGISTRY: Readonly<
  Record<PatternViewId, PatternViewSpec>
> = {
  standard: {
    id: "standard",
    label: "Standard View",
    simpleLabel: "Standard view",
    description: "Default rule editor and graph view.",
    supportsEdit: true,
  },
  outcomeChainFlow: {
    id: "outcomeChainFlow",
    patternKind: "outcomeChain",
    label: "Flow Map",
    simpleLabel: "Flow Map",
    description:
      "Ranked outcome nodes with curved promotion and demotion arcs.",
    supportsEdit: true,
  },
  outcomeChainMatrix: {
    id: "outcomeChainMatrix",
    patternKind: "outcomeChain",
    label: "Transition Matrix",
    simpleLabel: "Matrix",
    description: "K x K grid of from-to outcome transitions and guards.",
    supportsEdit: true,
  },
  outcomeChainSankey: {
    id: "outcomeChainSankey",
    patternKind: "outcomeChain",
    label: "Corpus Flow",
    simpleLabel: "Corpus Flow",
    description:
      "Initial-to-final outcome distribution across tested scenarios.",
    supportsEdit: false,
  },
  pivotGrid2D: {
    id: "pivotGrid2D",
    patternKind: "pivotGrid2D",
    label: "2D Pivot Grid",
    simpleLabel: "2D Pivot",
    description: "Cross-tabulated matrix of two primary input dimensions.",
    supportsEdit: true,
  },
  lifecycleMatrix: {
    id: "lifecycleMatrix",
    patternKind: "lifecycleMatrix",
    label: "Lifecycle Matrix",
    simpleLabel: "State x Event",
    description: "Interactive state-by-event matrix and event stepper.",
    supportsEdit: false,
  },
  scorecard: {
    id: "scorecard",
    patternKind: "scorecard",
    label: "Scorecard",
    simpleLabel: "Scorecard",
    description: "Weighted factor contributions and threshold cutoff ruler.",
    supportsEdit: false,
  },
  waterfall: {
    id: "waterfall",
    patternKind: "calculationWaterfall",
    label: "Calculation Waterfall",
    simpleLabel: "Waterfall",
    description: "Step-by-step arithmetic receipt and running total.",
    supportsEdit: false,
  },
  gatekeeperFunnel: {
    id: "gatekeeperFunnel",
    patternKind: "gatekeeperFunnel",
    label: "Gatekeeper Funnel",
    simpleLabel: "Gate Funnel",
    description: "Ordered fail-fast eligibility checklist and pass rates.",
    supportsEdit: false,
  },
  decisionTree: {
    id: "decisionTree",
    patternKind: "decisionTree",
    label: "Decision Tree",
    simpleLabel: "Decision Tree",
    description: "Collapsible outline of nested conditional branches.",
    supportsEdit: false,
  },
  ladder: {
    id: "ladder",
    patternKind: "fallbackCascade",
    label: "Priority Ladder",
    simpleLabel: "Ladder",
    description: "Ordered first-match fallback cascade.",
    supportsEdit: true,
  },
};

/** Return eligible view specs for the active state (or whole flow). */
export function getEligiblePatternViews(
  doc: LogicDocument,
  stateId?: string,
  detectedPatterns?: readonly DetectedFlowPattern[],
): PatternViewSpec[] {
  const detected = detectedPatterns ?? detectFlowPatterns(doc);
  const state =
    stateId &&
    !isForbiddenObjectKey(stateId) &&
    Object.hasOwn(doc.logic.states, stateId)
      ? doc.logic.states[stateId]
      : undefined;

  const ids: PatternViewId[] = [];
  const push = (id: PatternViewId) => {
    if (!ids.includes(id)) ids.push(id);
  };

  if (state?.kind === "outcomeChain") {
    push("outcomeChainFlow");
    push("outcomeChainMatrix");
    push("outcomeChainSankey");
    push("standard");
    return ids.map((id) => PATTERN_VIEW_REGISTRY[id]);
  }

  for (const pat of detected) {
    if (stateId && !pat.stateIds.includes(stateId)) continue;
    push(pat.defaultViewId);
    if (pat.kind === "outcomeChain") {
      push("outcomeChainMatrix");
      push("outcomeChainSankey");
    }
  }
  push("standard");
  return ids.map((id) => PATTERN_VIEW_REGISTRY[id]);
}

function sessionKey(flowId: string, stateId?: string): string {
  return `dlf:stateView:${flowId}:${stateId ?? "__flow__"}`;
}

/** Read per-tab ephemeral view override from URL query or sessionStorage (SSR-safe). */
export function readSessionViewOverride(
  flowId: string,
  stateId?: string,
): string | null {
  if (typeof window === "undefined") return null;
  try {
    const params = new URLSearchParams(window.location.search);
    const fromUrl = params.get("stateView")?.trim();
    if (fromUrl) return fromUrl;
    return window.sessionStorage.getItem(sessionKey(flowId, stateId));
  } catch {
    return null;
  }
}

/** Persist per-tab ephemeral view override (NEVER mutates `doc.ui`). */
export function writeSessionViewOverride(
  flowId: string,
  viewId: string | null,
  stateId?: string,
): void {
  if (typeof window === "undefined") return;
  try {
    const key = sessionKey(flowId, stateId);
    if (viewId) {
      window.sessionStorage.setItem(key, viewId);
    } else {
      window.sessionStorage.removeItem(key);
    }
    if (typeof window.history?.replaceState === "function") {
      const url = new URL(window.location.href);
      if (viewId) url.searchParams.set("stateView", viewId);
      else url.searchParams.delete("stateView");
      window.history.replaceState(null, "", url.toString());
    }
  } catch {
    // Ignore storage/history restrictions in sandboxed iframes
  }
}

/** Explicitly persist a default view preference on `doc.ui` (hash-safe). */
export function setDocumentDefaultView(
  doc: LogicDocument,
  viewId: string,
  stateId?: string,
): LogicDocument {
  if (stateId && !isForbiddenObjectKey(stateId)) {
    return {
      ...doc,
      ui: {
        ...doc.ui,
        stateViews: {
          ...(doc.ui.stateViews ?? {}),
          [stateId]: viewId,
        },
      },
    };
  }
  return {
    ...doc,
    ui: {
      ...doc.ui,
      preferredView: viewId,
    },
  };
}
