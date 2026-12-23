import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Wait } from "../lib/api";
import { AuthProvider } from "../lib/auth";
import { TodayPage } from "./TodayPage";

// Answered and past-day waits through the shipped page (LOOM-322): the
// cases docs/design/today-historical-waits.md names, on this machine's own
// days, in the weave and in the phone timeline.
vi.useFakeTimers({ toFake: ["Date"] });
vi.setSystemTime(new Date(2026, 11, 22, 12, 0));
afterAll(() => {
  vi.useRealTimers();
});

const on = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);
const clock = (d: Date) => d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const when = (d: Date) => d.toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

interface Fixture {
  ended?: Partial<Wait>[];
  waitsStatus?: number;
  recordedSince?: Date;
  // Its agent is stopped at a prompt: since when, and when it first was.
  prompt?: { at: Date; waitingSince?: Date };
}

const originalFetch = globalThis.fetch;

// fixture is read at every request, so a test can change it between two.
function show(path: string, fixture: Fixture) {
  const { prompt } = fixture;
  const asked: URLSearchParams[] = [];
  const updated = (prompt?.at ?? on(22, 9, 5)).toISOString();
  const status = prompt ? "needs_attention" : "completed";
  const waiting = prompt?.waitingSince ? { waiting_since: prompt.waitingSince.toISOString() } : {};
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const json = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: code });
    if (url === "/api/v1/conversations") {
      return json({ conversations: [{ conversation_id: "c1", workspace_id: "w1", status, updated_at: updated, preview: "Fix the flaky test", ...waiting }] });
    }
    if (url === "/api/v1/workspaces") return json({ workspaces: [{ id: "w1", name: "ledger-api", target_id: "m1", status: "idle" }] });
    if (url === "/api/v1/targets") return json({ targets: [{ id: "m1", name: "atlas", kind: "remote" }] });
    if (url === "/api/v1/conversations/c1/events") return json({ conversation_id: "c1", events: [] });
    if (url === "/api/v1/conversations/c1") {
      const task = { id: "t1", workspace_id: "w1", kind: "agent", agent_type: "claude-code", status, created_at: on(19, 9).toISOString(), updated_at: updated, ...waiting };
      return json({ conversation_id: "c1", tasks: [task], messages: [], dispatches: [], confirmations: [] });
    }
    if (url.startsWith("/api/v1/waits?")) {
      asked.push(new URL(url, "http://loomux").searchParams);
      const { ended = [], waitsStatus = 200, recordedSince = on(1, 0) } = fixture;
      if (waitsStatus !== 200) return json({ error: "no" }, waitsStatus);
      const waits = ended.map((w) => ({ id: "w-1", conversation_id: "c1", kind: "awaiting", workspace_id: "w1", close_reason: "answered", ...w }));
      return json({ waits, recorded_since: recordedSince.toISOString() });
    }
    return json({ error: "not found" }, 404);
  }) as typeof fetch;
  localStorage.setItem("loomux.token", "tok");
  const router = createMemoryRouter(
    [
      { path: "/today", element: <TodayPage /> },
      { path: "/today/:date", element: <TodayPage /> },
    ],
    { initialEntries: [path] },
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <AuthProvider>
        <RouterProvider router={router} />
      </AuthProvider>
    </QueryClientProvider>,
  );
  return { asked, client };
}

// jsdom applies no media queries, so the desktop weave and the phone
// timeline are both on the page.
const weave = () => screen.findByRole("group", { name: /the day's work/i });
const section = () => screen.getByRole("region", { name: /The day so far|That day/ });

function rightEdge(svg: HTMLElement) {
  const lane = svg.querySelector("rect[fill='var(--surface-2)']")!;
  // The lane's band runs 6 px past the axis on each side.
  return Number(lane.getAttribute("x")) + Number(lane.getAttribute("width")) - 6;
}
const tail = (svg: HTMLElement, kind: "open" | "ended") => svg.querySelector(`[data-tail='${kind}'] line`)!;

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  localStorage.clear();
});

describe("Today: waits that ended", () => {
  const overnight = { opened_at: on(21, 18, 40).toISOString(), closed_at: on(22, 9, 5).toISOString() };

  it("shows today what was asked yesterday and answered today, with its real start, and doesn't count it", async () => {
    const { asked } = show("/today", { ended: [overnight] });
    const span = `${when(on(21, 18, 40))} to ${clock(on(22, 9, 5))}`;
    const svg = await weave();
    expect(await within(svg).findByRole("link", { name: `waited ${span}: Waiting for your reply, answered, ledger-api on atlas. Fix the flaky test` })).toBeInTheDocument();
    const row = within(section()).getByText("Waited 14 h 25 m · Waiting for your reply · answered").closest("a")!;
    expect(row).toHaveTextContent(span);
    expect(row).toHaveTextContent("Fix the flaky test");
    expect(row).toHaveTextContent("ledger-api on atlas");
    expect(screen.getByText(/^0 waiting on you/)).toBeInTheDocument();
    // The day's own bounds are what it asks for.
    expect(asked[0].get("from")).toBe(on(22, 0).toISOString());
    expect(asked[0].get("to")).toBe(on(23, 0).toISOString());
  });

  it("shows the same wait on yesterday, reaching midnight and saying when it ended", async () => {
    show("/today/2026-12-21", { ended: [overnight] });
    const span = `${clock(on(21, 18, 40))} to ${when(on(22, 9, 5))}`;
    const svg = await weave();
    expect(await within(svg).findByRole("link", { name: new RegExp(`^waited ${span}: `) })).toBeInTheDocument();
    expect(within(section()).getByText(span)).toBeInTheDocument();
    expect(Number(tail(svg, "ended").getAttribute("x2"))).toBeCloseTo(rightEdge(svg));
    // It went on past the day: no bar to say it ended here.
    expect(svg.querySelectorAll("[data-tail='ended'] line")).toHaveLength(1);
  });

  it("draws a wait open all through a past day across it, with nothing else that day", async () => {
    show("/today/2026-12-20", { ended: [{ kind: "prompt", opened_at: on(19, 10).toISOString(), closed_at: on(22, 9, 5).toISOString() }] });
    const svg = await weave();
    expect(await within(svg).findByRole("link", { name: /^waited .*: Asking you, answered/ })).toBeInTheDocument();
    const line = tail(svg, "ended");
    expect(Number(line.getAttribute("x2"))).toBeCloseTo(rightEdge(svg));
    expect(Number(line.getAttribute("x1"))).toBeLessThan(250); // the axis' left edge
  });

  it("draws the day without them against a server that keeps no record, and says nothing", async () => {
    show("/today", { waitsStatus: 404 });
    await weave();
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith(expect.stringContaining("/waits?"), expect.anything()));
    expect(screen.queryByText(/Couldn't read the waits/)).not.toBeInTheDocument();
  });

  it("gives the date of an end right at midnight, and still closes it with a bar", async () => {
    show("/today/2026-12-21", { ended: [{ opened_at: on(21, 18).toISOString(), closed_at: on(22, 0).toISOString() }] });
    const svg = await weave();
    const span = `${clock(on(21, 18))} to ${when(on(22, 0))}`;
    expect(await within(svg).findByRole("link", { name: new RegExp(`^waited ${span}: `) })).toBeInTheDocument();
    expect(within(section()).getByText(span)).toBeInTheDocument();
    expect(svg.querySelectorAll("[data-tail='ended'] line")).toHaveLength(2);
  });

  it("says so when a later read fails, keeping what it had, until one works again", async () => {
    const fixture: Fixture = { ended: [overnight] };
    const { client } = show("/today", fixture);
    const reread = () => act(() => client.invalidateQueries({ queryKey: ["waits"] }));
    const svg = await weave();
    await within(svg).findByRole("link", { name: /^waited/ });
    expect(screen.queryByText(/Couldn't read the waits/)).not.toBeInTheDocument();
    fixture.waitsStatus = 500;
    await reread();
    expect(await screen.findByText(/Couldn't read the waits that ended, so some may be missing/)).toBeInTheDocument();
    expect(within(svg).getByRole("link", { name: /^waited/ })).toBeInTheDocument();
    fixture.waitsStatus = 200;
    await reread();
    await waitFor(() => expect(screen.queryByText(/Couldn't read the waits/)).not.toBeInTheDocument());
  });

  it("says so when they can't be read, and still draws the day", async () => {
    show("/today", { waitsStatus: 500 });
    expect(await screen.findByText(/Couldn't read the waits that ended/)).toBeInTheDocument();
    expect(await weave()).toBeInTheDocument();
  });

  it("says a day from before the record may be missing some, and only such a day", async () => {
    show("/today/2026-12-20", { recordedSince: on(20, 15), ended: [] });
    expect(await screen.findByText(`Some waits from before ${when(on(20, 15))} may be missing.`)).toBeInTheDocument();
    cleanup();
    show("/today/2026-12-21", { recordedSince: on(20, 15), ended: [overnight] });
    expect((await screen.findAllByRole("link", { name: /waited/i })).length).toBeGreaterThan(0);
    expect(screen.queryByText(/may be missing/)).not.toBeInTheDocument();
  });
});

describe("Today: waits still open on a past day", () => {
  it("draws one across the days it has been open", async () => {
    show("/today/2026-12-21", { prompt: { at: on(20, 9) } });
    const svg = await weave();
    expect(await within(svg).findByRole("link", { name: `waiting since ${when(on(20, 9))}: Asking you, ledger-api on atlas. Fix the flaky test` })).toBeInTheDocument();
    expect(Number(tail(svg, "open").getAttribute("x2"))).toBeCloseTo(rightEdge(svg));
    expect(within(section()).getByText(`Since ${when(on(20, 9))} · Asking you`)).toBeInTheDocument();
    cleanup();
    show("/today/2026-12-19", { prompt: { at: on(20, 9) } });
    await waitFor(() => expect(screen.getAllByText("Nothing ran on this day.")).toHaveLength(2));
  });

  it("starts a prompt that replaced another at the first one", async () => {
    show("/today/2026-12-21", { prompt: { at: on(22, 8), waitingSince: on(21, 18) } });
    const svg = await weave();
    expect(await within(svg).findByRole("link", { name: `${clock(on(21, 18))} Asking you, ledger-api on atlas. Fix the flaky test` })).toBeInTheDocument();
  });

  it("counts one on today", async () => {
    show("/today", { prompt: { at: on(20, 9) } });
    expect(await screen.findByText(/^1 waiting on you/)).toBeInTheDocument();
  });

  it("draws nothing waiting on a day to come", async () => {
    const { asked } = show("/today/2026-12-24", { prompt: { at: on(20, 9) } });
    await waitFor(() => expect(screen.getAllByText("Nothing ran on this day.")).toHaveLength(2));
    expect(asked).toHaveLength(0);
  });
});
