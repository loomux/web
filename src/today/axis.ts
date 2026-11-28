// How many hours between labels on the weave's time axis. Labels like
// "12:00 AM" are about 60px wide; leave room for an edge label, which
// grows inward from the axis boundary, so a step needs this much axis
// per label. A narrow pane takes bigger steps rather than drawing labels
// on top of each other.
const HOUR_MS = 3_600_000;
const MIN_TICK_GAP = 100;
const TICK_STEPS = [1, 2, 3, 4, 6, 12, 24];

// tickStepHours picks the smallest whole-hour step whose labels fit the
// axis: every hour on a wide pane, then every 2, 3, 4, 6, 12 or 24 as it
// shrinks.
export function tickStepHours(axisPx: number, spanMs: number): number {
  const pixelsPerHour = axisPx / Math.max(1, spanMs / HOUR_MS);
  return TICK_STEPS.find((h) => h * pixelsPerHour >= MIN_TICK_GAP) ?? TICK_STEPS[TICK_STEPS.length - 1];
}
