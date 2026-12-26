import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider } from "../lib/auth";
import { InboxPage } from "./InboxPage";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const iso = (offset: number) => new Date(Date.now() + offset).toISOString();

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

const conversations = [
  { conversation_id: "restart", workspace_id: "w-infra", status: "completed", updated_at: iso(-2 * MIN), preview: "Restart the staging ledger deploy" },
  { conversation_id: "changelog", workspace_id: "w-blog", status: "running", updated_at: iso(-3 * MIN), preview: "Draft the October changelog post" },
  { conversation_id: "backup", workspace_id: "", status: "completed", updated_at: iso(-60 * MIN), preview: "Why is the nightly backup job slow?" },
  { conversation_id: "notebook", workspace_id: "w-nb", status: "awaiting_input", updated_at: iso(-2 * DAY), preview: "Clean up old notebook outputs" },
];

function serve() {
  const dispatched: unknown[] = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/v1/conversations") return jsonResponse({ conversations });
    if (url === "/api/v1/workspaces") {
      return jsonResponse({
        workspaces: [
          { id: "w-infra", name: "infra-terraform", target_id: "t", status: "idle" },
          { id: "w-blog", name: "blog-rewrite", target_id: "t", status: "active" },
        ],
      });
    }
    if (url === "/api/v1/conversations/restart") {
      return jsonResponse({
        conversation_id: "restart",
        tasks: [],
        messages: [],
        dispatches: [],
        confirmations: [
          {
            id: "o1",
            kind: "run_command",
            command: "kubectl -n staging rollout restart deploy/ledger-api",
            target_name: "kestrel",
            status: "pending",
            created_at: iso(-2 * MIN),
            expires_at: iso(4 * MIN),
          },
        ],
      });
    }
    if (url === "/api/v1/conversations/notebook") {
      return jsonResponse({
        conversation_id: "notebook",
        tasks: [
          { id: "k-nb", workspace_id: "w-nb", kind: "agent", agent_type: "claude-code", status: "awaiting_input", created_at: iso(-3 * DAY), updated_at: iso(-2 * DAY) },
        ],
        messages: [],
        dispatches: [],
        confirmations: [],
      });
    }
    if (url.startsWith("/api/v1/conversations/")) {
      return jsonResponse({ conversation_id: url.split("/").pop(), tasks: [], messages: [], dispatches: [], confirmations: [] });
    }
    if (url === "/api/v1/dispatch") {
      dispatched.push(JSON.parse(String(init?.body)));
      return jsonResponse({ dispatch_id: "d9", status: "queued" }, 202);
    }
    return jsonResponse({ error: "not found" }, 404);
  }) as typeof fetch;
  return dispatched;
}

function renderInbox(path = "/") {
  localStorage.setItem("loomux.token", "tok");
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createMemoryRouter(
    [
      { path: "/", element: <InboxPage /> },
      { path: "/conversations/:id", element: <p>conversation page</p> },
      { path: "/today", element: <p>today page</p> },
    ],
    { initialEntries: [path] },
  );
  render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <RouterProvider router={router} />
      </AuthProvider>
    </QueryClientProvider>,
  );
  return router;
}

describe("InboxPage", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    localStorage.clear();
  });

  it("puts what needs you first, folds what's been waiting a day, and shows activity beside it", async () => {
    serve();
    renderInbox();
    expect(await screen.findByRole("heading", { name: "Inbox" })).toBeInTheDocument();
    const offer = await screen.findByRole("region", { name: "Confirmation" });
    expect(offer).toHaveTextContent("kubectl -n staging rollout restart deploy/ledger-api");
    expect(screen.getByText("Older, still waiting (1)")).toBeInTheDocument();
    expect(screen.getByText("2 things need you.")).toBeInTheDocument();

    const activity = screen.getByRole("complementary", { name: "Activity" });
    const working = within(activity).getByRole("region", { name: "Working" });
    expect(within(working).getByRole("link", { name: /Draft the October changelog post/ })).toHaveTextContent("blog-rewrite");
    const done = within(activity).getByRole("region", { name: "Done today" });
    expect(within(done).getByText("Why is the nightly backup job slow?")).toBeInTheDocument();
  });

  it("says the conversations failed instead of that nothing is running", async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse({ error: "boom" }, 500)) as typeof fetch;
    renderInbox();
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't load your conversations");
    expect(screen.queryByText("Nothing needs you right now.")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Needs you" })).toBeInTheDocument();
    const activity = screen.getByRole("complementary", { name: "Activity" });
    expect(activity).not.toHaveTextContent("Nothing is running.");
    expect(activity).not.toHaveTextContent("Nothing finished in the last day.");
  });

  it("approves from the Inbox and leaves a note of what happened", async () => {
    const dispatched = serve();
    renderInbox();
    const offer = await screen.findByRole("region", { name: "Confirmation" });
    await userEvent.click(within(offer).getByRole("button", { name: "Approve" }));
    expect(dispatched).toEqual([expect.objectContaining({ conversation_id: "restart", message: "yes", confirmation_id: "o1" })]);
    const note = await screen.findByRole("status");
    expect(note).toHaveTextContent("Approved.");
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Approved.")).not.toBeInTheDocument();
  });

  it("snoozes until tomorrow, and can bring it back", async () => {
    serve();
    renderInbox();
    await userEvent.click(await screen.findByText("Older, still waiting (1)"));
    await userEvent.click(screen.getByRole("button", { name: "Snooze until tomorrow" }));
    await waitFor(() => expect(screen.getByText("1 thing needs you.")).toBeInTheDocument());
    expect(screen.queryByText(/Older, still waiting/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "1 snoozed (show)" }));
    await userEvent.click(screen.getByRole("button", { name: "Unsnooze" }));
    await waitFor(() => expect(screen.getByText("2 things need you.")).toBeInTheDocument());
  });

  it("starts a new conversation at a fresh id", async () => {
    serve();
    const router = renderInbox();
    await userEvent.click(await screen.findByRole("button", { name: "New conversation" }));
    expect(router.state.location.pathname).toMatch(/^\/conversations\/[0-9a-f-]{36}$/);
  });

  it("says when everything is answered", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/conversations") return jsonResponse({ conversations: [{ conversation_id: "old", workspace_id: "", status: "completed", updated_at: iso(-3 * DAY), preview: "Long done" }] });
      if (url === "/api/v1/targets") return jsonResponse({ targets: [] });
      return jsonResponse({ workspaces: [] });
    }) as typeof fetch;
    renderInbox();
    expect(await screen.findByText("You're all caught up.")).toBeInTheDocument();
    expect(screen.getByText("Nothing needs you right now.")).toBeInTheDocument();
  });

  // A first start: nothing has happened yet, so "all caught up" would say
  // nothing about what to do. It names the next step instead.
  function firstStart(targets: unknown[]) {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/conversations") return jsonResponse({ conversations: [] });
      if (url === "/api/v1/targets") return jsonResponse({ targets });
      return jsonResponse({ workspaces: [] });
    }) as typeof fetch;
    renderInbox();
  }

  it("sends a new user without a machine to Machines", async () => {
    firstStart([]);
    expect(await screen.findByText("Start with a machine.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to Machines" })).toHaveAttribute("href", "/machines");
    expect(screen.queryByText("You're all caught up.")).not.toBeInTheDocument();
  });

  it("shows a new user with a machine what to ask for", async () => {
    firstStart([
      { id: "t0", name: "half-done", kind: "remote", ready: false, next_step: "pin_host_key" },
      { id: "t1", name: "dev", kind: "local", ready: true, allow_provision: true },
    ]);
    expect(await screen.findByText("Ready for your first conversation.")).toBeInTheDocument();
    expect(screen.getByText(/workspace called hello on dev/)).toBeInTheDocument();
    expect(screen.queryByText("You're all caught up.")).not.toBeInTheDocument();
  });

  it("sends a new user to a machine that isn't usable yet, instead of saying it's ready", async () => {
    firstStart([{ id: "t0", name: "half-done", kind: "remote", ready: false, next_step: "pin_host_key" }]);
    expect(await screen.findByText("Finish setting up half-done.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open half-done" })).toHaveAttribute("href", "/machines/t0");
    expect(screen.queryByText("Ready for your first conversation.")).not.toBeInTheDocument();
  });

  it("doesn't promise a new workspace on a machine that takes none", async () => {
    firstStart([{ id: "t1", name: "dev", kind: "local", ready: true, allow_provision: false }]);
    expect(await screen.findByText("Ready for your first conversation.")).toBeInTheDocument();
    expect(screen.queryByText(/new workspace/)).not.toBeInTheDocument();
    expect(screen.getByText(/On dev, /)).toBeInTheDocument();
  });

  it("doesn't say all caught up while it's still finding out whether there's a machine", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/v1/targets") return new Promise<Response>(() => {});
      return jsonResponse({ conversations: [], workspaces: [] });
    }) as typeof fetch;
    renderInbox();
    expect(await screen.findByText("Nothing needs you right now.")).toBeInTheDocument();
    expect(screen.queryByText("You're all caught up.")).not.toBeInTheDocument();
  });

  it("doesn't say all caught up on a first start when it couldn't load the machines", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) =>
      String(input) === "/api/v1/targets" ? jsonResponse({ error: "boom" }, 500) : jsonResponse({ conversations: [], workspaces: [] }),
    ) as typeof fetch;
    renderInbox();
    expect(await screen.findByText("Nothing needs you right now.")).toBeInTheDocument();
    await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
    expect(screen.queryByText("You're all caught up.")).not.toBeInTheDocument();
  });

  // LOOM-274: a list row names who drives it from a terminal (held_by,
  // loomux/server LOOM-267). A failed task kept for a sign-in stays failed
  // while someone signs it in.
  it("names who drives a conversation in its activity row", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/conversations") {
        return jsonResponse({
          conversations: [
            {
              conversation_id: "signin", workspace_id: "", status: "failed", updated_at: iso(-MIN), preview: "Sign the agent in",
              held_by: { client_kind: "tui", client_label: "laptop", since: iso(-MIN) },
            },
          ],
        });
      }
      if (url.startsWith("/api/v1/conversations/")) return jsonResponse({ conversation_id: "signin", tasks: [], messages: [], dispatches: [], confirmations: [] });
      if (url === "/api/v1/targets") return jsonResponse({ targets: [] });
      return jsonResponse({ workspaces: [] });
    }) as typeof fetch;
    renderInbox();
    const done = await screen.findByRole("region", { name: "Done today" });
    expect(await within(done).findByRole("link", { name: /Sign the agent in/ })).toHaveTextContent("Driven from the terminal on laptop");
  });

  // LOOM-275: a row shows how many watch it read-only (watchers, from
  // loomux/server LOOM-271) beside the holder, or alone when nobody
  // drives it. Nothing is said when nobody watches.
  it("counts watchers in an activity row, with or without a holder", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/conversations") {
        return jsonResponse({
          conversations: [
            { conversation_id: "driven", workspace_id: "", status: "running", updated_at: iso(-MIN), preview: "Driven and watched", held_by: { client_kind: "tui", client_label: "laptop", since: iso(-MIN) }, watchers: 2 },
            { conversation_id: "watched", workspace_id: "", status: "running", updated_at: iso(-2 * MIN), preview: "Only watched", watchers: 1 },
            { conversation_id: "plain", workspace_id: "", status: "running", updated_at: iso(-3 * MIN), preview: "Neither" },
          ],
        });
      }
      if (url.startsWith("/api/v1/conversations/")) return jsonResponse({ conversation_id: url.split("/").pop(), tasks: [], messages: [], dispatches: [], confirmations: [] });
      if (url === "/api/v1/targets") return jsonResponse({ targets: [] });
      return jsonResponse({ workspaces: [] });
    }) as typeof fetch;
    renderInbox();
    const working = await screen.findByRole("region", { name: "Working" });
    const driven = await within(working).findByRole("link", { name: /Driven and watched/ });
    expect(driven).toHaveTextContent("Driven from the terminal on laptop");
    expect(driven).toHaveTextContent("2 watchers");
    const watched = within(working).getByRole("link", { name: /Only watched/ });
    expect(watched).toHaveTextContent("1 watcher");
    expect(watched).not.toHaveTextContent("Driven from");
    const plain = within(working).getByRole("link", { name: /Neither/ });
    expect(plain).not.toHaveTextContent(/watcher/);
  });

  // LOOM-324: an awaiting-input conversation is a decision card, not an
  // activity row; its card counts the watchers the same way.
  it("counts watchers on the decision card of a conversation waiting for a reply", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/conversations") {
        return jsonResponse({
          conversations: [
            { conversation_id: "asks", workspace_id: "", status: "awaiting_input", updated_at: iso(-MIN), preview: "Which file first?", watchers: 1 },
          ],
        });
      }
      if (url === "/api/v1/conversations/asks") {
        return jsonResponse({
          conversation_id: "asks",
          tasks: [{ id: "k1", workspace_id: "w1", kind: "agent", agent_type: "claude-code", status: "awaiting_input", created_at: iso(-2 * MIN), updated_at: iso(-MIN) }],
          messages: [],
          dispatches: [],
          confirmations: [],
        });
      }
      if (url === "/api/v1/targets") return jsonResponse({ targets: [] });
      return jsonResponse({ workspaces: [] });
    }) as typeof fetch;
    renderInbox();
    const card = await screen.findByRole("region", { name: "claude-code is waiting for your reply" });
    expect(card).toHaveTextContent("1 watcher");
    expect(card).not.toHaveTextContent("Driven from");
    expect(screen.getByRole("region", { name: "Working" })).not.toHaveTextContent("Which file first?");
  });

  it("starts a new conversation from the installed app's shortcut", async () => {
    serve();
    const router = renderInbox("/?new=1");
    await waitFor(() => expect(router.state.location.pathname).toMatch(/^\/conversations\/[0-9a-f-]{36}$/));
  });
});
