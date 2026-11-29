// How many hours between labels on the weave's time axis. A step needs
// enough axis per label that no two labels touch: an edge label is
// anchored at its tick and grows inward (start/end), while its neighbour
// is centred on its own tick, so two ticks need one and a half label
// widths plus a gap between them. Label widths come from the labels
// actually drawn (they depend on the locale: "12:00 AM", "00:00",
// "12:00 a. m."), measured where the browser can, estimated otherwise.
// A narrow pane takes bigger steps rather than drawing labels on top of
// each other.
const HOUR_MS = 3_600_000;
// The floor keeps the spacing of the short labels the axis was tuned for.
const MIN_TICK_GAP = 100;
const LABEL_GAP = 10;
const TICK_STEPS = [1, 2, 3, 4, 6, 12, 24];
// A conservative average glyph width, in ems, for the axis' figures and
// letters when the browser can't measure text (jsdom in tests).
const EM_PER_CHAR = 0.62;

// minTickGap is the axis distance two neighbouring ticks need so that
// labels up to labelPx wide never overlap.
export function minTickGap(labelPx: number): number {
  return Math.max(MIN_TICK_GAP, Math.ceil(1.5 * labelPx + LABEL_GAP));
}

// tickStepHours picks the smallest whole-hour step whose labels fit the
// axis: every hour on a wide pane, then every 2, 3, 4, 6, 12 or 24 as it
// shrinks. labelPx is the widest label's width (default: "12:00 AM" at
// 12px).
export function tickStepHours(axisPx: number, spanMs: number, labelPx = 60): number {
  const pixelsPerHour = axisPx / Math.max(1, spanMs / HOUR_MS);
  const gap = minTickGap(labelPx);
  return TICK_STEPS.find((h) => h * pixelsPerHour >= gap) ?? TICK_STEPS[TICK_STEPS.length - 1];
}

export function estimateLabelPx(text: string, fontPx: number): number {
  return text.length * fontPx * EM_PER_CHAR;
}

let canvas: HTMLCanvasElement | null | undefined;
function measureContext(): CanvasRenderingContext2D | null {
  if (canvas === undefined) {
    // jsdom has no canvas (and logs when asked for one): estimate there.
    const jsdom = typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent);
    canvas = !jsdom && typeof document !== "undefined" ? document.createElement("canvas") : null;
  }
  try {
    return canvas?.getContext("2d") ?? null;
  } catch {
    return null;
  }
}

// The parts of a 2D context widestLabelPx needs (a test can pass its own).
export interface TextMeasurer {
  font: string;
  measureText(text: string): { width: number };
}

// widestLabelPx is the rendered width of the widest of labels in the
// axis font, or an estimate where text can't be measured. The axis draws
// tabular figures, which all take one digit's advance; canvas can't set
// font-variant-numeric, so digits are measured as "0" (the usual tabular
// width) rather than as their narrower proportional shapes.
export function widestLabelPx(
  labels: string[],
  fontPx: number,
  fontFamily = "sans-serif",
  fontWeight = "normal",
  ctx: TextMeasurer | null = measureContext(),
): number {
  if (ctx) ctx.font = `${fontWeight} ${fontPx}px ${fontFamily || "sans-serif"}`;
  let widest = 0;
  for (const label of labels) {
    const measured = ctx ? ctx.measureText(label.replace(/\d/g, "0")).width : 0;
    widest = Math.max(widest, measured > 0 ? measured : estimateLabelPx(label, fontPx));
  }
  return widest;
}

export type Anchor = "start" | "middle" | "end";

// tickAnchor is how a tick label sits on its tick: near either edge of the
// axis it grows inward so it isn't cut off, elsewhere it's centred.
export function tickAnchor(x: number, left: number, right: number): Anchor {
  if (x > right - 30) return "end";
  if (x < left + 30) return "start";
  return "middle";
}

function labelBox(x: number, anchor: Anchor, w: number): [number, number] {
  return anchor === "start" ? [x, x + w] : anchor === "end" ? [x - w, x] : [x - w / 2, x + w / 2];
}

// fitTickLabels keeps, left to right, each tick whose label box clears the
// last kept one by LABEL_GAP, and returns the kept indices. The step
// already spaces ticks, but not every case: a DST fall-back day repeats
// an hour (two "02:00" ticks an elapsed hour apart), and when even a
// 24-hour step is too tight both midnights would be drawn. Checking the
// actual boxes covers those, so labels never overlap.
export function fitTickLabels(xs: number[], labelPx: number, left: number, right: number): number[] {
  const kept: number[] = [];
  let lastEnd = -Infinity;
  xs.forEach((x, i) => {
    const [a, b] = labelBox(x, tickAnchor(x, left, right), labelPx);
    if (kept.length === 0 || a >= lastEnd + LABEL_GAP) {
      kept.push(i);
      lastEnd = b;
    }
  });
  return kept;
}
