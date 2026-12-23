import type { Wait } from "./api";
import type { Decision, DecisionKind } from "./needsYou";

// Which waits on the user a day shows (LOOM-322, docs/design/
// today-historical-waits.md): the ended ones from the server's record, and
// the open ones from the current decisions. The two are never matched up,
// so no span takes one's start and the other's end.

export type WaitReason = "answered" | "expired" | "ended";

export interface DayWait {
  // The wait's id when it has ended, the decision's key while it's open.
  ref: string;
  conversationId: string;
  kind: DecisionKind;
  workspaceId?: string;
  // When it began, or the day's start if that is later: then
  // continuedFrom is when it really began.
  since: number;
  continuedFrom?: number;
  // Only on one that has ended: when, or the day's end if that is
  // earlier: then continuedUntil is when it really ended.
  until?: number;
  continuedUntil?: number;
  reason?: WaitReason;
}

export type OpenWait = Pick<Decision, "key" | "kind" | "conversationId" | "since" | "waitingSince" | "workspaceId">;

const REASONS: readonly string[] = ["answered", "expired", "ended"];

function from(start: number, day: { start: number }): Pick<DayWait, "since" | "continuedFrom"> {
  return start < day.start ? { since: day.start, continuedFrom: start } : { since: start };
}

export function waitsOfDay(day: { start: number; end: number }, open: OpenWait[], ended: Wait[]): DayWait[] {
  const out: DayWait[] = [];
  for (const w of ended) {
    const opened = Date.parse(w.opened_at);
    const closed = Date.parse(w.closed_at);
    if (!(opened < day.end && closed > day.start)) continue;
    const wait: DayWait = {
      ref: w.id,
      conversationId: w.conversation_id,
      kind: w.kind,
      ...from(opened, day),
      until: Math.min(closed, day.end),
      // A reason from a newer server says no more than that it ended.
      reason: REASONS.includes(w.close_reason) ? (w.close_reason as WaitReason) : "ended",
    };
    if (closed > day.end) wait.continuedUntil = closed;
    if (w.workspace_id) wait.workspaceId = w.workspace_id;
    out.push(wait);
  }
  for (const d of open) {
    if (d.kind === "takeover") continue;
    // The server's start is earlier when one prompt replaced another; for a
    // wait from before it kept a record, `since` can be the earlier one.
    const start = Math.min(Date.parse(d.since), d.waitingSince ? Date.parse(d.waitingSince) : Infinity);
    if (start >= day.end) continue;
    const wait: DayWait = { ref: d.key, conversationId: d.conversationId, kind: d.kind, ...from(start, day) };
    if (d.workspaceId) wait.workspaceId = d.workspaceId;
    out.push(wait);
  }
  return out.sort((a, b) => a.since - b.since);
}
