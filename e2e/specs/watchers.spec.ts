import { createHash, randomBytes } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { apiToken, ensureLocalTarget, login, newConversation, send, turnDone } from "./helpers";

// LOOM-275 (TUI W3): watchers (loomux/server LOOM-271's watch holds) show
// next to the holder, alone when nobody drives the task, and as a count in
// a list row. An open conversation follows the stream's task_hold as one
// comes and goes; the inbox, left open, follows the list stream (LOOM-323),
// on an activity row and on a decision card alike (LOOM-324: a conversation
// waiting for a reply is a card, not a row).

// How soon the open inbox shows a change. Followed by the list stream, two
// changes in a row fit well inside one 15 s refresh, so the refresh can't
// have shown both. A server from before the stream answers it 404, and the
// refresh is then all there is.
const LIVE = 5_000;
const REFRESHED = 20_000;

type Conversation = { tasks: { id: string; kind: string; status: string; workspace_id?: string }[]; dispatches?: { status: string }[] };

// A terminal linked the way /link approves one, and what it leaves behind,
// so the test can clean up whatever failed.
class Terminal {
  readonly token = randomBytes(32).toString("base64url");
  readonly label = `e2e-watch-${randomBytes(3).toString("hex")}`;
  sessionId = "";
  holds = new Map<string, string>(); // task id → hold id

  constructor(
    private request: APIRequestContext,
    private webHeaders: Record<string, string>,
  ) {}

  async link() {
    const linked = await this.request.post("/api/v1/sessions", {
      headers: this.webHeaders,
      data: { token_hash: createHash("sha256").update(this.token).digest("hex"), label: this.label, client_kind: "tui" },
    });
    expect(linked.status()).toBe(201);
    this.sessionId = (await linked.json()).id;
  }

  async watch(taskId: string) {
    const takeover = await this.request.post(`/api/v1/tasks/${taskId}/takeover`, {
      headers: { Authorization: `Bearer ${this.token}` },
      data: { mode: "watch", ttl_seconds: 300 },
    });
    expect(takeover.status()).toBe(200);
    const { hold } = await takeover.json();
    expect(hold).toMatchObject({ mode: "watch", client_kind: "tui", client_label: this.label });
    this.holds.set(taskId, hold.id);
  }

  async release(taskId: string) {
    const holdId = this.holds.get(taskId);
    if (!holdId) return;
    const released = await this.request.post(`/api/v1/tasks/${taskId}/release`, {
      headers: { Authorization: `Bearer ${this.token}` },
      data: { hold_id: holdId },
    });
    this.holds.delete(taskId);
    expect(released.status()).toBe(200);
  }

  // Each step is tried even if the one before it throws.
  async cleanup() {
    try {
      for (const taskId of [...this.holds.keys()]) {
        try {
          await this.release(taskId);
        } catch {
          // the session's revoke below ends it anyway
        }
      }
    } finally {
      if (this.sessionId) await this.request.delete(`/api/v1/sessions/${this.sessionId}`, { headers: this.webHeaders });
    }
  }
}

test("a read-only watch shows on the conversation, its list row and its decision card, live", async ({ browser, baseURL, page, request }) => {
  test.setTimeout(180_000);
  await ensureLocalTarget(request);
  await login(page);
  const web = await apiToken(request);
  const webHeaders = { Authorization: `Bearer ${web}` };
  const read = async (id: string): Promise<Conversation> =>
    (await request.get(`/api/v1/conversations/${id}`, { headers: webHeaders })).json();
  const turnOver = (c: Conversation) => (c.dispatches ?? []).every((d) => ["succeeded", "failed", "interrupted"].includes(d.status));

  const terminal = new Terminal(request, webHeaders);
  let workspaceId = "";
  // The inbox, in its own browser context: its own window, so opening it
  // can't hide the conversation (a hidden page closes its stream,
  // src/lib/api.ts onVisibility). A new context doesn't take the project's
  // `use` options: give it the base URL.
  const inboxContext = await browser.newContext({ baseURL });
  try {
    await terminal.link();

    // 1. The inbox row: a running command's conversation is listed as
    // working. Its turn is in flight, so the conversation itself is
    // re-read on a timer; the row is what this part checks.
    await newConversation(page);
    await send(page, "run `sleep 150` on local");
    const commandConversation = new URL(page.url()).pathname.split("/").pop()!;
    let commandTask = "";
    await expect
      .poll(async () => (commandTask = (await read(commandConversation)).tasks.find((t) => t.status === "running")?.id ?? ""), {
        timeout: 30_000,
      })
      .toBeTruthy();

    const inbox = await inboxContext.newPage();
    await login(inbox);
    const listStream = inbox.waitForResponse((r) => new URL(r.url()).pathname === "/api/v1/stream");
    await inbox.goto("/");
    const streamStatus = (await listStream).status();
    expect([200, 404]).toContain(streamStatus);
    const soon = streamStatus === 200 ? LIVE : REFRESHED;
    const row = inbox.getByRole("link", { name: /sleep 150/ });
    await expect(row).toBeVisible();
    await expect(row).not.toContainText("watcher");

    await terminal.watch(commandTask);
    // The open inbox counts it, and says nothing about a holder: nobody
    // drives.
    await expect(row).toContainText("1 watcher", { timeout: soon });
    await expect(row).not.toContainText("Driven from");
    await terminal.release(commandTask);
    await expect(row).not.toContainText("watcher", { timeout: soon });

    // 2. The conversation, from the stream: an agent's task whose turn is
    // over but which stays open (awaiting input). The stand-in agent's reply
    // quotes the message, and a reply that asks the user something keeps its
    // task open (server router.AsksUser). With no turn in flight the
    // conversation isn't re-read on a timer, so only the stream's task_hold
    // can bring the watch onto it, and take it off.
    await page.bringToFront();
    await newConversation(page);
    const name = `e2e_watch_${Date.now()}`;
    await send(page, `provision ${name} on local: which file first?`);
    await expect(page.getByText(/e2e agent reply: .*which file first\?/)).toBeVisible({ timeout: 45_000 });
    await turnDone(page);
    const agentConversation = new URL(page.url()).pathname.split("/").pop()!;
    let agentTask = "";
    await expect
      .poll(
        async () => {
          const c = await read(agentConversation);
          const task = c.tasks.find((t) => t.kind === "agent" && t.status === "awaiting_input");
          agentTask = task?.id ?? "";
          workspaceId = task?.workspace_id ?? "";
          return agentTask !== "" && turnOver(c);
        },
        { timeout: 30_000 },
      )
      .toBe(true);

    // 3. The inbox, for the same task: waiting for a reply, the
    // conversation is a decision card there, not an activity row
    // (LOOM-324). It is listed before the watch, and counts nobody.
    const card = inbox.getByRole("region", { name: /is waiting for your reply/ }).filter({ hasText: name });
    await expect(card).toBeVisible({ timeout: 20_000 });
    await expect(card).not.toContainText("watcher");

    // Read afresh with its stream open, and visible, before anything changes.
    const streamOpen = page.waitForResponse((r) => r.url().includes(`/conversations/${agentConversation}/stream`) && r.ok());
    await page.reload();
    await streamOpen;
    expect(await page.evaluate(() => document.visibilityState)).toBe("visible");

    await terminal.watch(agentTask);
    const watched = page.getByRole("region", { name: `Watched from the terminal on ${terminal.label}` });
    await expect(watched).toBeVisible();
    await expect(watched).toContainText("read-only");
    // The inbox's card counts it too, and names no holder: nobody drives.
    await expect(card).toContainText("1 watcher", { timeout: soon });
    await expect(card).not.toContainText("Driven from");
    await terminal.release(agentTask);
    await expect(watched).toHaveCount(0);
    await expect(card).not.toContainText("watcher", { timeout: soon });
  } finally {
    // Nothing left behind on the shared test server, whatever failed.
    try {
      await terminal.cleanup();
    } finally {
      try {
        if (workspaceId) await request.delete(`/api/v1/workspaces/${workspaceId}`, { headers: webHeaders });
      } finally {
        await inboxContext.close();
      }
    }
  }
});
