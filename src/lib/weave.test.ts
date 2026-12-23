import { describe, expect, it } from "vitest";
import type { ConversationEvent, ConversationSummary, Target, Wait, WorkspaceSummary } from "./api";
import { buildWeave, dayBounds, DIRECT_LANE, type WeaveInput } from "./weave";

const day = dayBounds(new Date(2026, 9, 8));
const at = (h: number, m = 0) => day.start + (h * 60 + m) * 60_000;
const iso = (t: number) => new Date(t).toISOString();

const targets = [
  { id: "t-atlas", name: "atlas" },
  { id: "t-kestrel", name: "kestrel" },
] as Target[];
const workspaces = [
  { id: "w-ledger", name: "ledger-api", target_id: "t-atlas", status: "active" },
  { id: "w-infra", name: "infra-terraform", target_id: "t-kestrel", status: "idle" },
  { id: "w-blog", name: "blog-rewrite", target_id: "t-atlas", status: "idle" },
] as WorkspaceSummary[];

function summary(id: string, updated: number, over: Partial<ConversationSummary> = {}): ConversationSummary {
  return { conversation_id: id, workspace_id: "", status: "completed", updated_at: iso(updated), preview: id, ...over };
}

function ev(id: string, kind: string, t: number, over: Partial<ConversationEvent> = {}): ConversationEvent {
  return { id, kind, created_at: iso(t), duration_ms: 0, ...over };
}

function input(over: Partial<WeaveInput> = {}): WeaveInput {
  return {
    day,
    now: at(14, 30),
    summaries: [],
    eventsById: new Map(),
    running: new Map(),
    decisions: [],
    workspaces,
    targets,
    ...over,
  };
}

describe("buildWeave", () => {
  it("turns a turn's events into stitches on the lanes they ran on, spans ending at their event", () => {
    const w = buildWeave(
      input({
        summaries: [summary("ratelimit", at(11))],
        eventsById: new Map([
          [
            "ratelimit",
            [
              ev("e1", "decision", at(9, 0), { target_id: "t-atlas", dispatch_id: "d1" }),
              ev("e2", "provision", at(9, 1), { workspace_id: "w-ledger", dispatch_id: "d1" }),
              ev("e3", "agent_turn", at(9, 6), { workspace_id: "w-ledger", duration_ms: 4 * 60_000 + 12_000, dispatch_id: "d1" }),
              ev("e4", "outcome", at(9, 6), { dispatch_id: "d1" }),
            ],
          ],
        ]),
      }),
    );
    const [thread] = w.threads;
    expect(thread.stitches.map((s) => [s.kind, s.label])).toEqual([
      ["routed", "Routed to atlas"],
      ["provision", "Set up ledger-api"],
      ["agent", "Agent turn, 4m 12s"],
    ]);
    const agent = thread.stitches[2];
    expect(agent.end - agent.start).toBe(4 * 60_000 + 12_000);
    expect(agent.end).toBe(at(9, 6));
    // The routing step names no workspace yet: it sits on the direct lane.
    expect(thread.stitches[0].laneId).toBe(DIRECT_LANE);
    expect(thread.stitches[1].laneId).toBe("w-ledger");
  });

  // LOOM-247: a machine made from chat is its own step, whether the
  // server logs it as kind machine or, before LOOM-247, as a provision
  // that names no workspace.
  it("shows a machine made from chat as a new machine, not a workspace set up", () => {
    const w = buildWeave(
      input({
        summaries: [summary("mk", at(10))],
        eventsById: new Map([
          [
            "mk",
            [
              ev("e1", "machine", at(9, 0), { target_id: "t-kestrel", dispatch_id: "d1" }),
              ev("e2", "provision", at(9, 30), { target_id: "t-atlas", dispatch_id: "d2" }),
              ev("e3", "machine", at(9, 40), { target_id: "t-gone", dispatch_id: "d3" }),
            ],
          ],
        ]),
      }),
    );
    expect(w.threads[0].stitches.map((s) => [s.kind, s.label])).toEqual([
      ["machine", "New machine kestrel"],
      ["machine", "New machine atlas"],
      ["machine", "New machine"],
    ]);
  });

  it("marks a failed turn and an offer's answer", () => {
    const w = buildWeave(
      input({
        summaries: [summary("tf", at(12))],
        eventsById: new Map([
          [
            "tf",
            [
              ev("o", "offer", at(11), { workspace_id: "w-infra", command: "terraform apply" }),
              ev("a", "offer_answered", at(11, 2), { outcome: "approved" }),
              ev("f", "outcome", at(11, 30), { error_class: "agent_rate_limited" }),
            ],
          ],
        ]),
      }),
    );
    expect(w.threads[0].stitches.map((s) => s.label)).toEqual(["Offered: terraform apply", "Offer approved", "Failed: usage limit"]);
    // Steps after one that named a workspace stay on its lane.
    expect(w.threads[0].stitches.every((s) => s.laneId === "w-infra")).toBe(true);
  });

  it("groups lanes under their machine, in name order, with direct answers last", () => {
    const w = buildWeave(
      input({
        summaries: [summary("a", at(10)), summary("b", at(10)), summary("c", at(10))],
        eventsById: new Map([
          ["a", [ev("1", "agent_turn", at(10), { workspace_id: "w-infra", duration_ms: 60_000 })]],
          ["b", [ev("2", "agent_turn", at(10), { workspace_id: "w-ledger", duration_ms: 60_000 })]],
          ["c", [ev("3", "decision", at(10))]],
        ]),
      }),
    );
    expect(w.lanes.map((l) => `${l.machine}/${l.label}`)).toEqual(["atlas/ledger-api", "kestrel/infra-terraform", "/Answered directly"]);
  });

  it("draws work running now up to now, and a knot for each thing waiting on you", () => {
    const w = buildWeave(
      input({
        summaries: [summary("changelog", at(14, 20), { status: "running", workspace_id: "w-blog" })],
        running: new Map([["changelog", { since: at(14, 27), workspaceId: "w-blog" }]]),
        decisions: [
          { key: "offer:o1", kind: "offer", conversationId: "restart", since: iso(at(14, 28)), workspaceId: "w-infra" },
          { key: "t", kind: "takeover", conversationId: "x", since: iso(at(13)) },
        ],
      }),
    );
    const working = w.threads[0].stitches.at(-1)!;
    expect(working).toMatchObject({ kind: "working", laneId: "w-blog", start: at(14, 27), end: at(14, 30) });
    expect(w.knots).toEqual([{ key: "offer:o1", conversationId: "restart", title: "A conversation", laneId: "w-infra", since: at(14, 28), label: "Wants approval" }]);
    expect(w.lanes.map((l) => l.id)).toContain("w-infra");
  });

  it("falls back to one stitch where a conversation has no audit trail", () => {
    const w = buildWeave(input({ summaries: [summary("old", at(9), { workspace_id: "w-ledger", status: "failed" })] }));
    expect(w.threads[0].stitches).toEqual([expect.objectContaining({ kind: "failed", laneId: "w-ledger", start: at(9) })]);
  });

  it("leaves out conversations from before the day, and says how many it left out past the limit", () => {
    const yesterday = summary("y", day.start - 60_000);
    const many = Array.from({ length: 5 }, (_, i) => summary(`c${i}`, at(10, i)));
    const w = buildWeave(input({ summaries: [yesterday, ...many], limit: 3 }));
    expect(w.threads).toHaveLength(3);
    expect(w.omitted).toBe(2);
    expect(w.threads.map((t) => t.conversationId)).toEqual(["c4", "c3", "c2"]);
  });

  it("marks work that began before the day as continuing, not starting at midnight", () => {
    const started = day.start - 20 * 60_000; // 23:40 the day before
    const waitingSince = day.start - 3 * 3_600_000; // 21:00 the day before
    const w = buildWeave(
      input({
        summaries: [summary("spans", at(0, 10))],
        eventsById: new Map([
          ["spans", [ev("agent", "agent_turn", at(0, 10), { workspace_id: "w-ledger", duration_ms: at(0, 10) - started })]],
        ]),
        decisions: [{ key: "offer:old", kind: "offer", conversationId: "spans", since: iso(waitingSince), workspaceId: "w-ledger" }],
      }),
    );
    const agent = w.threads[0].stitches.find((s) => s.kind === "agent")!;
    expect(agent.start).toBe(day.start);
    expect(agent.continuedFrom).toBe(started);
    expect(agent.end).toBe(at(0, 10));
    const knot = w.knots[0];
    expect(knot.since).toBe(day.start);
    expect(knot.continuedFrom).toBe(waitingSince);
  });

  it("starts the axis at the day's start when a wait from before the day is still open, even with only late activity", () => {
    const waitingSince = day.start - 5 * 3_600_000; // 19:00 the day before
    const w = buildWeave(
      input({
        now: at(18, 30),
        summaries: [summary("late", at(18, 10)), summary("old", at(18, 5))],
        eventsById: new Map([["late", [ev("1", "decision", at(18, 10))]]]),
        decisions: [{ key: "offer:old2", kind: "offer", conversationId: "old", since: iso(waitingSince), workspaceId: "w-ledger" }],
      }),
    );
    expect(w.knots[0].continuedFrom).toBe(waitingSince);
    // Not 18:00: all of today's waiting is on the axis.
    expect(w.start).toBe(day.start);
  });

  it("runs today's axis from the hour before the first stitch to now", () => {
    const w = buildWeave(
      input({
        summaries: [summary("a", at(9, 40))],
        eventsById: new Map([["a", [ev("1", "decision", at(9, 40))]]]),
      }),
    );
    expect(w.start).toBe(at(9));
    expect(w.end).toBe(at(14, 35));
  });

  it("runs a past day's axis to the hour after its last stitch", () => {
    const yesterday = dayBounds(new Date(2026, 9, 7));
    const t = yesterday.start + 16 * 3_600_000 + 25 * 60_000;
    const w = buildWeave(
      input({
        day: yesterday,
        summaries: [summary("a", t)],
        eventsById: new Map([["a", [ev("1", "decision", t)]]]),
      }),
    );
    expect(w.start).toBe(yesterday.start + 16 * 3_600_000);
    expect(w.end).toBe(yesterday.start + 18 * 3_600_000);
  });

  // The last two are names every object inherits.
  it.each(["review", "toString", "__proto__"])("names a wait of a kind it doesn't know (%s), from a newer server", (kind) => {
    const wait = { id: "w1", conversation_id: "c1", kind: kind as Wait["kind"], opened_at: iso(at(9)), closed_at: iso(at(10)), close_reason: "answered" };
    const w = buildWeave(input({ ended: [wait] }));
    expect(w.knots.map((k) => k.label)).toEqual(["Waiting on you"]);
  });
});

describe("dayBounds", () => {
  // Node re-reads TZ when it changes; Europe/Berlin springs forward on
  // 2026-03-29 and falls back on 2026-10-25.
  function inZone<T>(tz: string, fn: () => T): T {
    const was = process.env.TZ;
    process.env.TZ = tz;
    try {
      return fn();
    } finally {
      if (was === undefined) delete process.env.TZ;
      else process.env.TZ = was;
    }
  }
  const H = 3_600_000;

  it.each([
    ["a spring-forward day is 23 hours", 2, 29, 23],
    ["a fall-back day is 25 hours", 9, 25, 25],
    ["an ordinary day is 24 hours", 9, 8, 24],
  ])("%s, midnight to the next local midnight", (_, month, date, hours) => {
    inZone("Europe/Berlin", () => {
      const d = dayBounds(new Date(2026, month, date, 15, 0));
      expect(d.start).toBe(new Date(2026, month, date).getTime());
      expect(d.end).toBe(new Date(2026, month, date + 1).getTime());
      expect((d.end - d.start) / H).toBe(hours);
      expect(new Date(d.end).getHours()).toBe(0);
    });
  });
});
