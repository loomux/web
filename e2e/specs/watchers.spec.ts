import { createHash, randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { apiToken, ensureLocalTarget, login, newConversation, send, turnDone } from "./helpers";

// LOOM-275 (TUI W3): watchers (loomux/server LOOM-271's watch holds) show
// next to the holder, alone when nobody drives the task, and as a count in
// a list row. An open conversation follows the stream's task_hold as one
// comes and goes; the inbox, left open, follows its list's refresh.
test("a read-only watch shows on the conversation and in its list row, live", async ({ browser, baseURL, page, request }) => {
  test.setTimeout(150_000);
  await ensureLocalTarget(request);
  await login(page);
  await newConversation(page);
  // An agent's task whose turn is over (awaiting input): it can be watched,
  // and with no turn in flight the conversation isn't re-read on a timer,
  // so only the stream's task_hold can bring the watch onto it.
  const name = `e2e_watch_${Date.now()}`;
  await send(page, `provision ${name} on local: look around`);
  await expect(page.getByText(/e2e agent reply: .*look around/)).toBeVisible({ timeout: 45_000 });
  await turnDone(page);
  const conversationId = new URL(page.url()).pathname.split("/").pop()!;

  const web = await apiToken(request);
  const webHeaders = { Authorization: `Bearer ${web}` };
  const terminal = randomBytes(32).toString("base64url");
  const label = `e2e-watch-${randomBytes(3).toString("hex")}`;
  let taskId = "";
  let workspaceId = "";
  let sessionId = "";
  let holdId = "";
  // The inbox, in its own browser context: its own window, so opening it
  // can't hide the conversation (a hidden page closes its stream,
  // src/lib/api.ts onVisibility).
  // A new context doesn't take the project's `use` options: give it the base URL.
  const inboxContext = await browser.newContext({ baseURL });
  try {
    await expect
      .poll(
        async () => {
          const res = await request.get(`/api/v1/conversations/${conversationId}`, { headers: webHeaders });
          const body = await res.json();
          const task = body.tasks.find((t: { kind: string; status: string }) => t.kind === "agent" && t.status === "awaiting_input");
          taskId = task?.id ?? "";
          workspaceId = task?.workspace_id ?? "";
          const turnOver = (body.dispatches ?? []).every((d: { status: string }) =>
            ["succeeded", "failed", "interrupted"].includes(d.status),
          );
          return taskId !== "" && turnOver;
        },
        { timeout: 30_000 },
      )
      .toBe(true);

    const inbox = await inboxContext.newPage();
    await login(inbox);
    await inbox.goto("/");
    const row = inbox.getByRole("link", { name: new RegExp(name) });
    await expect(row).toBeVisible();
    await expect(row).not.toContainText("watcher");

    // The conversation, read afresh with its stream open, and visible,
    // before anything changes.
    await page.bringToFront();
    const streamOpen = page.waitForResponse((r) => r.url().includes(`/conversations/${conversationId}/stream`) && r.ok());
    await page.reload();
    await streamOpen;
    expect(await page.evaluate(() => document.visibilityState)).toBe("visible");

    // A terminal, linked the way /link approves one, takes a read-only watch.
    const linked = await request.post("/api/v1/sessions", {
      headers: webHeaders,
      data: { token_hash: createHash("sha256").update(terminal).digest("hex"), label, client_kind: "tui" },
    });
    expect(linked.status()).toBe(201);
    sessionId = (await linked.json()).id;
    const takeover = await request.post(`/api/v1/tasks/${taskId}/takeover`, {
      headers: { Authorization: `Bearer ${terminal}` },
      data: { mode: "watch", ttl_seconds: 300 },
    });
    expect(takeover.status()).toBe(200);
    const { hold } = await takeover.json();
    holdId = hold.id;
    expect(hold).toMatchObject({ mode: "watch", client_kind: "tui", client_label: label });

    // The open conversation names the watcher, from the task_hold event.
    const watched = page.getByRole("region", { name: `Watched from the terminal on ${label}` });
    await expect(watched).toBeVisible();
    await expect(watched).toContainText("read-only");

    // The open inbox counts it on its next refresh (15 s), and says
    // nothing about a holder: nobody drives.
    await expect(row).toContainText("1 watcher", { timeout: 20_000 });
    await expect(row).not.toContainText("Driven from");

    // Giving the watch back takes it off both, without a reload.
    const released = await request.post(`/api/v1/tasks/${taskId}/release`, {
      headers: { Authorization: `Bearer ${terminal}` },
      data: { hold_id: holdId },
    });
    expect(released.status()).toBe(200);
    holdId = "";
    await expect(watched).toHaveCount(0);
    await expect(row).not.toContainText("watcher", { timeout: 20_000 });
  } finally {
    // Nothing left behind on the shared test server, whatever failed: each
    // step is tried even if the one before it throws.
    try {
      if (holdId) {
        await request.post(`/api/v1/tasks/${taskId}/release`, {
          headers: { Authorization: `Bearer ${terminal}` },
          data: { hold_id: holdId },
        });
      }
    } finally {
      try {
        if (sessionId) await request.delete(`/api/v1/sessions/${sessionId}`, { headers: webHeaders });
      } finally {
        try {
          if (workspaceId) await request.delete(`/api/v1/workspaces/${workspaceId}`, { headers: webHeaders });
        } finally {
          await inboxContext.close();
        }
      }
    }
  }
});
