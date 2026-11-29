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

// widestLabelPx is the rendered width of the widest of labels in the
// axis font, or an estimate where text can't be measured.
export function widestLabelPx(labels: string[], fontPx: number, fontFamily = "sans-serif"): number {
  const ctx = measureContext();
  if (ctx) ctx.font = `${fontPx}px ${fontFamily || "sans-serif"}`;
  let widest = 0;
  for (const label of labels) {
    const measured = ctx ? ctx.measureText(label).width : 0;
    widest = Math.max(widest, measured > 0 ? measured : estimateLabelPx(label, fontPx));
  }
  return widest;
}
