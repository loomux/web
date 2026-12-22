import { expect, test } from "@playwright/test";
import { apiToken, ensureLocalTarget, login, newConversation, send, turnDone } from "./helpers";

// LOOM-322: what waited on the user stays on Today once it's answered,
// from the server's own record of it.

test("a question waits on Today, and stays there as answered", async ({ page, request }) => {
  test.setTimeout(150_000);
  const headers = { Authorization: `Bearer ${await apiToken(request)}` };
  const range = new URLSearchParams({ from: new Date(Date.now() - 3_600_000).toISOString(), to: new Date().toISOString() });
  const probe = await request.get(`/api/v1/waits?${range}`, { headers });
  test.skip([404, 501].includes(probe.status()), "this server doesn't record waits");
  expect(probe.status()).toBe(200);

  await ensureLocalTarget(request);
  await login(page);
  await newConversation(page);
  const conversation = page.url();
  const id = new URL(conversation).pathname.split("/").pop()!;
  const name = `e2e_waits_${Date.now()}`;
  // The stand-in agent's reply quotes the message, and a reply that asks
  // something keeps its task waiting on the user.
  await send(page, `provision ${name} on local: which file first?`);
  await expect(page.getByText(/e2e agent reply: .*which file first\?/)).toBeVisible({ timeout: 45_000 });
  await turnDone(page);

  await page.goto("/today");
  const weave = page.getByRole("group", { name: /the day's work/i });
  const mark = (label: RegExp) => weave.getByRole("link", { name: label }).filter({ has: page.locator("path") });
  const open = mark(new RegExp(`^\\d.* Waiting for your reply, ${name} on local\\.`));
  const ended = mark(new RegExp(`^waited .*: Waiting for your reply, answered, ${name} on local\\.`));
  await expect(open).toHaveCount(1);
  await expect(ended).toHaveCount(0);
  const waiting = async () => Number(/^(\d+) waiting on you/.exec((await page.getByText(/^\d+ waiting on you/).textContent()) ?? "")?.[1]);
  const before = await waiting();
  expect(before).toBeGreaterThan(0);

  await page.goto(conversation);
  await send(page, `in ${name}: the first one`);
  await expect(page.getByText(/e2e agent reply: .*the first one/)).toBeVisible({ timeout: 45_000 });
  await turnDone(page);

  await page.goto("/today");
  await expect(ended).toHaveCount(1);
  await expect(open).toHaveCount(0);
  await expect.poll(waiting).toBe(before - 1);

  // The server's own record of it, and the page says its times.
  const from = new Date(Date.now() - 3_600_000).toISOString();
  const { waits } = await (await request.get(`/api/v1/waits?${new URLSearchParams({ from, to: new Date().toISOString() })}`, { headers })).json();
  const mine = waits.filter((w: { conversation_id: string }) => w.conversation_id === id);
  expect(mine).toHaveLength(1);
  expect(mine[0]).toMatchObject({ kind: "awaiting", close_reason: "answered" });
  expect(Date.parse(mine[0].closed_at)).toBeGreaterThan(Date.parse(mine[0].opened_at));
  const [opened, closed] = await page.evaluate(
    (times) => times.map((t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })),
    [mine[0].opened_at, mine[0].closed_at],
  );
  await expect(ended).toHaveAccessibleName(new RegExp(`^waited ${opened} to ${closed}: `));
});
