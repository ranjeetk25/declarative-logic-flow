export class Redacted<T> {
  readonly #value: T;

  private constructor(value: T) {
    this.#value = value;
  }

  static make<T>(value: T): Redacted<T> {
    return new Redacted(value);
  }

  static value<T>(redacted: Redacted<T>): T {
    return redacted.#value;
  }

  toString(): string {
    return "<redacted>";
  }

  toJSON(): string {
    return this.toString();
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.toString();
  }
}

export type LogicPhase = "loadFacts" | "evaluate" | "executeEffects";
export type LogicCause =
  | {
      kind: "Fail";
      code: string;
      phase: LogicPhase;
      stateId?: string;
      retryable: boolean;
    }
  | { kind: "Defect"; phase: LogicPhase; message: string }
  | {
      kind: "Timeout";
      phase: "loadFacts" | "executeEffects";
      timeoutMs: number;
    }
  | { kind: "Sequential" | "Parallel"; causes: readonly LogicCause[] };

export class LogicCauseError extends Error {
  override name = "LogicCauseError";

  constructor(readonly logicCause: LogicCause) {
    super("Logic operation failed");
  }
}

export type LogicSpanStatus = "ok" | "error" | "timeout";
type Attribute = string | number | boolean | null | Redacted<unknown>;
export type SpanAttributes = Readonly<Record<string, Attribute>>;

export interface LogicSpanEvent {
  name: string;
  timestampMs: number;
  attributes?: SpanAttributes;
}

export interface LogicSpan {
  name: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startTimeMs: number;
  durationMs: number;
  status: LogicSpanStatus;
  attributes: SpanAttributes;
  events: readonly LogicSpanEvent[];
}

export interface SpanExporter {
  export(spans: readonly LogicSpan[]): void | Promise<void>;
}

export interface LogicRunMetadata {
  traceId: string;
  spans: readonly LogicSpan[];
}

export interface TraceParent {
  traceId: string;
  parentSpanId: string;
  traceFlags: string;
}

export function parseTraceparent(value?: string): TraceParent | undefined {
  if (!value) return undefined;
  const match =
    /^([a-f0-9]{2})-([a-f0-9]{32})-([a-f0-9]{16})-([a-f0-9]{2})(-.+)?$/.exec(
      value,
    );
  if (!match || match[1] === "ff" || (match[1] === "00" && match[5]))
    return undefined;
  const [, , traceId, parentSpanId, traceFlags] = match;
  if (
    !traceId ||
    !parentSpanId ||
    !traceFlags ||
    /^0+$/.test(traceId) ||
    /^0+$/.test(parentSpanId)
  )
    return undefined;
  return { traceId, parentSpanId, traceFlags };
}

function randomHex(bytes: number): string {
  const { crypto } = globalThis as typeof globalThis & {
    crypto: { getRandomValues(array: Uint8Array): Uint8Array };
  };
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export interface SpanContext {
  readonly traceId: string;
  readonly spanId: string;
  start(name: string, attributes?: SpanAttributes): SpanContext;
  event(name: string, attributes?: SpanAttributes): void;
  end(status?: LogicSpanStatus, attributes?: SpanAttributes): void;
}

export interface LogicTrace extends LogicRunMetadata {
  root: SpanContext;
}

export function createLogicTrace(
  options: {
    traceparent?: string;
    traceId?: string;
    attributes?: SpanAttributes;
    now?: () => number;
  } = {},
): LogicTrace {
  const parent = parseTraceparent(options.traceparent);
  const suppliedId = options.traceId;
  const traceId =
    parent?.traceId ??
    (suppliedId && /^(?!0{32}$)[a-f0-9]{32}$/.test(suppliedId)
      ? suppliedId
      : randomHex(16));
  const now = options.now ?? Date.now;
  const completed: Array<{ order: number; span: LogicSpan }> = [];
  let nextOrder = 0;
  function start(
    name: string,
    parentSpanId: string | undefined,
    attributes: SpanAttributes = {},
  ): SpanContext {
    const spanId = randomHex(8);
    const order = nextOrder++;
    const startTimeMs = now();
    const events: LogicSpanEvent[] = [];
    const children = new Set<SpanContext>();
    let ended = false;
    return {
      traceId,
      spanId,
      start(childName, childAttributes) {
        const child = start(childName, spanId, childAttributes);
        if (ended) child.end("error");
        else children.add(child);
        return child;
      },
      event(name, attributes) {
        if (!ended) events.push({ name, attributes, timestampMs: now() });
      },
      end(status, extraAttributes) {
        if (ended) return;
        ended = true;
        for (const child of children) child.end(status);
        completed.push({
          order,
          span: {
            name,
            traceId,
            spanId,
            parentSpanId,
            startTimeMs,
            durationMs: Math.max(0, now() - startTimeMs),
            status: status ?? "ok",
            attributes: { ...attributes, ...extraAttributes },
            events: [...events],
          },
        });
      },
    };
  }
  return {
    traceId,
    root: start("logic.run", parent?.parentSpanId, options.attributes),
    get spans() {
      return [...completed]
        .sort((a, b) => a.order - b.order)
        .map(({ span }) => span);
    },
  };
}

const logLevels = ["debug", "info", "warn", "error"] as const;
export type LogicLogLevel = (typeof logLevels)[number];
export interface LogicLogEntry {
  level: LogicLogLevel;
  message: string;
  timestampMs: number;
  annotations: SpanAttributes;
  span?: SpanContext;
}
export type LogicLogSink = (entry: LogicLogEntry) => void;
export interface LogicLogger {
  log(
    level: LogicLogLevel,
    message: string,
    annotations?: SpanAttributes,
    span?: SpanContext,
  ): void;
}

export function createLogicLogger(
  sink: LogicLogSink,
  minimumLogLevel: LogicLogLevel = "info",
): LogicLogger {
  return {
    log(level, message, annotations, span) {
      if (logLevels.indexOf(level) < logLevels.indexOf(minimumLogLevel)) return;
      try {
        sink({
          level,
          message,
          annotations: annotations ?? {},
          span,
          timestampMs: Date.now(),
        });
      } catch {
        // Observability sinks must not change execution decisions.
      }
    },
  };
}

export function annotateLogs(
  logger: LogicLogger,
  annotations: SpanAttributes,
): LogicLogger {
  return {
    log(level, message, extra, span) {
      try {
        logger.log(level, message, { ...annotations, ...extra }, span);
      } catch {
        // Host logger failures must not change execution decisions.
      }
    },
  };
}

export async function withLogSpan<T>(
  logger: LogicLogger,
  span: SpanContext,
  label: string,
  run: (scoped: LogicLogger) => Promise<T>,
): Promise<T> {
  const start = Date.now();
  const { traceId, spanId } = span;
  const scoped: LogicLogger = {
    log: (level, message, annotations) =>
      logger.log(level, message, { ...annotations, traceId, spanId }, span),
  };
  try {
    return await run(scoped);
  } finally {
    scoped.log("debug", label, { durationMs: Date.now() - start });
  }
}

export function jsonLogger(write: (line: string) => void): LogicLogSink {
  return ({ span: _span, ...entry }) => write(JSON.stringify(entry));
}

export function prettyLogger(write: (line: string) => void): LogicLogSink {
  return ({ level, message, timestampMs, annotations }) => {
    write(
      `${new Date(timestampMs).toISOString()} ${level.toUpperCase()} ${message} ${JSON.stringify(annotations)}`,
    );
  };
}

export const spanEventLogger: LogicLogSink = ({
  span,
  message,
  level,
  annotations,
}) => {
  span?.event(message, { ...annotations, level });
};

export type MetricLabels = Readonly<Record<string, string>>;
export interface Counter {
  increment(labels: MetricLabels, amount?: number): void;
}
export interface Histogram {
  observe(labels: MetricLabels, value: number): void;
}

export interface MetricSample {
  name: string;
  labels: MetricLabels;
  kind: "counter" | "histogram";
  value: number;
  count?: number;
  buckets?: Readonly<Record<string, number>>;
}

export class LogicMetrics {
  readonly #samples = new Map<string, MetricSample>();
  readonly #buckets = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 5000];

  private sample(
    name: string,
    labels: MetricLabels,
    kind: MetricSample["kind"],
  ): MetricSample {
    const ordered = Object.fromEntries(
      Object.entries(labels).sort(([a], [b]) => a.localeCompare(b)),
    );
    const key = JSON.stringify([kind, name, ordered]);
    let sample = this.#samples.get(key);
    if (!sample) {
      sample = { name, kind, labels: ordered, value: 0 };
      this.#samples.set(key, sample);
    }
    return sample;
  }

  counter(name: string): Counter {
    return {
      increment: (labels, amount = 1) => {
        if (Number.isFinite(amount) && amount >= 0)
          this.sample(name, labels, "counter").value += amount;
      },
    };
  }

  histogram(name: string): Histogram {
    return {
      observe: (labels, value) => {
        if (!Number.isFinite(value) || value < 0) return;
        const sample = this.sample(name, labels, "histogram");
        sample.value += value;
        sample.count = (sample.count ?? 0) + 1;
        const buckets = { ...sample.buckets };
        for (const bound of this.#buckets) {
          buckets[bound] = (buckets[bound] ?? 0) + Number(value <= bound);
        }
        sample.buckets = buckets;
      },
    };
  }

  snapshot(): MetricSample[] {
    return [...this.#samples.values()].map((sample) => ({
      ...sample,
      labels: { ...sample.labels },
      ...(sample.buckets && { buckets: { ...sample.buckets } }),
    }));
  }

  toPrometheus(): string {
    const lines: string[] = [];
    const seen = new Set<string>();
    const formatLabels = (labels: MetricLabels) => {
      const encoded = Object.entries(labels).map(([key, value]) => {
        const escaped = value
          .replace(/\\/g, "\\\\")
          .replace(/\n/g, "\\n")
          .replace(/"/g, '\\"');
        return `${key}="${escaped}"`;
      });
      return encoded.length ? `{${encoded.join(",")}}` : "";
    };
    for (const {
      name,
      labels,
      kind,
      value,
      count,
      buckets,
    } of this.snapshot()) {
      if (!seen.has(name)) lines.push(`# TYPE ${name} ${kind}`);
      seen.add(name);
      if (kind === "counter") {
        lines.push(`${name}${formatLabels(labels)} ${value}`);
      } else {
        for (const bound of this.#buckets) {
          lines.push(
            `${name}_bucket${formatLabels({ ...labels, le: String(bound) })} ${buckets?.[bound] ?? 0}`,
          );
        }
        lines.push(
          `${name}_bucket${formatLabels({ ...labels, le: "+Inf" })} ${count}`,
        );
        lines.push(
          `${name}_sum${formatLabels(labels)} ${value}`,
          `${name}_count${formatLabels(labels)} ${count}`,
        );
      }
    }
    return lines.length ? `${lines.join("\n")}\n` : "";
  }
}
