import type { Knot } from "../lib/weave";

// The times and spans the weave and the phone timeline both say.

export function clock(t: number) {
  return new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

// The longer form for a time outside the day shown: which day it was, not
// just an hour that looks like this day's.
export function when(t: number) {
  return new Date(t).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

// An ended wait: a knot with an `until`.
export type EndedKnot = Knot & { until: number };

export function hasEnded(k: Knot): k is EndedKnot {
  return k.until !== undefined;
}

// endedSpan is an ended wait's real start and end, "06:40 PM to 09:05 AM",
// with the date on an end that isn't in the day.
export function endedSpan(k: EndedKnot): string {
  const start = k.continuedFrom !== undefined ? when(k.continuedFrom) : clock(k.since);
  // One that ended right at midnight ended on the next day.
  const inDay = new Date(k.until).toDateString() === new Date(k.since).toDateString();
  const end = inDay ? clock(k.until) : when(k.continuedUntil ?? k.until);
  return `${start} to ${end}`;
}

// waitedFor is how long an ended wait really lasted: "14 h 25 m".
export function waitedFor(k: EndedKnot): string {
  const ms = (k.continuedUntil ?? k.until) - (k.continuedFrom ?? k.since);
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return `${minutes} m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ${minutes % 60} m`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}
