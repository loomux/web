import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import type { Weave as WeaveModel } from "../lib/weave";
import { dayBounds } from "../lib/weave";
import { estimateLabelPx, fitTickLabels, minTickGap, tickAnchor, tickStepHours, widestLabelPx } from "./axis";
import { useFontsVersion } from "./useFontsVersion";
import { Weave } from "./Weave";

const T = Date.parse("2026-10-08T09:00:00Z");
const MIN = 60_000;
const HOUR = 60 * MIN;

const weave: WeaveModel = {
  start: T,
  end: T + 6 * 60 * MIN,
  lanes: [
    { id: "w-ledger", label: "ledger-api", machine: "atlas" },
    { id: "w-infra", label: "infra-terraform", machine: "kestrel" },
  ],
  threads: [
    {
      conversationId: "ratelimit",
      title: "Add rate limiting",
      stitches: [
        { id: "a", conversationId: "ratelimit", dispatchId: "d1", laneId: "w-ledger", kind: "routed", start: T, end: T, label: "Routed to atlas" },
        { id: "b", conversationId: "ratelimit", dispatchId: "d1", laneId: "w-ledger", kind: "agent", start: T + MIN, end: T + 5 * MIN, label: "Agent turn, 4m 00s" },
        { id: "c", conversationId: "ratelimit", dispatchId: "d2", laneId: "w-ledger", kind: "failed", start: T + 60 * MIN, end: T + 60 * MIN, label: "Failed: usage limit" },
      ],
    },
  ],
  knots: [{ key: "offer:o1", conversationId: "restart", title: "Restart the ingress", laneId: "w-infra", since: T + 120 * MIN, label: "Wants approval" }],
  omitted: 0,
};

function renderWeave() {
  render(
    <MemoryRouter>
      <button type="button">Before</button>
      <Weave weave={weave} isToday={false} now={T} />
      <button type="button">After</button>
    </MemoryRouter>,
  );
}

// jsdom measures everything as 0 wide, so give the wrapper a width the
// ResizeObserver stand-in would have reported.
const measuredWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
function setWidth(px: number) {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => px });
}
afterEach(() => {
  if (measuredWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", measuredWidth);
  else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
});

function renderAt(width: number, model: WeaveModel = weave, opts: { isToday?: boolean; now?: number } = {}) {
  setWidth(width);
  return render(
    <MemoryRouter>
      <Weave weave={model} isToday={opts.isToday ?? false} now={opts.now ?? model.start + 6 * HOUR} />
    </MemoryRouter>,
  );
}

function tickX(el: Element): number {
  const m = el.getAttribute("transform")?.match(/translate\((-?[\d.]+)/);
  return m ? Number(m[1]) : NaN;
}

// A day's worth of axis, with one mark, for the label-density tests.
const dayWide: WeaveModel = {
  start: T,
  end: T + 24 * HOUR,
  lanes: [{ id: "w-ledger", label: "ledger-api", machine: "atlas" }],
  threads: [
    {
      conversationId: "ratelimit",
      title: "Add rate limiting",
      stitches: [
        { id: "a", conversationId: "ratelimit", dispatchId: "d1", laneId: "w-ledger", kind: "routed", start: T + 6 * HOUR, end: T + 6 * HOUR, label: "Routed to atlas" },
      ],
    },
  ],
  knots: [],
  omitted: 0,
};

describe("tickStepHours", () => {
  it("takes bigger steps as the axis shrinks, and never goes below an hour", () => {
    expect(tickStepHours(1400, 24 * HOUR)).toBe(2);
    expect(tickStepHours(486, 24 * HOUR)).toBe(6);
    expect(tickStepHours(1400, 6 * HOUR)).toBe(1);
    expect(tickStepHours(120, 24 * HOUR)).toBe(24);
  });

  it("takes bigger steps for wider labels (a longer locale or font)", () => {
    expect(tickStepHours(1400, 24 * HOUR, 60)).toBe(2);
    expect(tickStepHours(1400, 24 * HOUR, 140)).toBe(4);
    expect(minTickGap(60)).toBe(100);
    expect(minTickGap(140)).toBe(220);
  });
});

// The boxes the tick labels occupy, from each tick's x, its anchor and
// the label's width (estimated as the component does under jsdom).
function labelBoxes(container: HTMLElement): Array<[number, number]> {
  return [...container.querySelectorAll("[data-tick]")]
    .map((g) => {
      const t = g.querySelector("text")!;
      const x = tickX(g);
      const w = estimateLabelPx(t.textContent ?? "", Number(t.getAttribute("font-size")));
      const anchor = t.getAttribute("text-anchor");
      return (anchor === "start" ? [x, x + w] : anchor === "end" ? [x - w, x] : [x - w / 2, x + w / 2]) as [number, number];
    })
    .sort((a, b) => a[0] - b[0]);
}

describe("Weave hour labels in a long locale", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([700, 1000, 1700])("never overlaps labels like '12:00 de la madrugada' at %ipx", (width) => {
    vi.spyOn(Date.prototype, "toLocaleTimeString").mockReturnValue("12:00 de la madrugada");
    const { container } = renderAt(width, dayWide, { isToday: true, now: dayWide.start + 6 * HOUR });
    const boxes = labelBoxes(container);
    expect(boxes.length).toBeGreaterThan(0);
    for (let i = 1; i < boxes.length; i++) expect(boxes[i][0]).toBeGreaterThanOrEqual(boxes[i - 1][1]);
  });

  it("draws fewer ticks for long labels than for short ones at the same width", () => {
    const short = labelBoxes(renderAt(1700, dayWide, { isToday: true, now: dayWide.start + 6 * HOUR }).container).length;
    cleanup();
    vi.spyOn(Date.prototype, "toLocaleTimeString").mockReturnValue("12:00 de la madrugada");
    const long = labelBoxes(renderAt(1700, dayWide, { isToday: true, now: dayWide.start + 6 * HOUR }).container).length;
    expect(long).toBeLessThan(short);
  });
});

describe("Weave", () => {
  it("is one tab stop, with arrows to move inside it", async () => {
    renderWeave();
    await userEvent.click(screen.getByRole("button", { name: "Before" }));
    await userEvent.tab();
    expect(screen.getByRole("link", { name: /Routed to atlas/ })).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "After" })).toHaveFocus();

    await userEvent.tab({ shift: true });
    await userEvent.keyboard("{ArrowRight}");
    expect(screen.getByRole("link", { name: /Agent turn/ })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByRole("link", { name: /Wants approval/ })).toHaveFocus();
    await userEvent.keyboard("{ArrowUp}");
    expect(screen.getByRole("link", { name: /Failed: usage limit/ })).toHaveFocus();

    // Tab comes back to where you left off.
    await userEvent.tab();
    await userEvent.tab({ shift: true });
    expect(screen.getByRole("link", { name: /Failed: usage limit/ })).toHaveFocus();
  });
});

describe("Weave hour labels", () => {
  it("draws fewer ticks at a narrow width, spaced so labels never overlap", () => {
    const { container } = renderAt(700, dayWide, { isToday: true, now: dayWide.start + 6 * HOUR });
    const xs = [...container.querySelectorAll("[data-tick]")].map(tickX);
    expect(xs.length).toBeGreaterThanOrEqual(3);
    expect(xs.length).toBeLessThanOrEqual(6);
    for (let i = 1; i < xs.length; i++) expect(xs[i] - xs[i - 1]).toBeGreaterThanOrEqual(80);
  });

  it("draws more ticks at a wide width, still spaced", () => {
    const { container } = renderAt(1700, dayWide, { isToday: true, now: dayWide.start + 6 * HOUR });
    const xs = [...container.querySelectorAll("[data-tick]")].map(tickX);
    expect(xs.length).toBeGreaterThanOrEqual(10);
    for (let i = 1; i < xs.length; i++) expect(xs[i] - xs[i - 1]).toBeGreaterThanOrEqual(80);
  });

  it.each([700, 1700])("puts the now label on its own row at %ipx, clear of the tick labels", (width) => {
    const { container } = renderAt(width, dayWide, { isToday: true, now: dayWide.start + 6 * HOUR });
    const now = container.querySelector("[data-now] text")!;
    const tickLabels = [...container.querySelectorAll("[data-tick] text")];
    expect(tickLabels.length).toBeGreaterThan(0);
    for (const tick of tickLabels) {
      expect(Math.abs(Number(now.getAttribute("y")) - Number(tick.getAttribute("y")))).toBeGreaterThanOrEqual(12);
    }
  });
});

describe("Weave continuing work", () => {
  it("marks a turn and a wait that began before the day, and says since when", () => {
    const before = T - 3 * HOUR;
    const model: WeaveModel = {
      ...dayWide,
      threads: [
        {
          ...dayWide.threads[0],
          stitches: [{ ...dayWide.threads[0].stitches[0], start: T, continuedFrom: before }],
        },
      ],
      knots: [{ key: "offer:old", conversationId: "restart", title: "Restart the ingress", laneId: "w-ledger", since: before, continuedFrom: before, label: "Wants approval" }],
    };
    const { container } = renderAt(1200, model);
    expect(screen.getByRole("link", { name: /continuing since/ })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /waiting since/ })).toBeInTheDocument();
    expect(container.textContent).toContain("↤");
  });
});

describe("fitTickLabels", () => {
  // Axis from 196 to 1682, labels 60px wide.
  it("drops a tick whose label would touch the last kept one (a repeated DST hour)", () => {
    expect(fitTickLabels([400, 460, 520, 640], 60, 196, 1682)).toEqual([0, 2, 3]);
  });

  it("keeps one of two edge labels that would overlap when even a 24-hour step is too tight", () => {
    // Start-anchored at the left edge [196, 496], end-anchored at the right [242, 542].
    expect(fitTickLabels([196, 542], 300, 196, 542)).toEqual([0]);
    // Wide enough: both edge anchors fit.
    expect(fitTickLabels([196, 1682], 300, 196, 1682)).toEqual([0, 1]);
  });

  it("anchors edge labels inward and the rest centred", () => {
    expect(tickAnchor(200, 196, 1682)).toBe("start");
    expect(tickAnchor(1680, 196, 1682)).toBe("end");
    expect(tickAnchor(900, 196, 1682)).toBe("middle");
  });
});

describe("widestLabelPx", () => {
  it("measures digits at the tabular width and in the axis font, weight included", () => {
    const seen: string[] = [];
    const ctx = {
      font: "",
      measureText(text: string) {
        seen.push(text);
        return { width: text.length * 7 };
      },
    };
    expect(widestLabelPx(["1:11 AM", "12:00 PM"], 12, "Atkinson", "800", ctx)).toBe(56);
    expect(seen).toEqual(["0:00 AM", "00:00 PM"]);
    expect(ctx.font).toBe("800 12px Atkinson");
  });

  it("falls back to the estimate when nothing can be measured", () => {
    expect(widestLabelPx(["12:00 AM"], 12, "x", "normal", null)).toBeCloseTo(estimateLabelPx("12:00 AM", 12));
  });
});

describe("useFontsVersion", () => {
  afterEach(() => {
    delete (document as { fonts?: unknown }).fonts;
  });

  it("changes when web fonts finish loading, so labels are measured again", async () => {
    const target = new EventTarget();
    let ready!: () => void;
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: Object.assign(target, { ready: new Promise<void>((r) => (ready = r)) }),
    });
    const { result } = renderHook(() => useFontsVersion());
    expect(result.current).toBe(0);
    await act(async () => ready());
    expect(result.current).toBe(1);
    act(() => {
      target.dispatchEvent(new Event("loadingdone"));
    });
    expect(result.current).toBe(2);
  });
});

describe("Weave hour labels, edge cases", () => {
  const was = process.env.TZ;
  afterEach(() => {
    vi.restoreAllMocks();
    if (was === undefined) delete process.env.TZ;
    else process.env.TZ = was;
  });

  function overlaps(boxes: Array<[number, number]>) {
    return boxes.some((b, i) => i > 0 && b[0] < boxes[i - 1][1]);
  }

  it("never overlaps on a fall-back day, whose 02:00 comes twice", () => {
    process.env.TZ = "Europe/Berlin";
    const day = dayBounds(new Date(2026, 9, 25));
    expect((day.end - day.start) / HOUR).toBe(25);
    const model: WeaveModel = { ...dayWide, start: day.start, end: day.end, threads: [] };
    for (const width of [1100, 1300, 1700]) {
      const { container, unmount } = renderAt(width, model);
      const boxes = labelBoxes(container);
      expect(boxes.length).toBeGreaterThan(1);
      expect(overlaps(boxes)).toBe(false);
      unmount();
    }
  });

  it("never overlaps when even a 24-hour step is too tight for the labels", () => {
    vi.spyOn(Date.prototype, "toLocaleTimeString").mockReturnValue("12:00 de la madrugada, hora de verano");
    // A whole local day, so both midnights are ticks, anchored inward at each edge.
    const day = dayBounds(new Date(2026, 9, 8));
    const { container } = renderAt(560, { ...dayWide, start: day.start, end: day.end }, { isToday: false });
    const boxes = labelBoxes(container);
    expect(boxes.length).toBeGreaterThanOrEqual(1);
    expect(overlaps(boxes)).toBe(false);
  });

  it("still labels a partial day when the step it needs offers no hour in view", () => {
    vi.spyOn(Date.prototype, "toLocaleTimeString").mockReturnValue("12:00 de la madrugada, hora de verano");
    // 01:00 to 19:00: a 24-hour step would offer only midnight, outside the axis.
    const day = dayBounds(new Date(2026, 9, 8));
    const model: WeaveModel = { ...dayWide, start: day.start + HOUR, end: day.start + 19 * HOUR };
    const { container } = renderAt(560, model, { isToday: false });
    const boxes = labelBoxes(container);
    expect(boxes.length).toBeGreaterThanOrEqual(1);
    expect(overlaps(boxes)).toBe(false);
    const first = container.querySelector("[data-tick]")!.getAttribute("data-tick")!;
    expect(Date.parse(first)).toBeGreaterThanOrEqual(model.start);
    expect(Date.parse(first)).toBeLessThanOrEqual(model.end);
  });

  it("keeps a long now label inside the left edge", () => {
    vi.spyOn(Date.prototype, "toLocaleTimeString").mockReturnValue("12:00 de la madrugada, hora de verano");
    const model: WeaveModel = { ...dayWide, start: T, end: T + 30 * MIN };
    const { container } = renderAt(700, model, { isToday: true, now: T });
    const g = container.querySelector("[data-now]")!;
    const text = g.querySelector("text")!;
    const left = tickX(g) + Number(text.getAttribute("x")) - estimateLabelPx(text.textContent ?? "", 11);
    expect(left).toBeGreaterThanOrEqual(0);
  });
});
