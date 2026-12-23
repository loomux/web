import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { useNavigate } from "react-router-dom";
import { scaleTime } from "d3-scale";
import { timeHour } from "d3-time";
import type { Lane, Stitch, Weave as WeaveModel } from "../lib/weave";
import { clock, endedSpan, hasEnded, when } from "./clock";
import { fitTickLabels, tickAnchor, tickStepHours, widestLabelPx } from "./axis";
import { useFontsVersion } from "./useFontsVersion";
import { LEGEND } from "./legend";
import { StitchGlyph, StitchMark } from "./StitchGlyph";

// The day as a weave (desktop): a lane per workspace under its machine,
// on a real time axis; a thread per conversation crossing the lanes it
// moved through; a stitch per step and a marigold knot per thing waiting
// on you, with a dashed tail for how long. A wait that has ended keeps its
// place as an hourglass, its neutral tail closed by a bar (LOOM-322). Every stitch and knot is a
// link to that point in its conversation: hover or focus says what it
// was, Enter opens it, Left and Right move along the lane, Up and Down
// to the next lane. The weave is one tab stop, not one per stitch.

const LABEL_W = 196;
// Two label rows: tick labels on the axis, "now" above them, so the now
// label never sits on top of an hour label.
const AXIS_H = 40;
const LANE_H = 38;
const PAD_R = 18;
const TICK_FONT_PX = 12;
const NOW_FONT_PX = 11;

interface Item {
  key: string;
  laneId: string;
  x: number;
  x2: number;
  y: number;
  href: string;
  label: string;
  stitch?: Stitch;
  knot?: "knot" | "waited";
  // Set when it began before the axis: the mark starts at the edge and
  // the label says since when.
  continuedFrom?: number;
}

export function Weave({ weave, isToday, now }: { weave: WeaveModel; isToday: boolean; now: number }) {
  const navigate = useNavigate();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(960);
  const [tip, setTip] = useState<{ x: number; y: number; text: string } | null>(null);
  const itemRefs = useRef(new Map<string, SVGGElement>());
  const [active, setActive] = useState<string | null>(null);
  // The axis labels' font, read from the page so measured widths match.
  const [fontFamily, setFontFamily] = useState("");

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    setFontFamily(getComputedStyle(el).fontFamily);
    const measure = () => setWidth(Math.max(560, el.clientWidth));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const x = useMemo(() => scaleTime().domain([weave.start, weave.end]).range([LABEL_W, width - PAD_R]), [weave.start, weave.end, width]);
  const laneIndex = useMemo(() => new Map(weave.lanes.map((l, i) => [l.id, i] as const)), [weave.lanes]);
  const laneY = (id: string) => AXIS_H + (laneIndex.get(id) ?? 0) * LANE_H + LANE_H / 2;
  const laneName = (id: string) => weave.lanes.find((l) => l.id === id);
  const height = AXIS_H + weave.lanes.length * LANE_H + 6;

  // The step comes from the widest label the axis could draw (every
  // whole hour in view, in this locale and the axis font), so a longer
  // locale label takes a bigger step instead of overlapping.
  // Measured again once web fonts load: a fallback font can be narrower.
  const fontsVersion = useFontsVersion();
  const labelPx = useMemo(() => {
    const labels = timeHour.range(new Date(weave.start), new Date(weave.end + 1)).map((t) => clock(t.getTime()));
    return widestLabelPx(labels.length ? labels : [clock(weave.start)], TICK_FONT_PX, fontFamily);
    // fontsVersion: remeasure in the loaded font.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [weave.start, weave.end, fontFamily, fontsVersion]);
  const hours = tickStepHours(width - LABEL_W - PAD_R, weave.end - weave.start, labelPx);
  // The step spaces ticks by elapsed hours; the drawn boxes decide which
  // labels fit (a repeated DST hour, or a span too tight for any step).
  const axisLeft = LABEL_W;
  const axisRight = width - PAD_R;
  // A big step on a partial day can miss every hour in view (a 24-hour
  // step only offers midnight): then the first whole hour in view is the
  // one label, so the axis is never left without a time.
  const stepped = x.ticks(timeHour.every(hours)!);
  const firstHour = timeHour.ceil(new Date(weave.start));
  const candidates = stepped.length > 0 || firstHour.getTime() > weave.end ? stepped : [firstHour];
  const ticks = fitTickLabels(
    candidates.map((t) => x(t)),
    labelPx,
    axisLeft,
    axisRight,
  ).map((i) => candidates[i]);
  // The now label is end-anchored on the now line; shifted right just
  // enough that a long one never runs past the left edge.
  const nowX = x(Math.min(now, weave.end));
  const nowLabel = `now ${clock(now)}`;
  const nowPx = useMemo(
    () => widestLabelPx([nowLabel], NOW_FONT_PX, fontFamily, "800"),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [nowLabel, fontFamily, fontsVersion],
  );
  const nowShift = Math.max(0, nowPx + 2 - nowX);
  const clampTime = (t: number) => Math.max(weave.start, Math.min(weave.end, t));

  const where = (lane?: Lane) => (lane ? (lane.machine ? `${lane.label} on ${lane.machine}` : lane.label) : "");

  const items: Item[] = [
    ...weave.threads.flatMap((t) =>
      t.stitches.map((s) => ({
        key: s.id,
        laneId: s.laneId,
        x: x(clampTime(s.start)),
        x2: x(clampTime(s.end)),
        y: laneY(s.laneId),
        href: `/conversations/${s.conversationId}${s.dispatchId ? `?turn=${s.dispatchId}` : ""}`,
        label:
          s.continuedFrom !== undefined
            ? `continuing since ${when(s.continuedFrom)}: ${s.label}, ${where(laneName(s.laneId))}. ${t.title}`
            : `${clock(s.start)} ${s.label}, ${where(laneName(s.laneId))}. ${t.title}`,
        stitch: s,
        continuedFrom: s.continuedFrom,
      })),
    ),
    ...weave.knots.map((k): Item => {
      const ended = hasEnded(k);
      const about = `${where(laneName(k.laneId))}. ${k.title}`;
      return {
        key: `knot:${k.key}`,
        laneId: k.laneId,
        x: x(clampTime(k.since)),
        // An ended wait answers to the pointer all along its tail.
        x2: x(clampTime(ended ? k.until : k.since)),
        y: laneY(k.laneId),
        href: `/conversations/${k.conversationId}`,
        label: ended
          ? `waited ${endedSpan(k)}: ${k.label}, ${k.reason}, ${about}`
          : k.continuedFrom !== undefined
            ? `waiting since ${when(k.continuedFrom)}: ${k.label}, ${about}`
            : `${clock(k.since)} ${k.label}, ${about}`,
        knot: ended ? "waited" : "knot",
        continuedFrom: k.continuedFrom,
      };
    }),
  ];
  // An ended wait often starts where a turn ended and ends where the next
  // begins: drawn first, it never covers a stitch.
  const drawn = [...items.filter((it) => it.knot === "waited"), ...items.filter((it) => it.knot !== "waited")];

  const byLane = new Map<string, Item[]>();
  for (const it of items) byLane.set(it.laneId, [...(byLane.get(it.laneId) ?? []), it]);
  byLane.forEach((list) => list.sort((a, b) => a.x - b.x));
  // The one item Tab lands on: the last one focused, else the first.
  const tabStop = items.some((it) => it.key === active) ? active : items[0]?.key;

  function onKey(e: KeyboardEvent, it: Item) {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      navigate(it.href);
      return;
    }
    let next: Item;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      const lane = byLane.get(it.laneId)!;
      const i = lane.indexOf(it) + (e.key === "ArrowRight" ? 1 : -1);
      next = lane[Math.max(0, Math.min(lane.length - 1, i))];
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      // The nearest item in time on the next lane that has any.
      const lanes = weave.lanes.map((l) => l.id).filter((id) => byLane.has(id));
      const j = lanes.indexOf(it.laneId) + (e.key === "ArrowDown" ? 1 : -1);
      const lane = byLane.get(lanes[Math.max(0, Math.min(lanes.length - 1, j))])!;
      next = lane.reduce((a, b) => (Math.abs(b.x - it.x) < Math.abs(a.x - it.x) ? b : a));
    } else return;
    e.preventDefault();
    itemRefs.current.get(next.key)?.focus();
  }

  const show = (it: Item) => setTip({ x: (it.x + it.x2) / 2, y: it.y, text: it.label });

  if (weave.lanes.length === 0) {
    return <p className="py-6 text-ink-2">Nothing ran on this day.</p>;
  }

  return (
    <div ref={wrapRef} className="relative">
      <svg width={width} height={height} role="group" aria-label="The day's work, by workspace and time" className="block max-w-full">
        {weave.lanes.map((lane, i) => (
          <rect key={lane.id} x={LABEL_W - 6} y={AXIS_H + i * LANE_H + 4} width={width - LABEL_W - PAD_R + 12} height={LANE_H - 8} rx="6" fill="var(--surface-2)" />
        ))}
        {ticks.map((t) => (
          <g key={t.getTime()} data-tick={t.toISOString()} transform={`translate(${x(t)},0)`}>
            <line y1={AXIS_H - 6} y2={height} stroke="var(--line)" strokeWidth="1" />
            <text
              y={AXIS_H - 12}
              textAnchor={tickAnchor(x(t), axisLeft, axisRight)}
              fontSize={TICK_FONT_PX}
              fill="var(--ink-3)"
              className="tabular-nums"
            >
              {clock(t.getTime())}
            </text>
          </g>
        ))}
        {weave.lanes.map((lane, i) => {
          const y = AXIS_H + i * LANE_H + LANE_H / 2 + 4;
          const firstOfMachine = i === 0 || weave.lanes[i - 1].machine !== lane.machine;
          return (
            <g key={lane.id}>
              {firstOfMachine && lane.machine && (
                <text x={4} y={y} fontSize="13" fontWeight="800" fill="var(--ink)">
                  {lane.machine}
                </text>
              )}
              <text x={lane.machine ? 82 : 4} y={y} fontSize="13" fill="var(--ink-2)">
                {lane.label.length > (lane.machine ? 14 : 22) ? `${lane.label.slice(0, lane.machine ? 13 : 21)}…` : lane.label}
              </text>
            </g>
          );
        })}

        {/* Threads: each conversation's path through its stitches. */}
        {weave.threads.map((t) => {
          const pts = t.stitches.map((s) => ({ a: x(clampTime(s.start)), b: x(clampTime(s.end)), y: laneY(s.laneId) }));
          let d = "";
          pts.forEach((p, i) => {
            if (i === 0) d += `M${p.a} ${p.y}`;
            else {
              const prev = pts[i - 1];
              const mid = (prev.b + p.a) / 2;
              d += ` L${prev.b} ${prev.y} C${mid} ${prev.y} ${mid} ${p.y} ${p.a} ${p.y}`;
            }
            d += ` L${p.b} ${p.y}`;
          });
          return <path key={t.conversationId} d={d} fill="none" stroke="var(--ink-3)" strokeOpacity="0.5" strokeWidth="1.5" />;
        })}

        {/* How long each knot has waited, or did. */}
        {weave.knots.map((k) => {
          const y = laneY(k.laneId);
          const x1 = x(clampTime(k.since));
          const x2 = x(clampTime(k.until ?? (isToday ? now : weave.end)));
          const stroke = hasEnded(k) ? "var(--ink-3)" : "var(--mari)";
          return (
            <g key={k.key} data-tail={hasEnded(k) ? "ended" : "open"} stroke={stroke} strokeWidth="2">
              <line x1={x1} x2={x2} y1={y} y2={y} strokeDasharray="4 4" />
              {hasEnded(k) && k.continuedUntil === undefined && <line x1={x2} x2={x2} y1={y - 5} y2={y + 5} />}
            </g>
          );
        })}

        {isToday && (
          <g data-now transform={`translate(${nowX},0)`}>
            <line y1={AXIS_H - 4} y2={height} stroke="var(--ink)" strokeDasharray="3 3" strokeWidth="1.2" />
            <text x={nowShift} y={10} textAnchor="end" fontSize={NOW_FONT_PX} fontWeight="800" fill="var(--ink)">
              {nowLabel}
            </text>
          </g>
        )}

        {drawn.map((it) => {
          const span = it.stitch && it.x2 - it.x > 3;
          return (
            <g
              key={it.key}
              ref={(el) => {
                if (el) itemRefs.current.set(it.key, el);
                else itemRefs.current.delete(it.key);
              }}
              role="link"
              tabIndex={it.key === tabStop ? 0 : -1}
              aria-label={it.label}
              className="cursor-pointer outline-none focus-visible:[&>.hit]:stroke-[var(--focus)]"
              onClick={() => navigate(it.href)}
              onKeyDown={(e) => onKey(e, it)}
              onMouseEnter={() => show(it)}
              onFocus={() => {
                setActive(it.key);
                show(it);
              }}
              onMouseLeave={() => setTip(null)}
              onBlur={() => setTip(null)}
            >
              {it.continuedFrom !== undefined && (
                <text x={it.x + 4} y={it.y - 9} fontSize="11" fill="var(--ink-3)" aria-hidden="true">
                  ↤
                </text>
              )}
              <rect
                className="hit"
                x={Math.min(it.x, it.x2) - 9}
                y={it.y - 12}
                width={Math.abs(it.x2 - it.x) + 18}
                height={24}
                rx="6"
                fill="transparent"
                stroke="transparent"
                strokeWidth="2"
              />
              {span ? (
                <rect
                  x={it.x}
                  y={it.y - 4}
                  width={it.x2 - it.x}
                  height={8}
                  rx="3"
                  fill={it.stitch!.kind === "command" ? "var(--ink-2)" : "var(--accent)"}
                />
              ) : null}
              <g transform={`translate(${span ? it.x2 : it.x},${it.y})`}>
                {it.knot ? <StitchMark kind={it.knot} size={12} /> : span && it.stitch!.kind !== "working" ? null : <StitchMark kind={it.stitch!.kind} size={11} />}
              </g>
            </g>
          );
        })}
      </svg>
      {tip && (
        <div
          role="tooltip"
          className="pointer-events-none absolute z-10 max-w-xs -translate-x-1/2 rounded-control bg-ink px-3 py-2 text-sm text-surface shadow-2"
          style={{ left: Math.min(Math.max(tip.x, 120), width - 120), top: tip.y + 16 }}
        >
          {tip.text}
        </div>
      )}
      <ul className="mt-3 flex flex-wrap gap-x-5 gap-y-1.5 text-sm text-ink-2" aria-label="Legend">
        {LEGEND.map((l) => (
          <li key={l.kind} className="flex items-center gap-1.5">
            <StitchGlyph kind={l.kind} />
            {l.label}
          </li>
        ))}
      </ul>
    </div>
  );
}
