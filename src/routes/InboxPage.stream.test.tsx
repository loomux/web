import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider } from "../lib/auth";
import type { ConversationHoldsEvent, ConversationSummary } from "../lib/api";
import { InboxPage } from "./InboxPage";

// LOOM-323: the open inbox follows the list stream (GET /stream), so a
// holder or watcher coming and going shows on its row at once, not on the
// list's next 15 s refresh. waitFor gives up after 1 s, long before that.

type Options = {
  signal: AbortSignal;
  onopen: (res: Response) => Promise<void>;
  onmessage: (msg: { event: string; data: string }) => void;
  onerror: (err: unknown) => unknown;
};
const sse = vi.hoisted(() => ({ opened: [] as { url: string; options: unknown }[] }));
vi.mock("@microsoft/fetch-event-source", () => ({
  fetchEventSource: (url: string, options: Options) => {
    sse.opened.push({ url, options });
    return new Promise(() => {});
  },
}));
const stream = () => sse.opened[0].options as Options;

const now = () => new Date().toISOString();
const plain = (): ConversationSummary => ({ conversation_id: "c1", workspace_id: "", status: "running", updated_at: now(), preview: "Tidy the logs" });

let row: ConversationSummary;
let listReads: number;
// When set, answers the next list read in place of `row`.
let holdNext: Promise<ConversationSummary> | null;
let failing: boolean;

function say(ev: Partial<ConversationHoldsEvent>) {
  const data = JSON.stringify({ conversation_id: "c1", held_by: null, watchers: 0, ...ev });
  act(() => stream().onmessage({ event: "conversation_holds", data }));
}

async function openInbox() {
  localStorage.setItem("loomux.token", "tok");
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter([{ path: "/", element: <InboxPage /> }]);
  const view = render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <RouterProvider router={router} />
      </AuthProvider>
    </QueryClientProvider>,
  );
  const link = () => screen.getByRole("link", { name: /Tidy the logs/ });
  await waitFor(link);
  return { queryClient, link, ...view };
}

describe("the inbox's list stream", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    sse.opened = [];
    row = plain();
    listReads = 0;
    holdNext = null;
    failing = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/conversations") {
        listReads++;
        const held = holdNext;
        holdNext = null;
        if (failing) {
          await held;
          return new Response("", { status: 500 });
        }
        return new Response(JSON.stringify({ conversations: [held ? await held : row] }));
      }
      if (url === "/api/v1/workspaces") return new Response(JSON.stringify({ workspaces: [] }));
      return new Response(JSON.stringify({ conversation_id: "c1", tasks: [], messages: [], dispatches: [], confirmations: [] }));
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    localStorage.clear();
  });

  it("is one stream for the whole list, closed on leaving", async () => {
    const { unmount } = await openInbox();
    expect(sse.opened.map((s) => s.url)).toEqual(["/api/v1/stream"]);
    unmount();
    expect(stream().signal.aborted).toBe(true);
  });

  it("shows a watcher joining and leaving, and a holder, as they happen", async () => {
    const { link } = await openInbox();
    expect(link()).not.toHaveTextContent(/watcher|Driven/);

    row = { ...plain(), watchers: 1 };
    say({ watchers: 1 });
    await waitFor(() => expect(link()).toHaveTextContent("1 watcher"));

    row = plain();
    say({ watchers: 0 });
    await waitFor(() => expect(link()).not.toHaveTextContent("watcher"));

    const held_by = { client_kind: "tui", client_label: "laptop", since: now() };
    row = { ...plain(), held_by };
    say({ held_by });
    await waitFor(() => expect(link()).toHaveTextContent("Driven from the terminal on laptop"));

    row = plain();
    say({ held_by: null });
    await waitFor(() => expect(link()).not.toHaveTextContent("Driven"));
  });

  // A refresh that set out before the change answers after it, with the
  // row as it was: it must not take the watcher off again.
  it("isn't undone by an older refresh still on its way", async () => {
    const { queryClient, link } = await openInbox();
    let answer!: (r: ConversationSummary) => void;
    holdNext = new Promise((resolve) => (answer = resolve));
    const older = queryClient.refetchQueries({ queryKey: ["conversations"], exact: true });
    await waitFor(() => expect(listReads).toBe(2));

    row = { ...plain(), watchers: 1 };
    say({ watchers: 1 });
    await waitFor(() => expect(link()).toHaveTextContent("1 watcher"));
    await act(async () => {
      answer(plain());
      await older;
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(link()).toHaveTextContent("1 watcher");
  });

  // The same for the page's first list, which there is nothing to show
  // instead of: it is shown, then read again.
  it("isn't missed while the first list is still on its way", async () => {
    let answer!: (r: ConversationSummary) => void;
    holdNext = new Promise((resolve) => (answer = resolve));
    const opening = openInbox();
    await waitFor(() => expect(listReads).toBe(1));

    row = { ...plain(), watchers: 1 };
    say({ watchers: 1 });
    answer(plain());
    const { link } = await opening;
    await waitFor(() => expect(link()).toHaveTextContent("1 watcher"));
  });

  // The server sends one event per conversation that changed (a terminal
  // signed out with several open, say): one read covers those that came
  // before it, and one more those that came while it was on its way.
  it("reads the list once more, not once per event, for a burst of them", async () => {
    const { link } = await openInbox();
    const before = listReads;
    let answer!: (r: ConversationSummary) => void;
    holdNext = new Promise((resolve) => (answer = resolve));
    for (let i = 0; i < 6; i++) say({ conversation_id: `c${i}`, watchers: 1 });
    expect(listReads).toBe(before + 1);

    row = { ...plain(), watchers: 2 };
    answer({ ...plain(), watchers: 1 });
    await waitFor(() => expect(link()).toHaveTextContent("2 watchers"));
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(listReads).toBe(before + 2);
  });

  // A read that never answers (the network changed while the tab was
  // hidden) must not hold up the one the stream asks for on opening.
  it("starts a new read when the stream opens, whatever is on its way", async () => {
    const { link } = await openInbox();
    holdNext = new Promise(() => {});
    say({ watchers: 1 });
    row = { ...plain(), watchers: 2 };
    await act(() => stream().onopen(new Response("", { status: 200 })));
    await waitFor(() => expect(link()).toHaveTextContent("2 watchers"));
  });

  it("starts the first list over too, when the stream comes back", async () => {
    holdNext = new Promise(() => {});
    const opening = openInbox();
    await waitFor(() => expect(listReads).toBe(1));
    // Opening for the first time leaves it be: it's just slow.
    await act(() => stream().onopen(new Response("", { status: 200 })));
    expect(listReads).toBe(1);

    act(() => void stream().onerror(new Error("dropped")));
    await act(() => stream().onopen(new Response("", { status: 200 })));
    const { link } = await opening;
    expect(link()).toBeVisible();
    expect(listReads).toBe(2);
  });

  it("doesn't read over and over when the first list fails", async () => {
    failing = true;
    let answer!: (r: ConversationSummary) => void;
    holdNext = new Promise((resolve) => (answer = resolve));
    const opening = openInbox().catch(() => undefined);
    await waitFor(() => expect(listReads).toBe(1));
    say({ watchers: 1 });
    answer(plain());
    await act(() => new Promise((r) => setTimeout(r, 100)));
    expect(listReads).toBe(2);
    await opening;
  });

  // The stream doesn't replay what changed while it was down.
  it("reads the list again when the stream opens", async () => {
    const { link } = await openInbox();
    row = { ...plain(), watchers: 2 };
    await act(() => stream().onopen(new Response("", { status: 200 })));
    await waitFor(() => expect(link()).toHaveTextContent("2 watchers"));
  });

  it("keeps the list and its refresh on a server without the stream", async () => {
    const { queryClient, link } = await openInbox();
    await act(() => stream().onopen(new Response("", { status: 404 })));
    expect(stream().signal.aborted).toBe(true);
    expect(localStorage.getItem("loomux.token")).toBe("tok");
    row = { ...plain(), watchers: 1 };
    await act(() => queryClient.refetchQueries({ queryKey: ["conversations"], exact: true }));
    await waitFor(() => expect(link()).toHaveTextContent("1 watcher"));
    expect(sse.opened).toHaveLength(1);
  });
});
