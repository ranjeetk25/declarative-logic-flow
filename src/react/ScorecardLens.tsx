import { BarChart3, CheckCircle2, Gauge } from "lucide-react";
import * as React from "react";
import {
  type EvaluationResult,
  type FactCatalog,
  type LogicDocument,
  type ScorecardBand,
  buildScorecardModel,
  formatFactLabel,
  formatStateLabel,
} from "../core";
import { Badge } from "./ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "./ui/card";
import { cn } from "./ui/cn";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "./ui/table";

export interface ScorecardLensProps {
  doc: LogicDocument;
  evalResult?: EvaluationResult;
  snapshot?: {
    db: Readonly<Record<string, unknown>>;
    req: Readonly<Record<string, unknown>>;
  };
  catalog?: FactCatalog;
  advancedMode?: boolean;
}

interface RulerSegment {
  band: ScorecardBand;
  start: number;
  end: number;
  colorClass: string;
}

const BAND_FILLS = [
  "fill-emerald-500/35",
  "fill-sky-500/35",
  "fill-indigo-500/35",
  "fill-amber-500/35",
  "fill-violet-500/35",
  "fill-teal-500/35",
];

const fmtNum = (n: number): string =>
  !Number.isFinite(n)
    ? "—"
    : Number.isInteger(n)
      ? String(n)
      : Number(n.toFixed(2)).toString();

function fmtBandRange(band: ScorecardBand): string {
  if (
    band.id === "__default__" &&
    band.min === undefined &&
    band.max === undefined
  ) {
    return "Otherwise";
  }
  if (band.min !== undefined && band.max !== undefined) {
    return band.min === band.max
      ? `= ${fmtNum(band.min)}`
      : `${fmtNum(band.min)} – ${fmtNum(band.max)}`;
  }
  if (band.min !== undefined) return `>= ${fmtNum(band.min)}`;
  if (band.max !== undefined) return `<= ${fmtNum(band.max)}`;
  return "Any";
}

function computeRulerLayout(
  bands: readonly ScorecardBand[],
  minScore: number,
  maxScore: number,
  activeTotalScore?: number,
): { domainMin: number; domainMax: number; segments: RulerSegment[] } {
  const pts: number[] = [minScore, maxScore];
  if (activeTotalScore !== undefined && Number.isFinite(activeTotalScore)) {
    pts.push(activeTotalScore);
  }
  for (const b of bands) {
    if (b.min !== undefined && Number.isFinite(b.min)) pts.push(b.min);
    if (b.max !== undefined && Number.isFinite(b.max)) pts.push(b.max);
  }
  const domainMin = Math.min(...pts);
  const rawMax = Math.max(...pts);
  const domainMax = rawMax <= domainMin ? domainMin + 100 : rawMax;

  const explicit = bands
    .map((band, idx) => ({ band, idx }))
    .filter(({ band }) => band.min !== undefined || band.max !== undefined)
    .sort(
      (a, b) =>
        (a.band.min ?? domainMin) - (b.band.min ?? domainMin) ||
        (a.band.max ?? domainMax) - (b.band.max ?? domainMax),
    );
  const fallbackBands = bands.filter(
    (b) => b.min === undefined && b.max === undefined,
  );

  const segments: RulerSegment[] = explicit.map(({ band, idx }, i) => {
    const start = Math.max(domainMin, band.min ?? domainMin);
    const nextMin = explicit[i + 1]?.band.min;
    const rawEnd =
      band.max === undefined && nextMin !== undefined && nextMin > start
        ? nextMin
        : (band.max ?? domainMax);
    return {
      band,
      start,
      end: Math.min(domainMax, Math.max(start, rawEnd)),
      colorClass: BAND_FILLS[idx % BAND_FILLS.length] ?? "fill-sky-500/35",
    };
  });

  if (fallbackBands.length > 0) {
    const lowestExplicit =
      segments.length > 0
        ? Math.min(...segments.map((s) => s.start))
        : domainMax;
    const gapEnd = lowestExplicit > domainMin ? lowestExplicit : domainMax;
    const step = (gapEnd - domainMin) / fallbackBands.length;
    fallbackBands.forEach((band, i) => {
      segments.unshift({
        band,
        start: domainMin + i * step,
        end: domainMin + (i + 1) * step,
        colorClass: "fill-slate-400/25",
      });
    });
  }

  return { domainMin, domainMax, segments };
}

/** Weighted factor scorecard and pure-SVG threshold band ruler lens. */
export function ScorecardLens({
  doc,
  evalResult,
  snapshot,
  catalog,
  advancedMode = false,
}: ScorecardLensProps): React.JSX.Element {
  const model = React.useMemo(
    () => buildScorecardModel(doc, evalResult, snapshot),
    [doc, evalResult, snapshot],
  );

  if (!model) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-card p-8 text-center text-xs text-muted-foreground">
        <Gauge className="h-5 w-5 opacity-60" />
        <p>
          No weighted scorecard or threshold band structure was detected in this
          document.
        </p>
      </div>
    );
  }

  const totalAbsWeight = model.factors.reduce(
    (sum, f) => sum + Math.abs(f.weight),
    0,
  );
  const hasActiveEval = evalResult !== undefined;
  const activeBand = model.bands.find(
    (b) => b.matched || b.id === model.activeBandId,
  );
  const { domainMin, domainMax, segments } = computeRulerLayout(
    model.bands,
    model.minScore,
    model.maxScore,
    model.activeTotalScore,
  );

  const SVG_W = 640;
  const SVG_H = 104;
  const PAD_X = 28;
  const BAR_Y = 38;
  const BAR_H = 26;
  const TRACK_W = SVG_W - PAD_X * 2;
  const span = Math.max(1e-6, domainMax - domainMin);
  const xFor = (v: number) =>
    PAD_X + Math.max(0, Math.min(1, (v - domainMin) / span)) * TRACK_W;
  const ticks = Array.from(
    new Set([
      domainMin,
      domainMax,
      ...segments.flatMap((s) => [s.start, s.end]),
    ]),
  ).sort((a, b) => a - b);
  const markerX =
    model.activeTotalScore !== undefined
      ? xFor(model.activeTotalScore)
      : undefined;

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Gauge className="h-4 w-4 text-primary" />
              <CardTitle className="text-sm">Threshold Band Ruler</CardTitle>
              <Badge variant="outline" className="font-mono text-[11px]">
                {fmtNum(model.minScore)} – {fmtNum(model.maxScore)}
              </Badge>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {model.activeTotalScore !== undefined && (
                <Badge variant="info" className="tabular-nums">
                  Score: {fmtNum(model.activeTotalScore)}
                </Badge>
              )}
              {activeBand && (
                <Badge variant="success" className="gap-1">
                  <CheckCircle2 className="h-3 w-3" />
                  {activeBand.label} →{" "}
                  {formatStateLabel(activeBand.target, doc)}
                </Badge>
              )}
            </div>
          </div>
          <CardDescription className="text-xs">
            Score metric:{" "}
            <span className="font-medium text-foreground">
              {formatFactLabel(model.scoreKey, catalog)}
            </span>
            {advancedMode && (
              <span className="ml-1.5 font-mono text-[11px] text-muted-foreground">
                ({model.scoreKey} · {model.computeStateId} →{" "}
                {model.branchStateId})
              </span>
            )}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          <div className="w-full overflow-x-auto">
            <svg
              viewBox={`0 0 ${SVG_W} ${SVG_H}`}
              className="h-auto w-full min-w-[420px]"
              role="img"
              aria-label={`Threshold band ruler from ${fmtNum(domainMin)} to ${fmtNum(domainMax)}`}
            >
              <rect
                x={PAD_X}
                y={BAR_Y}
                width={TRACK_W}
                height={BAR_H}
                rx={6}
                className="fill-muted/40 stroke-border"
                strokeWidth={1}
              />
              {segments.map((seg) => {
                const x1 = xFor(seg.start);
                const w = Math.max(2, xFor(seg.end) - x1);
                const isWinner =
                  seg.band.matched || seg.band.id === model.activeBandId;
                return (
                  <g key={`${seg.band.id}-${seg.start}`}>
                    <rect
                      x={x1}
                      y={BAR_Y}
                      width={w}
                      height={BAR_H}
                      rx={3}
                      className={cn(
                        seg.colorClass,
                        isWinner
                          ? "stroke-primary stroke-2"
                          : "stroke-background/80 stroke-1",
                      )}
                    >
                      <title>{`${seg.band.label} (${fmtBandRange(seg.band)}) → ${formatStateLabel(seg.band.target, doc)}`}</title>
                    </rect>
                    {w >= 54 && (
                      <text
                        x={x1 + w / 2}
                        y={BAR_Y + BAR_H / 2 + 4}
                        textAnchor="middle"
                        className="pointer-events-none fill-foreground text-[10px] font-medium"
                      >
                        {seg.band.label.length > 14
                          ? `${seg.band.label.slice(0, 12)}…`
                          : seg.band.label}
                      </text>
                    )}
                  </g>
                );
              })}
              {ticks.map((tv) => {
                const tx = xFor(tv);
                return (
                  <g key={`tick-${tv}`}>
                    <line
                      x1={tx}
                      y1={BAR_Y + BAR_H}
                      x2={tx}
                      y2={BAR_Y + BAR_H + 5}
                      className="stroke-muted-foreground/60"
                      strokeWidth={1}
                    />
                    <text
                      x={tx}
                      y={BAR_Y + BAR_H + 17}
                      textAnchor="middle"
                      className="fill-muted-foreground text-[10px] tabular-nums"
                    >
                      {fmtNum(tv)}
                    </text>
                  </g>
                );
              })}
              {markerX !== undefined &&
                model.activeTotalScore !== undefined && (
                  <g>
                    <line
                      x1={markerX}
                      y1={BAR_Y - 12}
                      x2={markerX}
                      y2={BAR_Y + BAR_H + 4}
                      className="stroke-primary"
                      strokeWidth={2}
                    />
                    <polygon
                      points={`${markerX},${BAR_Y - 3} ${markerX - 5},${BAR_Y - 11} ${markerX + 5},${BAR_Y - 11}`}
                      className="fill-primary"
                    />
                    <rect
                      x={Math.max(4, Math.min(SVG_W - 60, markerX - 28))}
                      y={6}
                      width={56}
                      height={18}
                      rx={4}
                      className="fill-primary"
                    />
                    <text
                      x={Math.max(32, Math.min(SVG_W - 32, markerX))}
                      y={18}
                      textAnchor="middle"
                      className="fill-primary-foreground text-[10px] font-semibold tabular-nums"
                    >
                      {fmtNum(model.activeTotalScore)}
                    </text>
                  </g>
                )}
            </svg>
          </div>

          <div className="flex flex-wrap gap-2">
            {model.bands.map((band) => {
              const isWinner = band.matched || band.id === model.activeBandId;
              return (
                <div
                  key={band.id}
                  className={cn(
                    "flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs",
                    isWinner
                      ? "border-primary bg-primary/10 font-medium text-foreground"
                      : "border-border bg-muted/30 text-muted-foreground",
                  )}
                >
                  <span>{band.label}</span>
                  <span className="font-mono text-[11px] opacity-80">
                    ({fmtBandRange(band)})
                  </span>
                  <span className="opacity-60">→</span>
                  <span className="text-foreground">
                    {formatStateLabel(band.target, doc)}
                  </span>
                  {advancedMode && (
                    <span className="font-mono text-[10px] opacity-70">
                      [{band.target}]
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <BarChart3 className="h-4 w-4 text-primary" />
              <CardTitle className="text-sm">Factor Weights</CardTitle>
            </div>
            <Badge variant="secondary" className="text-[11px]">
              {model.factors.length} factor
              {model.factors.length === 1 ? "" : "s"}
            </Badge>
          </div>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Factor</TableHead>
                <TableHead className="text-right">Weight</TableHead>
                <TableHead className="text-right">Share</TableHead>
                <TableHead className="text-right">Min – Max</TableHead>
                {hasActiveEval && (
                  <TableHead className="w-[180px]">Active Points</TableHead>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {model.factors.map((f) => {
                const sharePct =
                  totalAbsWeight > 0
                    ? (Math.abs(f.weight) / totalAbsWeight) * 100
                    : 0;
                const range = f.maxPoints - f.minPoints;
                const barPct =
                  f.activePoints === undefined
                    ? 0
                    : range > 0
                      ? Math.max(
                          0,
                          Math.min(
                            100,
                            ((f.activePoints - f.minPoints) / range) * 100,
                          ),
                        )
                      : f.activePoints > 0
                        ? 100
                        : 0;
                return (
                  <TableRow key={f.key}>
                    <TableCell>
                      <div className="font-medium text-foreground">
                        {catalog ? formatFactLabel(f.key, catalog) : f.label}
                      </div>
                      {advancedMode && (
                        <div className="font-mono text-[11px] text-muted-foreground">
                          {f.key}
                        </div>
                      )}
                    </TableCell>
                    <TableCell className="text-right font-mono tabular-nums">
                      {fmtNum(f.weight)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-muted-foreground">
                      {sharePct.toFixed(1)}%
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
                      {fmtNum(f.minPoints)} – {fmtNum(f.maxPoints)}
                    </TableCell>
                    {hasActiveEval && (
                      <TableCell>
                        {f.activePoints !== undefined ? (
                          <div className="flex items-center gap-2">
                            <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted">
                              <div
                                className={cn(
                                  "h-full rounded-full transition-all",
                                  f.activePoints < 0
                                    ? "bg-amber-500"
                                    : "bg-primary",
                                )}
                                style={{ width: `${barPct}%` }}
                              />
                            </div>
                            <span className="w-12 text-right font-mono text-xs font-medium tabular-nums">
                              {fmtNum(f.activePoints)}
                            </span>
                          </div>
                        ) : (
                          <span className="text-xs text-muted-foreground">
                            —
                          </span>
                        )}
                      </TableCell>
                    )}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
