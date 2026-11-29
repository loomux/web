import { createHash, randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { apiToken, ensureLocalTarget, login, newConversation, send } from "./helpers";

// LOOM-275 (TUI W3): watchers (loomux/server LOOM-271's watch holds) show
// next to the holder, alone when nobody drives the task, and as a count in
// a list row. An open conversation follows the stream's task_hold as one
// comes and goes; the inbox, left open, follows its list's refresh.
test("a read-only watch shows on the conversation and in its list row, live", async ({ page, request }) => {
  test.setTimeout(120_000);
  await ensureLocalTarget(request);
  await login(page);
  await newConversation(page);
  // A command still running: a task that could be held can also be watched.
  await send(page, "run `sleep 120` on local");
  const conversationId = new URL(page.url()).pathname.split("/").pop()!;

  const web = await apiToken(request);
  const webHeaders = { Authorization: `Bearer ${web}` };
  // The command task is running and the turn that started it is over: with
  // no turn in flight the conversation isn't re-read on a timer, so only
  // the stream's task_hold can bring the watch onto it.
  let taskId = "";
  await expect
    .poll(
      async () => {
        const res = await request.get(`/api/v1/conversations/${conversationId}`, { headers: webHeaders });
        const body = await res.json();
        taskId = body.tasks.find((t: { status: string }) => t.status === "running")?.id ?? "";
        const turnOver = (body.dispatches ?? []).every((d: { status: string }) =>
          ["succeeded", "failed", "interrupted"].includes(d.status),
        );
        return taskId !== "" && turnOver;
      },
      { timeout: 30_000 },
    )
    .toBe(true);

  // The conversation, read afresh with its stream open before anything
  // changes.
  const streamOpen = page.waitForResponse((r) => r.url().includes(`/conversations/${conversationId}/stream`) && r.ok());
  await page.reload();
  await streamOpen;

  // The inbox, open beside it for the whole test, the way a second screen
  // would be. The conversation keeps its stream while another page is in
  // front (openWhenHidden, src/lib/api.ts), and isn't brought back to the
  // front afterwards, so no focus refetch can stand in for task_hold.
  const inbox = await page.context().newPage();
  await inbox.goto("/");
  const row = inbox.getByRole("link", { name: /sleep 120/ });
  await expect(row).toBeVisible();
  await expect(row).not.toContainText("watcher");

  // A terminal, linked the way /link approves one, takes a read-only watch.
  const terminal = randomBytes(32).toString("base64url");
  const label = `e2e-watch-${randomBytes(3).toString("hex")}`;
  const watched = page.getByRole("region", { name: `Watched from the terminal on ${label}` });
  let sessionId = "";
  let holdId = "";
  try {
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
        await inbox.close();
      }
    }
  }
});
