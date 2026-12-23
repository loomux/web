import { describe, expect, it } from "vitest";
import vectors from "../../docs/design/today-historical-waits.vectors.json";
import type { Wait } from "./api";
import { waitsOfDay, type OpenWait } from "./dayWaits";

const iso = (t: number | undefined) => (t === undefined ? undefined : new Date(t).toISOString().replace(".000Z", "Z"));

// The design's own cases (docs/design/today-historical-waits.md): every
// field they leave out must be absent.
describe("waitsOfDay: the design's vectors", () => {
  const views = vectors.web.flatMap((c) => c.views.map((v) => ({ name: `${c.name} on ${v.day[0].slice(0, 10)}`, c, v })));
  it.each(views)("$name", ({ c, v }) => {
    const day = { start: Date.parse(v.day[0]), end: Date.parse(v.day[1]) };
    const got = waitsOfDay(day, c.decisions as OpenWait[], (c.rows ?? []) as Wait[]).map((w) => ({
      ref: w.ref,
      since: iso(w.since),
      continuedFrom: iso(w.continuedFrom),
      until: iso(w.until),
      continuedUntil: iso(w.continuedUntil),
      reason: w.reason,
    }));
    expect(got).toEqual(v.expect);
  });
});

describe("waitsOfDay", () => {
  const day = { start: Date.parse("2026-12-22T00:00:00Z"), end: Date.parse("2026-12-23T00:00:00Z") };
  const ended = (opened_at: string, closed_at: string): Wait => ({ id: "w", conversation_id: "c", kind: "awaiting", opened_at, closed_at, close_reason: "answered" });

  it("leaves out waits that only touch the day's edges", () => {
    expect(waitsOfDay(day, [], [ended("2026-12-21T20:00:00Z", "2026-12-22T00:00:00Z"), ended("2026-12-23T00:00:00Z", "2026-12-23T01:00:00Z")])).toEqual([]);
  });

  it("leaves out takeovers: the user is there, not waited on", () => {
    expect(waitsOfDay(day, [{ key: "k", kind: "takeover", conversationId: "c", since: "2026-12-22T08:00:00Z" }], [])).toEqual([]);
  });

  it("keeps the workspace each was in", () => {
    const open = { key: "k", kind: "prompt" as const, conversationId: "c", since: "2026-12-22T08:00:00Z", workspaceId: "w1" };
    const row = { ...ended("2026-12-22T01:00:00Z", "2026-12-22T02:00:00Z"), workspace_id: "w2" };
    expect(waitsOfDay(day, [open], [row]).map((w) => w.workspaceId)).toEqual(["w2", "w1"]);
  });
});
