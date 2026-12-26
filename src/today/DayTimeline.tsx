import { Link } from "react-router-dom";
import type { GlyphKind } from "./StitchGlyph";
import type { Lane, Stitch, Weave } from "../lib/weave";
import { clock, endedSpan, hasEnded, waitedFor, when } from "./clock";
import { StitchGlyph } from "./StitchGlyph";

// The weave on a phone (principles.md "Decision"): the same day as a
// vertical, newest-first timeline. What's waiting on you comes first;
// then each turn as one row, its most telling step as the summary and its
// workspace as a chip, among them the waits that ended (LOOM-322). The full weave is never scrolled sideways here.

// The step that says most about a turn.
const WEIGHT: Record<Stitch["kind"], number> = {
  failed: 7,
  working: 6,
  offer: 5,
  answered: 4,
  agent: 3,
  command: 3,
  provision: 2,
  machine: 2,
  relay: 2,
  routed: 1,
};

interface Row {
  key: string;
  at: number;
  kind: GlyphKind;
  title: string;
  summary: string;
  // When an ended wait really began and ended.
  span?: string;
  lane?: Lane;
  href: string;
  knot?: boolean;
}

export function DayTimeline({ weave }: { weave: Weave }) {
  const laneById = new Map(weave.lanes.map((l) => [l.id, l] as const));

  const turns: Row[] = weave.threads.flatMap((t) => {
    const groups = new Map<string, Stitch[]>();
    for (const s of t.stitches) {
      const g = s.dispatchId ?? s.id;
      groups.set(g, [...(groups.get(g) ?? []), s]);
    }
    return [...groups.entries()].map(([g, stitches]) => {
      const lead = stitches.reduce((a, b) => (WEIGHT[b.kind] >= WEIGHT[a.kind] ? b : a));
      const continuing = stitches.find((s) => s.continuedFrom !== undefined);
      // The date belongs to the step that continues from before the day:
      // on the lead it reads "Since …"; on another step (an agent step that
      // ran overnight, then a failure today) it dates that earlier work, not
      // the failure and not the turn's own start, which may be earlier.
      const summary =
        continuing?.continuedFrom === undefined
          ? lead.label
          : continuing === lead
            ? `Since ${when(continuing.continuedFrom)} · ${lead.label}`
            : `${lead.label} · earlier work since ${when(continuing.continuedFrom)}`;
      return {
        key: `${t.conversationId}:${g}`,
        at: Math.max(...stitches.map((s) => s.end)),
        kind: lead.kind,
        title: t.title,
        summary,
        lane: laneById.get(lead.laneId),
        href: `/conversations/${t.conversationId}${lead.dispatchId ? `?turn=${lead.dispatchId}` : ""}`,
      };
    });
  });
  const open: Row[] = weave.knots
    .filter((k) => !hasEnded(k))
    .map((k) => ({
      key: `knot:${k.key}`,
      at: k.continuedFrom ?? k.since,
      kind: "knot",
      title: k.title,
      summary: k.continuedFrom !== undefined ? `Since ${when(k.continuedFrom)} · ${k.label}` : k.label,
      lane: laneById.get(k.laneId),
      href: `/conversations/${k.conversationId}`,
      knot: true,
    }));
  const ended: Row[] = weave.knots.filter(hasEnded).map((k) => ({
    key: `knot:${k.key}`,
    at: k.until,
    kind: "waited",
    title: k.title,
    summary: `Waited ${waitedFor(k)} · ${k.label} · ${k.reason}`,
    span: endedSpan(k),
    lane: laneById.get(k.laneId),
    href: `/conversations/${k.conversationId}`,
  }));
  const newestFirst = (a: Row, b: Row) => b.at - a.at;
  const rows = [...open.sort(newestFirst), ...[...turns, ...ended].sort(newestFirst)];

  if (rows.length === 0) return <p className="py-4 text-ink-2">Nothing ran on this day.</p>;
  return (
    // The time stands beside its card, or above it where the text is so large
    // that the card would be a few letters wide.
    <div className="@container">
      <ol className="relative flex flex-col gap-3 before:absolute before:top-2 before:bottom-2 before:left-[0.6rem] before:w-px before:bg-line @[14rem]:before:left-[4.85rem]">
        {rows.map((r) => (
          <li key={r.key} className="relative grid grid-cols-[1.25rem_minmax(0,1fr)] items-start gap-x-2 @[14rem]:grid-cols-[4rem_1.25rem_minmax(0,1fr)]">
            <span className="col-start-2 row-start-1 pt-3 pb-1 text-xs whitespace-nowrap text-ink-3 tabular-nums @[14rem]:col-start-1 @[14rem]:pb-0 @[14rem]:text-right">{clock(r.at)}</span>
            <span className="z-10 col-start-1 row-start-1 mt-3.5 grid @[14rem]:col-start-2 place-items-center rounded-full bg-ground py-0.5">
              <StitchGlyph kind={r.kind} />
            </span>
            <Link
              to={r.href}
              className={`col-start-2 flex min-w-0 flex-col gap-1 rounded-card @[14rem]:col-start-3 @[14rem]:row-start-1 border px-3.5 py-2.5 ${
                r.knot ? "border-mari bg-mari-soft" : "border-line bg-surface hover:bg-surface-2"
              }`}
            >
              <span className="font-bold text-ink">{r.title}</span>
              <span className={`text-sm ${r.knot ? "font-bold text-mari-ink" : "text-ink-2"}`}>{r.summary}</span>
              {r.span && <span className="text-xs text-ink-3 tabular-nums">{r.span}</span>}
              {r.lane && r.lane.machine && (
                <span className="text-xs text-ink-3">
                  {r.lane.label} on {r.lane.machine}
                </span>
              )}
            </Link>
          </li>
        ))}
      </ol>
    </div>
  );
}
