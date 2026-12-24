import { describe, expect, it, vi, afterEach } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ProtectedRoute } from "../components/ProtectedRoute";
import { AuthProvider } from "../lib/auth";
import { clearDrafts } from "../lib/draft";
import { ConversationPage, ConversationRoute } from "./ConversationPage";

const stream = vi.hoisted(() => ({
  state: { event: null, dispatchEvent: null, connected: false } as Record<string, unknown>,
}));
vi.mock("../lib/useConversationStream", () => ({
  useConversationStream: () => stream.state,
}));

// fresh: opened from New conversation, so its 404 is expected.
function renderPage(conversationId = "abc123", fresh = false) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(page(queryClient, conversationId, fresh));
}

function page(queryClient: QueryClient, conversationId = "abc123", fresh = false) {
  return (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[{ pathname: `/conversations/${conversationId}`, state: fresh ? { fresh: true } : null }]}>
        <AuthProvider>
          <Routes>
            <Route element={<ProtectedRoute />}>
              <Route path="/conversations/:id" element={<ConversationPage />} />
            </Route>
            <Route path="/login" element={<p>login page</p>} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

// The thread. The header repeats the first message as the title, so
// message text is looked up here.
const log = () => within(screen.getByRole("log", { name: "Messages" }));

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

describe("ConversationPage", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    stream.state = { event: null, dispatchEvent: null, connected: false };
    globalThis.fetch = originalFetch;
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("renders the persisted transcript from history.messages on load", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/conversations/abc123") {
        return jsonResponse({
          conversation_id: "abc123",
          tasks: [],
          messages: [
            { id: "m1", role: "user", content: "hi there", task_id: "t1", created_at: "2026-09-01T00:00:00Z" },
            { id: "m2", role: "assistant", content: "hello back", task_id: "t1", created_at: "2026-09-01T00:00:01Z" },
          ],
        });
      }
      if (url === "/api/v1/workspaces") {
        return jsonResponse({ workspaces: [] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    renderPage();

    expect(await log().findByText("hi there")).toBeInTheDocument();
    expect(await log().findByText("hello back")).toBeInTheDocument();
    expect(screen.queryByText(/LOOM-31/)).not.toBeInTheDocument();
  });

  it("renders a relative timestamp with an absolute tooltip for each persisted message", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    const now = new Date("2026-09-01T00:12:00Z").getTime();
    vi.spyOn(Date, "now").mockReturnValue(now);

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/conversations/abc123") {
        return jsonResponse({
          conversation_id: "abc123",
          tasks: [],
          messages: [
            { id: "m1", role: "user", content: "hi there", task_id: "t1", created_at: "2026-09-01T00:00:00Z" },
            { id: "m2", role: "assistant", content: "hello back", task_id: "t1", created_at: "2026-09-01T00:05:00Z" },
          ],
        });
      }
      if (url === "/api/v1/workspaces") {
        return jsonResponse({ workspaces: [] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    renderPage();

    expect(await screen.findByText("12m ago")).toBeInTheDocument();
    expect(screen.getByText("7m ago")).toBeInTheDocument();

    const timestamps = screen.getAllByText(/\d+m ago$/).map((el) => el.closest("time"));
    expect(timestamps[0]).toHaveAttribute("datetime", "2026-09-01T00:00:00.000Z");
    expect(timestamps[1]).toHaveAttribute("datetime", "2026-09-01T00:05:00.000Z");
  });

  it("shows the latest task's workspace name in the header, falling back to the raw workspace_id", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/conversations/abc123") {
        return jsonResponse({
          conversation_id: "abc123",
          tasks: [
            { id: "t1", workspace_id: "ws-a", kind: "agent", agent_type: "default", status: "running", created_at: "2026-09-01T00:00:00Z", updated_at: "2026-09-01T00:00:00Z" },
          ],
          messages: [],
        });
      }
      if (url === "/api/v1/workspaces") {
        return jsonResponse({
          workspaces: [{ id: "ws-a", name: "Alpha Workspace", target_id: "tgt-a", status: "online" }],
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    renderPage();

    expect(await screen.findByText("workspace: Alpha Workspace")).toBeInTheDocument();
    expect(screen.queryByText(/ws-a/)).not.toBeInTheDocument();
  });

  it("fetches the workspace list again for a workspace it doesn't know, once", async () => {
    // The conversation just provisioned ws-new: the cached list predates it.
    localStorage.setItem("loomux.token", "tok-1");
    let listCalls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/conversations/abc123") {
        return jsonResponse({
          conversation_id: "abc123",
          tasks: [
            { id: "t1", workspace_id: "ws-new", kind: "agent", agent_type: "default", status: "running", created_at: "2026-09-01T00:00:00Z", updated_at: "2026-09-01T00:00:00Z" },
          ],
          messages: [],
        });
      }
      if (url === "/api/v1/workspaces") {
        listCalls++;
        return jsonResponse({
          workspaces: listCalls === 1 ? [] : [{ id: "ws-new", name: "e2e_new", target_id: "tgt-a", status: "active" }],
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    renderPage();

    expect(await screen.findByText("workspace: e2e_new")).toBeInTheDocument();
    expect(listCalls).toBe(2);
  });

  it("renders markdown in message content, with fenced code blocks distinct from surrounding prose", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    const reply = [
      "Here's the fix:",
      "",
      "```python",
      "def add(a, b):",
      "    return a + b",
      "```",
      "",
      "Then call **add(1, 2)**.",
    ].join("\n");

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/conversations/abc123") {
        return jsonResponse({
          conversation_id: "abc123",
          tasks: [],
          messages: [{ id: "m1", role: "assistant", content: reply, task_id: "t1", created_at: "2026-09-01T00:00:00Z" }],
        });
      }
      if (url === "/api/v1/workspaces") {
        return jsonResponse({ workspaces: [] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const { container } = renderPage();

    expect(await screen.findByText("Here's the fix:")).toBeInTheDocument();

    const codeBlock = container.querySelector("pre code");
    expect(codeBlock).not.toBeNull();
    expect(codeBlock?.textContent).toContain("def add(a, b):");
    expect(codeBlock?.className).toContain("language-python");

    // Bold prose renders as a <strong> element, not literal `**` markers.
    expect(container.querySelector("strong")?.textContent).toBe("add(1, 2)");
    expect(container.textContent).not.toContain("**");
  });

  it("shows an empty-state message with no stale LOOM-31 reference when there is no transcript", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/conversations/abc123") {
        return jsonResponse({ conversation_id: "abc123", tasks: [], messages: [] });
      }
      if (url === "/api/v1/workspaces") {
        return jsonResponse({ workspaces: [] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    renderPage();

    expect(await screen.findByText("Start the conversation")).toBeInTheDocument();
    expect(screen.queryByText(/LOOM-31/)).not.toBeInTheDocument();
    expect(screen.queryByText(/isn't available yet/)).not.toBeInTheDocument();
  });

  it("optimistically shows a sent message and reply, then reconciles with the refetched transcript without duplicating them", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    const user = userEvent.setup();

    let getCalls = 0;
    let resolveDispatch: (value: Response) => void = () => {};
    const dispatchPromise = new Promise<Response>((resolve) => {
      resolveDispatch = resolve;
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url === "/api/v1/conversations/abc123" && method === "GET") {
        getCalls += 1;
        const messages =
          getCalls === 1
            ? [{ id: "m1", role: "user", content: "hi there", task_id: "t1", created_at: "2026-09-01T00:00:00Z" }]
            : [
                { id: "m1", role: "user", content: "hi there", task_id: "t1", created_at: "2026-09-01T00:00:00Z" },
                { id: "m2", role: "user", content: "what's up", task_id: "t2", created_at: "2026-09-01T00:01:00Z" },
                { id: "m3", role: "assistant", content: "not much", task_id: "t2", created_at: "2026-09-01T00:01:01Z" },
              ];
        return jsonResponse({ conversation_id: "abc123", tasks: [], messages });
      }

      if (url === "/api/v1/dispatch" && method === "POST") {
        return dispatchPromise;
      }

      if (url === "/api/v1/workspaces") {
        return jsonResponse({ workspaces: [] });
      }

      throw new Error(`unexpected fetch: ${method} ${url}`);
    });

    renderPage();

    expect(await log().findByText("hi there")).toBeInTheDocument();

    await user.type(screen.getByPlaceholderText(/message the agent fleet/i), "what's up");
    await user.click(screen.getByRole("button", { name: /send/i }));

    expect(await log().findByText("what's up")).toBeInTheDocument();

    resolveDispatch(jsonResponse({ reply: "not much" }));

    expect(await log().findByText("not much")).toBeInTheDocument();

    await waitFor(() => expect(getCalls).toBeGreaterThanOrEqual(2));

    await waitFor(() => {
      expect(screen.getAllByText("what's up")).toHaveLength(1);
      expect(screen.getAllByText("not much")).toHaveLength(1);
    });
  });

  // A restart ends the stream on a "running" event; the job is then marked
  // interrupted, which only a fetch of the history sees. That fresher word
  // must win over the stale event, or the turn looks running forever.
  it("shows a followed turn as interrupted when the history says so, over a stale running stream event", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    const user = userEvent.setup();
    stream.state = {
      event: null,
      dispatchEvent: { dispatch_id: "d1", status: "running", updated_at: "2026-10-05T09:05:00Z" },
      connected: true,
    };
    let sent = false;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/v1/conversations/abc123" && method === "GET") {
        if (!sent) return jsonResponse({ conversation_id: "abc123", tasks: [], messages: [] });
        return jsonResponse({
          conversation_id: "abc123",
          tasks: [],
          messages: [
            { id: "m1", role: "user", content: "run it", dispatch_id: "d1", created_at: "2026-10-05T09:04:59Z" },
          ],
          dispatches: [
            {
              dispatch_id: "d1",
              conversation_id: "abc123",
              status: "interrupted",
              error_class: "interrupted",
              created_at: "2026-10-05T09:04:59Z",
              finished_at: "2026-10-05T09:06:43Z",
            },
          ],
        });
      }
      if (url === "/api/v1/dispatch" && method === "POST") {
        sent = true;
        return jsonResponse(
          { dispatch_id: "d1", conversation_id: "abc123", status: "queued", created_at: "2026-10-05T09:04:59Z" },
          202,
        );
      }
      if (url === "/api/v1/workspaces") {
        return jsonResponse({ workspaces: [] });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    });

    renderPage();
    const input = screen.getByPlaceholderText(/message the agent fleet/i);
    await waitFor(() => expect(input).not.toBeDisabled());
    await user.type(input, "run it");
    await user.click(screen.getByRole("button", { name: /send/i }));

    expect(await screen.findByText(/interrupted when Loomux restarted/i)).toBeInTheDocument();
    await waitFor(() => expect(input).not.toBeDisabled());
  });

  // Whatever the stream said while it was down is lost: on coming back,
  // the page reads the conversation again.
  it("refetches the conversation when the stream reconnects", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    let gets = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/conversations/abc123") {
        gets += 1;
        return jsonResponse({ conversation_id: "abc123", tasks: [], messages: [] });
      }
      if (url === "/api/v1/workspaces") {
        return jsonResponse({ workspaces: [] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    const { rerender } = render(page(queryClient));
    await waitFor(() => expect(gets).toBe(1));

    stream.state = { event: null, dispatchEvent: null, connected: true };
    rerender(page(queryClient));
    await waitFor(() => expect(gets).toBe(2));
  });

  // LOOM-123: an offer awaiting a yes is a card under the reply that made
  // it; Approve sends "yes" naming the offer, and once answered the card
  // says how.
  function offerHistory(status: string, statusReason?: string) {
    return {
      conversation_id: "abc123",
      tasks: [],
      messages: [
        { id: "m1", role: "user", content: "how much disk is free on devbox?", dispatch_id: "d1", created_at: "2026-10-05T09:00:00Z" },
        { id: "m2", role: "assistant", content: "I'd run this on devbox:\n\n    df -h", dispatch_id: "d1", created_at: "2026-10-05T09:00:01Z" },
      ],
      dispatches: [{ dispatch_id: "d1", conversation_id: "abc123", status: "succeeded", created_at: "2026-10-05T09:00:00Z" }],
      confirmations: [
        {
          id: "conf-1",
          dispatch_id: "d1",
          kind: "run_command",
          target_name: "devbox",
          command: "df -h",
          status,
          ...(statusReason ? { status_reason: statusReason } : {}),
          created_at: "2026-10-05T09:00:01Z",
          // Still open: the card goes inert at expires_at.
          expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
        },
      ],
    };
  }

  for (const [label, answer] of [
    ["Approve", "yes"],
    ["Deny", "no"],
  ] as const) {
    it(`answers an offer from its card: ${label}`, async () => {
      localStorage.setItem("loomux.token", "tok-1");
      const user = userEvent.setup();
      let body: Record<string, unknown> | null = null;
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/v1/conversations/abc123" && method === "GET") {
          return jsonResponse(offerHistory(body ? (answer === "yes" ? "approved" : "denied") : "pending"));
        }
        if (url === "/api/v1/dispatch" && method === "POST") {
          body = JSON.parse(String(init?.body));
          return jsonResponse({ dispatch_id: "d2", conversation_id: "abc123", status: "succeeded", created_at: "2026-10-05T09:01:00Z" }, 202);
        }
        if (url === "/api/v1/workspaces") return jsonResponse({ workspaces: [] });
        throw new Error(`unexpected fetch: ${method} ${url}`);
      });

      renderPage();
      const card = await screen.findByRole("region", { name: "Confirmation" });
      expect(card).toHaveTextContent("Run this command on devbox?");
      expect(card).toHaveTextContent("df -h");

      await user.click(screen.getByRole("button", { name: label }));
      await waitFor(() => expect(body).toEqual({ conversation_id: "abc123", message: answer, confirmation_id: "conf-1" }));
      expect(await screen.findByRole("status")).toHaveTextContent(answer === "yes" ? "Approved" : "Denied");
      expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    });
  }

  it("shows an expired offer without buttons", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/conversations/abc123") return jsonResponse(offerHistory("expired"));
      if (url === "/api/v1/workspaces") return jsonResponse({ workspaces: [] });
      throw new Error(`unexpected fetch: ${url}`);
    });
    renderPage();
    expect(await screen.findByRole("status")).toHaveTextContent(/Expired: nothing was run/);
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
  });

  // LOOM-216: a yes refused afterwards is denied with the reason, which
  // the card shows; a plain no keeps saying nothing was run.
  for (const [reason, want] of [
    ["a target named builds was registered meanwhile.", "Denied: a target named builds was registered meanwhile."],
    [undefined, "Denied: nothing was run"],
  ] as const) {
    it(`shows a denied offer ${reason ? "with its reason" : "without a reason"}`, async () => {
      localStorage.setItem("loomux.token", "tok-1");
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/v1/conversations/abc123") return jsonResponse(offerHistory("denied", reason));
        if (url === "/api/v1/workspaces") return jsonResponse({ workspaces: [] });
        throw new Error(`unexpected fetch: ${url}`);
      });
      renderPage();
      expect(await screen.findByRole("status")).toHaveTextContent(want);
      expect(screen.queryByRole("button", { name: "Deny" })).not.toBeInTheDocument();
    });
  }

  // LOOM-247: an answered machine offer keeps its plan and says how it
  // ended, with the server's reason when a yes was refused.
  for (const [status, reason, want] of [
    ["approved", undefined, "Approved"],
    ["denied", "a target named builds was registered meanwhile.", "Denied: a target named builds was registered meanwhile."],
  ] as const) {
    it(`shows an answered machine offer: ${status}`, async () => {
      localStorage.setItem("loomux.token", "tok-1");
      const history = offerHistory(status, reason);
      Object.assign(history.confirmations[0], {
        kind: "create_target",
        target_name: "builds",
        command: "plugin docker; size small: 1 CPU, 1Gi memory, 5Gi disk; keeps its data; egress internet",
      });
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/v1/conversations/abc123") return jsonResponse(history);
        if (url === "/api/v1/workspaces") return jsonResponse({ workspaces: [] });
        throw new Error(`unexpected fetch: ${url}`);
      });
      renderPage();
      expect(await screen.findByRole("status")).toHaveTextContent(want);
      const card = screen.getByRole("region", { name: "Confirmation" });
      expect(card).toHaveTextContent("Create the machine builds?");
      expect(within(card).getAllByRole("definition").map((d) => d.textContent)).toEqual([
        "docker",
        "small: 1 CPU, 1Gi memory, 5Gi disk",
        "Kept: its files survive stop, start and recreate",
        "internet",
      ]);
      expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
    });
  }

  // LOOM-130: a new message (or the progress card) brings the view to the
  // end of the conversation instead of leaving it where it was.
  it("scrolls to the newest message", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/conversations/abc123") {
        return jsonResponse({
          conversation_id: "abc123",
          tasks: [],
          messages: [
            { id: "m1", role: "user", content: "hi", created_at: "2026-10-05T09:00:00Z" },
            { id: "m2", role: "assistant", content: "hello", created_at: "2026-10-05T09:00:01Z" },
          ],
        });
      }
      if (url === "/api/v1/workspaces") return jsonResponse({ workspaces: [] });
      throw new Error(`unexpected fetch: ${url}`);
    });
    renderPage();
    expect(await log().findByText("hello")).toBeInTheDocument();
    await waitFor(() => expect(scrolled).toHaveBeenCalled());
  });

  it("keeps the composer open while a message sends, but never sends a second one over it", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    const user = userEvent.setup();

    let dispatchCalls = 0;
    let getCalls = 0;
    let resolveDispatch: (value: Response) => void = () => {};
    const dispatchPromise = new Promise<Response>((resolve) => {
      resolveDispatch = resolve;
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url === "/api/v1/conversations/abc123" && method === "GET") {
        getCalls += 1;
        const messages =
          getCalls === 1
            ? []
            : [
                { id: "m1", role: "user", content: "first message", task_id: "t1", created_at: "2026-09-01T00:00:00Z" },
                { id: "m2", role: "assistant", content: "ack", task_id: "t1", created_at: "2026-09-01T00:00:01Z" },
              ];
        return jsonResponse({ conversation_id: "abc123", tasks: [], messages });
      }

      if (url === "/api/v1/dispatch" && method === "POST") {
        dispatchCalls += 1;
        return dispatchPromise;
      }

      if (url === "/api/v1/workspaces") {
        return jsonResponse({ workspaces: [] });
      }

      throw new Error(`unexpected fetch: ${method} ${url}`);
    });

    renderPage();

    const input = screen.getByPlaceholderText(/message the agent fleet/i);
    await waitFor(() => expect(input).not.toBeDisabled());

    await user.type(input, "first message");
    await user.click(screen.getByRole("button", { name: /send/i }));

    expect(await log().findByText("first message")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sending…" })).toBeDisabled();

    // The next message can be written while the first is on its way
    // (principles 6), but Enter doesn't send it over the first.
    expect(input).not.toBeDisabled();
    await user.type(input, "second message");
    await user.keyboard("{Enter}");

    expect(dispatchCalls).toBe(1);
    expect(log().queryByText("second message")).not.toBeInTheDocument();
    expect(input).toHaveValue("second message");

    resolveDispatch(jsonResponse({ reply: "ack" }));

    expect(await log().findByText("ack")).toBeInTheDocument();
    await waitFor(() => expect(dispatchCalls).toBe(1));
  });

  // LOOM-87: the router is told which workspace the conversation is in, so a
  // follow-up ("yes, go ahead") is routed back to it.
  async function sendAndCaptureDispatchBody(tasks: unknown[]): Promise<Record<string, unknown>> {
    localStorage.setItem("loomux.token", "tok-1");
    const user = userEvent.setup();
    let body: Record<string, unknown> | null = null;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/v1/conversations/abc123" && method === "GET") {
        return jsonResponse({ conversation_id: "abc123", tasks, messages: [] });
      }
      if (url === "/api/v1/dispatch" && method === "POST") {
        body = JSON.parse(String(init?.body));
        return jsonResponse({ reply: "ok" });
      }
      if (url === "/api/v1/workspaces") {
        return jsonResponse({ workspaces: [] });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    });

    renderPage();
    await waitFor(() => expect(screen.getByPlaceholderText(/message the agent fleet/i)).not.toBeDisabled());
    await user.type(screen.getByPlaceholderText(/message the agent fleet/i), "yes, go ahead");
    await user.click(screen.getByRole("button", { name: /send/i }));
    await waitFor(() => expect(body).not.toBeNull());
    return body!;
  }

  it("sends the conversation's current workspace as workspace_hint", async () => {
    const task = (id: string, workspace: string, updated: string) => ({
      id, workspace_id: workspace, kind: "agent", agent_type: "claude-code", status: "awaiting_input",
      created_at: updated, updated_at: updated,
    });
    const body = await sendAndCaptureDispatchBody([
      task("t1", "ws-old", "2026-09-01T00:00:00Z"),
      task("t2", "ws-current", "2026-09-01T00:05:00Z"),
    ]);
    expect(body).toEqual({ conversation_id: "abc123", message: "yes, go ahead", workspace_hint: "ws-current" });
  });

  it("sends no workspace_hint when the conversation has no workspace yet", async () => {
    const body = await sendAndCaptureDispatchBody([]);
    expect(body).toEqual({ conversation_id: "abc123", message: "yes, go ahead" });
  });

  // Replays the 2026-10-04 live session (LOOM-87 follow-up): a brand-new
  // conversation (its first fetch 404s), a direct answer, a proposed command,
  // "yes" (which runs it as a command task in the target's shell workspace),
  // more commands, then an agent turn. The hint is the workspace the router
  // can route to — an agent task's — never a command task's shell workspace,
  // which the router is never offered.
  it("hints the latest agent task's workspace, never a command task's shell workspace", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    const user = userEvent.setup();
    const bodies: Record<string, unknown>[] = [];
    const task = (id: string, workspace: string, kind: string, at: string) => ({
      id, workspace_id: workspace, kind, agent_type: kind === "agent" ? "claude-code" : "", status: "completed",
      created_at: at, updated_at: at,
    });
    const cmdTask = task("t-cmd", "ws-shell-devbox", "command", "2026-10-04T15:05:05Z");
    const agentTask = task("t-agent", "ws-project", "agent", "2026-10-04T15:07:07Z");
    const cmdAfter = task("t-cmd2", "ws-shell-devbox", "command", "2026-10-04T15:09:00Z");
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/v1/conversations/abc123" && method === "GET") {
        if (bodies.length === 0) return jsonResponse({ error: "no such conversation" }, 404);
        const tasks = [cmdTask, agentTask, cmdAfter].slice(0, Math.max(0, bodies.length - 2));
        return jsonResponse({ conversation_id: "abc123", tasks, messages: [] });
      }
      if (url === "/api/v1/dispatch" && method === "POST") {
        bodies.push(JSON.parse(String(init?.body)));
        return jsonResponse({ reply: `reply ${bodies.length}` });
      }
      if (url === "/api/v1/workspaces") {
        return jsonResponse({ workspaces: [] });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    });

    renderPage("abc123", true);
    const box = () => screen.getByPlaceholderText(/message the agent fleet/i);
    const messages = ["hi", "check disk on devbox", "yes", "now start claude in my project", "and memory?", "yes, go ahead"];
    for (const [i, text] of messages.entries()) {
      await waitFor(() => expect(box()).not.toBeDisabled());
      await user.type(box(), text);
      await user.click(screen.getByRole("button", { name: /send/i }));
      await waitFor(() => expect(bodies).toHaveLength(i + 1));
      await waitFor(() => expect(box()).not.toBeDisabled());
    }
    // Tasks seen before each send: none, none, none, [cmd], [cmd, agent], [cmd, agent, cmd].
    expect(bodies.map((b) => b.workspace_hint)).toEqual([undefined, undefined, undefined, undefined, "ws-project", "ws-project"]);
  });

  it("gives the text back and drops the optimistic message when dispatch fails (LOOM-149)", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    const user = userEvent.setup();

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url === "/api/v1/conversations/abc123" && method === "GET") {
        return jsonResponse({ conversation_id: "abc123", tasks: [], messages: [] });
      }

      if (url === "/api/v1/dispatch" && method === "POST") {
        return jsonResponse({ error: "dispatch failed" }, 500);
      }

      if (url === "/api/v1/workspaces") {
        return jsonResponse({ workspaces: [] });
      }

      throw new Error(`unexpected fetch: ${method} ${url}`);
    });

    renderPage();

    await waitFor(() => expect(screen.getByPlaceholderText(/message the agent fleet/i)).not.toBeDisabled());

    await user.type(screen.getByPlaceholderText(/message the agent fleet/i), "hello?");
    await user.click(screen.getByRole("button", { name: /send/i }));

    expect(await screen.findByText(/wasn't sent: dispatch failed/i)).toBeInTheDocument();
    expect(log().queryByText("hello?")).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(/message the agent fleet/i)).toHaveValue("hello?");
  });

  it("uses a multiline composer where Shift+Enter inserts a newline and Enter sends", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    const user = userEvent.setup();

    let dispatchCalls = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (url === "/api/v1/conversations/abc123" && method === "GET") {
        return jsonResponse({ conversation_id: "abc123", tasks: [], messages: [] });
      }

      if (url === "/api/v1/dispatch" && method === "POST") {
        dispatchCalls += 1;
        return jsonResponse({ reply: "ack" });
      }

      throw new Error(`unexpected fetch: ${method} ${url}`);
    });

    renderPage();

    const composer = await screen.findByPlaceholderText(/message the agent fleet/i);
    expect(composer.tagName.toLowerCase()).toBe("textarea");

    await user.type(composer, "line one");
    await user.keyboard("{Shift>}{Enter}{/Shift}");

    expect(composer).toHaveValue("line one\n");
    expect(dispatchCalls).toBe(0);

    await user.keyboard("{Enter}");

    await waitFor(() => expect(dispatchCalls).toBe(1));
    await waitFor(() => expect(composer).toHaveValue(""));
  });

  // LOOM-97: a needs_attention task's prompt is shown as a card whose
  // buttons answer it with an ordinary chat message.
  async function answerFromCard(click: (user: ReturnType<typeof userEvent.setup>) => Promise<void>) {
    localStorage.setItem("loomux.token", "tok-1");
    const user = userEvent.setup();
    const bodies: Record<string, unknown>[] = [];
    const task = {
      id: "t1", workspace_id: "ws-1", kind: "agent", agent_type: "claude-code", status: "needs_attention",
      created_at: "2026-10-04T18:00:00Z", updated_at: "2026-10-04T18:00:00Z",
      attention: {
        kind: "permission", title: "Bash command", detail: "rm -rf build", question: "Do you want to proceed?",
        options: [{ label: "Yes" }, { label: "Yes, and don't ask again" }, { label: "No" }], selected: 0,
      },
    };
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "/api/v1/conversations/abc123" && method === "GET") {
        return jsonResponse({ conversation_id: "abc123", tasks: [task], messages: [] });
      }
      if (url === "/api/v1/dispatch" && method === "POST") {
        bodies.push(JSON.parse(String(init?.body)));
        return jsonResponse({ reply: "done" });
      }
      if (url === "/api/v1/workspaces") return jsonResponse({ workspaces: [] });
      if (url.startsWith("/api/v1/tasks/")) return jsonResponse({ error: "nope" }, 404);
      throw new Error(`unexpected fetch: ${method} ${url}`);
    });
    renderPage();
    expect(await screen.findByRole("region", { name: "claude-code needs your approval" })).toBeInTheDocument();
    expect(screen.getByText("rm -rf build")).toBeInTheDocument();
    await click(user);
    await waitFor(() => expect(bodies).toHaveLength(1));
    return bodies[0];
  }

  it("approves a prompt from its card", async () => {
    const body = await answerFromCard((user) => user.click(screen.getByRole("button", { name: "Approve" })));
    expect(body.message).toBe("approve");
  });

  it("picks a prompt's option by number from its card", async () => {
    const body = await answerFromCard((user) => user.click(screen.getByRole("button", { name: /^3\s*No$/ })));
    expect(body.message).toBe("3");
  });

  it("replies to a prompt in words from its card", async () => {
    const body = await answerFromCard(async (user) => {
      await user.type(screen.getByLabelText(/reply to the agent/i), "use make clean");
      await user.click(screen.getByRole("button", { name: "Reply" }));
    });
    expect(body.message).toBe("use make clean");
  });

  // LOOM-173: the server reads the next message as the answer to a prompt
  // any agent here is stopped at, before anything else. So that prompt is
  // the card at the end, never another task's reply box, and it isn't
  // offered again while the answer's turn runs.
  function promptServer(conv: { tasks: unknown[]; dispatches?: unknown[] }) {
    localStorage.setItem("loomux.token", "tok-1");
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/conversations/abc123") return jsonResponse({ conversation_id: "abc123", messages: [], ...conv });
      if (url === "/api/v1/workspaces") return jsonResponse({ workspaces: [] });
      if (url.startsWith("/api/v1/tasks/")) return jsonResponse({ error: "nope" }, 404);
      if (url.endsWith("/events")) return jsonResponse({ events: [] });
      if (url === "/api/v1/targets") return jsonResponse({ targets: [] });
      throw new Error(`unexpected fetch: ${url}`);
    });
  }
  const stopped = {
    id: "t1", workspace_id: "ws-1", kind: "agent", agent_type: "claude-code", status: "needs_attention",
    created_at: "2026-10-04T18:00:00Z", updated_at: "2026-10-04T18:00:00Z",
    attention: { kind: "permission", title: "Bash command", detail: "rm -rf build", selected: 0 },
  };

  it("shows the prompt an agent is stopped at, not a later task's reply box", async () => {
    promptServer({
      tasks: [
        stopped,
        {
          id: "t2", workspace_id: "ws-2", kind: "agent", agent_type: "codex", status: "awaiting_input",
          created_at: "2026-10-04T18:01:00Z", updated_at: "2026-10-04T18:01:00Z",
        },
      ],
    });
    renderPage();
    expect(await screen.findByRole("region", { name: "claude-code needs your approval" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "codex is waiting for your reply" })).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Type your reply…")).not.toBeInTheDocument();
  });

  it("doesn't offer a prompt again while the turn answering it runs", async () => {
    promptServer({
      tasks: [stopped],
      dispatches: [{ dispatch_id: "d2", conversation_id: "abc123", status: "running", created_at: "2026-10-04T18:02:00Z" }],
    });
    renderPage();
    expect(await screen.findByRole("region", { name: /turn in progress/i })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "claude-code needs your approval" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
  });

  // Moving from one conversation to another starts clean: the first
  // one's draft doesn't follow.
  it("starts clean on another conversation", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/v1\/conversations\/[ab]$/.test(url)) return jsonResponse({ error: "no such conversation" }, 404);
      if (url === "/api/v1/workspaces") return jsonResponse({ workspaces: [] });
      if (url === "/api/v1/targets") return jsonResponse({ targets: [] });
      throw new Error(`unexpected fetch: ${url}`);
    });
    function GoToB() {
      const navigate = useNavigate();
      return <button onClick={() => navigate("/conversations/b", { state: { fresh: true } })}>Go to b</button>;
    }
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={[{ pathname: "/conversations/a", state: { fresh: true } }]}>
          <AuthProvider>
            <GoToB />
            <Routes>
              <Route path="/conversations/:id" element={<ConversationRoute />} />
            </Routes>
          </AuthProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const composer = await screen.findByPlaceholderText(/message the agent fleet/i);
    await user.type(composer, "half-written for a");
    await user.click(screen.getByRole("button", { name: "Go to b" }));
    await waitFor(() => expect(screen.getByPlaceholderText(/message the agent fleet/i)).toHaveValue(""));
  });

  it("focuses the composer when a conversation opens", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/conversations/abc123") return jsonResponse({ error: "no such conversation" }, 404);
      if (url === "/api/v1/workspaces") return jsonResponse({ workspaces: [] });
      throw new Error(`unexpected fetch: ${url}`);
    });
    renderPage();
    const composer = await screen.findByPlaceholderText(/message the agent fleet/i);
    await waitFor(() => expect(composer).toHaveFocus());
  });

  // Weave's turn rail: each turn's steps from the audit trail, and a link
  // from Today (?turn=) that opens the conversation at that turn.
  it("shows each turn's steps, and opens at the turn a link names", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.id);
    };
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/v1/conversations/abc123") {
        return jsonResponse({
          conversation_id: "abc123",
          tasks: [],
          messages: [
            { id: "m1", role: "user", content: "add rate limiting", dispatch_id: "d1", created_at: "2026-10-08T09:00:00Z" },
            { id: "m2", role: "assistant", content: "done", dispatch_id: "d1", created_at: "2026-10-08T09:05:00Z" },
          ],
          dispatches: [{ dispatch_id: "d1", conversation_id: "abc123", status: "succeeded", created_at: "2026-10-08T09:00:00Z" }],
        });
      }
      if (url === "/api/v1/conversations/abc123/events") {
        return jsonResponse({
          conversation_id: "abc123",
          events: [
            { id: "e1", dispatch_id: "d1", kind: "decision", target_id: "t-atlas", created_at: "2026-10-08T09:00:01Z", duration_ms: 0 },
            { id: "e2", dispatch_id: "d1", kind: "agent_turn", workspace_id: "ws-1", created_at: "2026-10-08T09:05:00Z", duration_ms: 252_000 },
          ],
        });
      }
      if (url === "/api/v1/targets") return jsonResponse({ targets: [{ id: "t-atlas", name: "atlas" }] });
      if (url === "/api/v1/workspaces") return jsonResponse({ workspaces: [{ id: "ws-1", name: "ledger-api", target_id: "t-atlas", status: "active" }] });
      throw new Error(`unexpected fetch: ${url}`);
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/conversations/abc123?turn=d1"]}>
          <AuthProvider>
            <Routes>
              <Route path="/conversations/:id" element={<ConversationPage />} />
            </Routes>
          </AuthProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const steps = await screen.findByRole("list", { name: "Turn steps" });
    expect(steps).toHaveTextContent("Routed to atlas");
    expect(steps).toHaveTextContent("Agent turn, 4m 12s");
    await waitFor(() => expect(scrolled).toContain("turn-d1"));
  });

  // LOOM-175: an id that doesn't exist isn't a new conversation.
  it("says a conversation that doesn't exist wasn't found", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    globalThis.fetch = vi.fn(async () => jsonResponse({ error: "no such conversation" }, 404)) as typeof fetch;
    renderPage("no-such-id");
    expect(await screen.findByRole("heading", { level: 1, name: "Conversation not found" })).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/message the agent fleet/i)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to the inbox" })).toHaveAttribute("href", "/");
  });

  it("opens a new conversation from New conversation even though it has no history yet", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith("/workspaces") ? jsonResponse({ workspaces: [] }) : jsonResponse({ error: "no such conversation" }, 404),
    ) as typeof fetch;
    renderPage("brand-new", true);
    expect(await screen.findByText("Start the conversation")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "New conversation" })).toBeInTheDocument();
  });

  describe("the draft", () => {
    const serveEmpty = () => {
      localStorage.setItem("loomux.token", "tok-1");
      globalThis.fetch = vi.fn(async () => jsonResponse({ conversation_id: "abc123", tasks: [], messages: [], dispatches: [], targets: [], workspaces: [], events: [] })) as typeof fetch;
    };

    it("is still there after a reload, in its own conversation only", async () => {
      serveEmpty();
      const first = renderPage();
      await userEvent.type(await screen.findByLabelText("Message the agent fleet"), "half a thought");
      first.unmount();

      const other = renderPage("other");
      expect(await screen.findByLabelText("Message the agent fleet")).toHaveValue("");
      other.unmount();

      renderPage();
      expect(await screen.findByLabelText("Message the agent fleet")).toHaveValue("half a thought");
    });

    // After the login that follows, the address no longer says "new"
    // (state.fresh), and the server has never heard of the conversation.
    it("shows a new conversation's first message again, not \"Conversation not found\"", async () => {
      localStorage.setItem("loomux.token", "tok-1");
      sessionStorage.setItem("loomux.draft.abc123", "my first message");
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) =>
        String(input).includes("/conversations/") ? jsonResponse({ error: "no such conversation" }, 404) : jsonResponse({ targets: [], workspaces: [], events: [] }),
      ) as typeof fetch;
      renderPage();
      const composer = await screen.findByLabelText("Message the agent fleet");
      expect(composer).toHaveValue("my first message");
      await waitFor(() => expect(screen.queryByText("Loading the conversation…")).not.toBeInTheDocument());
      await userEvent.clear(composer);
      expect(screen.queryByText("Conversation not found")).not.toBeInTheDocument();
    });

    // The send clears the box first, so only what's saved can bring it back.
    it("keeps the message when the session turns out to have ended as it's sent", async () => {
      localStorage.setItem("loomux.token", "tok-1");
      globalThis.fetch = vi.fn(async (input: RequestInfo | URL) =>
        String(input).endsWith("/dispatch")
          ? jsonResponse({ error: "session expired" }, 401)
          : jsonResponse({ conversation_id: "abc123", tasks: [], messages: [], dispatches: [], targets: [], workspaces: [], events: [] }),
      ) as typeof fetch;
      renderPage();
      await userEvent.type(await screen.findByLabelText("Message the agent fleet"), "do it");
      await userEvent.click(screen.getByRole("button", { name: "Send" }));
      expect(await screen.findByText("login page")).toBeInTheDocument();
      await waitFor(() => expect(sessionStorage.getItem("loomux.draft.abc123")).toBe("do it"));
    });

    it("isn't put back by a send that fails after logging out", async () => {
      localStorage.setItem("loomux.token", "tok-1");
      let fail!: (e: Error) => void;
      globalThis.fetch = vi.fn((input: RequestInfo | URL) =>
        String(input).endsWith("/dispatch")
          ? new Promise<Response>((_, reject) => (fail = reject))
          : Promise.resolve(jsonResponse({ conversation_id: "abc123", tasks: [], messages: [], dispatches: [], targets: [], workspaces: [], events: [] })),
      ) as typeof fetch;
      const page = renderPage();
      await userEvent.type(await screen.findByLabelText("Message the agent fleet"), "do it");
      await userEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(fail).toBeDefined());
      page.unmount();
      clearDrafts(); // what logging out does
      await act(async () => fail(new TypeError("Failed to fetch")));
      expect(Object.keys(sessionStorage).filter((k) => k.startsWith("loomux.draft."))).toEqual([]);
    });

    it("is gone once it's sent", async () => {
      serveEmpty();
      const first = renderPage();
      await userEvent.type(await screen.findByLabelText("Message the agent fleet"), "do it");
      await userEvent.click(screen.getByRole("button", { name: "Send" }));
      await waitFor(() => expect(screen.getByLabelText("Message the agent fleet")).toHaveValue(""));
      first.unmount();
      renderPage();
      expect(await screen.findByLabelText("Message the agent fleet")).toHaveValue("");
    });
  });

  it("shows the message you send even if you had scrolled up", async () => {
    localStorage.setItem("loomux.token", "tok-1");
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/dispatch")) return new Promise<Response>(() => {});
      return jsonResponse({ conversation_id: "abc123", tasks: [], messages: [{ id: "m1", role: "user", content: "earlier", task_id: "", created_at: new Date().toISOString() }], dispatches: [], targets: [], workspaces: [], events: [] });
    }) as typeof fetch;
    renderPage();
    await log().findByText("earlier");
    const scroller = screen.getByRole("log", { name: "Messages" }).parentElement!;
    Object.defineProperties(scroller, { scrollHeight: { value: 5000 }, clientHeight: { value: 600 } });
    fireEvent.scroll(scroller, { target: { scrollTop: 0 } });
    const intoView = vi.fn();
    Element.prototype.scrollIntoView = intoView;
    try {
      await userEvent.type(screen.getByLabelText("Message the agent fleet"), "my newest message");
      await userEvent.click(screen.getByRole("button", { name: "Send" }));
      await log().findByText("my newest message");
      expect(intoView).toHaveBeenCalled();
    } finally {
      delete (Element.prototype as Partial<Element>).scrollIntoView;
    }
  });
});
