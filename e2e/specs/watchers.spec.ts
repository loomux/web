import { createHash, randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { apiToken, ensureLocalTarget, login, newConversation, send } from "./helpers";

// LOOM-275 (TUI W3): watchers (loomux/server LOOM-271's watch holds) show
// next to the holder, alone when nobody drives the task, and as a count in
// a list row. The stream keeps the conversation current as one comes and
// goes, without a reload.
test("a read-only watch shows on the conversation and in its list row, live", async ({ page, request }) => {
  await ensureLocalTarget(request);
  await login(page);
  await newConversation(page);
  // A command still running: a task that could be held can also be watched.
  await send(page, "run `sleep 120` on local");
  const conversationId = new URL(page.url()).pathname.split("/").pop()!;

  const web = await apiToken(request);
  const webHeaders = { Authorization: `Bearer ${web}` };
  let taskId = "";
  await expect
    .poll(
      async () => {
        const res = await request.get(`/api/v1/conversations/${conversationId}`, { headers: webHeaders });
        const body = await res.json();
        taskId = body.tasks.find((t: { status: string }) => t.status === "running")?.id ?? "";
        return taskId;
      },
      { timeout: 30_000 },
    )
    .toBeTruthy();

  // A terminal, linked the way /link approves one, takes a read-only watch.
  const terminal = randomBytes(32).toString("base64url");
  const label = `e2e-watch-${randomBytes(3).toString("hex")}`;
  const linked = await request.post("/api/v1/sessions", {
    headers: webHeaders,
    data: { token_hash: createHash("sha256").update(terminal).digest("hex"), label, client_kind: "tui" },
  });
  expect(linked.status()).toBe(201);
  const takeover = await request.post(`/api/v1/tasks/${taskId}/takeover`, {
    headers: { Authorization: `Bearer ${terminal}` },
    data: { mode: "watch", ttl_seconds: 300 },
  });
  expect(takeover.status()).toBe(200);
  const { hold } = await takeover.json();
  expect(hold).toMatchObject({ mode: "watch", client_kind: "tui", client_label: label });

  // The conversation names the watcher, from the task_hold event.
  const watched = page.getByRole("region", { name: `Watched from the terminal on ${label}` });
  await expect(watched).toBeVisible();
  await expect(watched).toContainText("read-only");

  // The inbox row counts it, and says nothing about a holder: nobody drives.
  await page.goto("/");
  const row = page.getByRole("link", { name: /sleep 120/ });
  await expect(row).toContainText("1 watcher");
  await expect(row).not.toContainText("Driven from");

  // Giving the watch back takes it off the screen as the stream reports it.
  await page.goto(`/conversations/${conversationId}`);
  await expect(page.getByRole("region", { name: `Watched from the terminal on ${label}` })).toBeVisible();
  const released = await request.post(`/api/v1/tasks/${taskId}/release`, {
    headers: { Authorization: `Bearer ${terminal}` },
    data: { hold_id: hold.id },
  });
  expect(released.status()).toBe(200);
  await expect(page.getByRole("region", { name: `Watched from the terminal on ${label}` })).toHaveCount(0);
});
