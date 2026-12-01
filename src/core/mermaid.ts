import { formatSubflowKey } from "./subflow";
import type { LogicDocument, LogicGraph, LogicStateNode } from "./types";

function escapeLabel(text: string): string {
  return text
    .replace(/"/g, "'")
    .replace(/[\r\n]+/g, " ")
    .trim();
}

function makeMermaidIdAllocator(): (stateId: string) => string {
  const map = new Map<string, string>();
  const used = new Set<string>(["__start__"]);

  return (stateId: string): string => {
    const existing = map.get(stateId);
    if (existing) return existing;

    const base = `n_${stateId.replace(/[^a-zA-Z0-9_]/g, "_") || "state"}`;
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}_${suffix}`;
      suffix++;
    }
    used.add(candidate);
    map.set(stateId, candidate);
    return candidate;
  };
}

function formatNodeDeclaration(
  mermaidId: string,
  stateId: string,
  state: LogicStateNode,
): string {
  const title = escapeLabel(state.label ?? stateId);

  switch (state.kind) {
    case "branch":
      return `  ${mermaidId}{"${title}"}`;

    case "decisionTable": {
      const rowIds = state.rows.map((r) => r.id);
      const preview =
        rowIds.length <= 4
          ? rowIds.join(", ")
          : `${rowIds.slice(0, 4).join(", ")}, ...`;
      const rowSummary =
        rowIds.length === 0
          ? "0 rows"
          : `${rowIds.length} ${rowIds.length === 1 ? "row" : "rows"}: ${preview}`;
      return `  ${mermaidId}["${escapeLabel(`${title} [${state.hitPolicy}] (${rowSummary})`)}"]`;
    }

    case "compute": {
      const keys = state.assignments.map((a) => a.key);
      const summary =
        keys.length === 0
          ? "no assignments"
          : keys.length <= 3
            ? keys.join(", ")
            : `${keys.slice(0, 3).join(", ")}, ...`;
      return `  ${mermaidId}["${escapeLabel(`${title} [compute]: ${summary}`)}"]`;
    }

    case "step": {
      const screenPart = state.screen ? ` (${state.screen})` : "";
      return `  ${mermaidId}(["${escapeLabel(`${title} [step]${screenPart}`)}"])`;
    }

    case "subflow": {
      const refLabel = formatSubflowKey(state.flowRef);
      return `  ${mermaidId}[["${escapeLabel(`${title} [subflow] ${refLabel}`)}"]]`;
    }

    case "terminal":
      return `  ${mermaidId}(("${escapeLabel(`${title} [${state.exitPort}]`)}"))`;
  }
}

/**
 * Render a `LogicDocument` or `LogicGraph` into a deterministic Mermaid
 * `flowchart LR` diagram covering all state kinds and transitions.
 */
export function flowToMermaid(input: LogicDocument | LogicGraph): string {
  const graph = "logic" in input ? input.logic : input;
  const getId = makeMermaidIdAllocator();
  const lines: string[] = ["flowchart LR"];

  const stateEntries = Object.entries(graph.states);
  for (const [stateId] of stateEntries) {
    getId(stateId);
  }

  const missingRefs = new Set<string>();
  const ensureTargetId = (targetId: string): string => {
    if (!Object.hasOwn(graph.states, targetId)) {
      missingRefs.add(targetId);
    }
    return getId(targetId);
  };

  if (graph.initialState) {
    const initMid = ensureTargetId(graph.initialState);
    lines.push('  __start__(["Start"])');
    lines.push(`  __start__ --> ${initMid}`);
  }

  for (const [stateId, state] of stateEntries) {
    const mid = getId(stateId);
    lines.push(formatNodeDeclaration(mid, stateId, state));
  }

  for (const [stateId, state] of stateEntries) {
    const fromMid = getId(stateId);

    switch (state.kind) {
      case "branch": {
        for (const rule of state.rules) {
          const toMid = ensureTargetId(rule.target);
          const ruleLabel = escapeLabel(
            (rule.label ?? rule.id) +
              (rule.enabled === false ? " [disabled]" : ""),
          );
          lines.push(`  ${fromMid} -->|"${ruleLabel}"| ${toMid}`);
        }
        const defMid = ensureTargetId(state.defaultTarget);
        lines.push(`  ${fromMid} -->|"default"| ${defMid}`);
        break;
      }

      case "decisionTable": {
        const groupedTargets = new Map<string, string[]>();
        for (const row of state.rows) {
          if (row.target === undefined) continue;
          let list = groupedTargets.get(row.target);
          if (!list) {
            list = [];
            groupedTargets.set(row.target, list);
          }
          list.push(row.id + (row.enabled === false ? " [disabled]" : ""));
        }
        for (const [targetId, rowIds] of groupedTargets.entries()) {
          const toMid = ensureTargetId(targetId);
          lines.push(
            `  ${fromMid} -->|"${escapeLabel(rowIds.join(", "))}"| ${toMid}`,
          );
        }
        if (state.defaultTarget !== undefined) {
          const defMid = ensureTargetId(state.defaultTarget);
          lines.push(`  ${fromMid} -->|"default"| ${defMid}`);
        }
        break;
      }

      case "compute": {
        const toMid = ensureTargetId(state.next);
        lines.push(`  ${fromMid} -->|"next"| ${toMid}`);
        break;
      }

      case "step": {
        for (const tr of state.transitions) {
          const toMid = ensureTargetId(tr.target);
          const lbl = tr.label ? `${tr.event} (${tr.label})` : tr.event;
          lines.push(`  ${fromMid} -->|"${escapeLabel(lbl)}"| ${toMid}`);
        }
        break;
      }

      case "subflow": {
        const sortedRoutes = Object.entries(state.outputRoutes).sort(
          ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
        );
        for (const [port, targetId] of sortedRoutes) {
          const toMid = ensureTargetId(targetId);
          lines.push(`  ${fromMid} -->|"${escapeLabel(port)}"| ${toMid}`);
        }
        if (state.defaultTarget !== undefined) {
          const defMid = ensureTargetId(state.defaultTarget);
          lines.push(`  ${fromMid} -->|"default"| ${defMid}`);
        }
        break;
      }

      case "terminal":
        break;
    }
  }

  for (const missingId of missingRefs) {
    const mid = getId(missingId);
    lines.push(`  ${mid}["${escapeLabel(`missing: ${missingId}`)}"]`);
  }

  return lines.join("\n");
}
