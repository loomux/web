import { expect, test, type Page } from "@playwright/test";
import { ensureLocalTarget, login, newConversation, send, turnDone } from "./helpers";

// What a phone meets in its first week. Layout only a browser can measure:
// nothing wider than the screen, and the composer always above the bottom bar.
const PHONE = { width: 360, height: 740 };
const link = `https://build.example.net/jobs/garden/${"report".repeat(14)}.html`;

test.beforeEach(async ({ page, request }) => {
  await ensureLocalTarget(request);
  await login(page); // waits for the sidebar's Log out, so before the phone's size
  await page.setViewportSize(PHONE);
});

// Words drawn past the right edge of the window, and the page's own width.
const tooWide = (page: Page) =>
  page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const out: string[] = [];
    if (document.documentElement.scrollWidth > width) out.push(`the page is ${document.documentElement.scrollWidth} wide`);
    const walker = document.createTreeWalker(document.querySelector("main")!, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const parent = walker.currentNode.parentElement!;
      // These scroll sideways, or end in "…", on purpose.
      if (parent.closest("pre, table, code[aria-label], .sr-only, .truncate")) continue;
      const range = document.createRange();
      range.selectNodeContents(walker.currentNode);
      const right = Math.max(0, ...[...range.getClientRects()].map((r) => r.right));
      if (right > width + 1) out.push(`${parent.tagName.toLowerCase()} reaches ${Math.round(right)}: ${walker.currentNode.textContent!.slice(0, 30)}`);
    }
    return out;
  });

const scrollsBy = (page: Page) => page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);

test("a long link wraps in the conversation, the Inbox and Today", async ({ page }) => {
  await newConversation(page);
  await send(page, `answer: ${link}`);
  await expect(page.getByText(/e2e answer:/).last()).toBeVisible();
  await turnDone(page);
  expect.soft(await tooWide(page), "conversation").toEqual([]);
  for (const path of ["/", "/today"]) {
    await page.goto(path);
    await expect(page.getByText(/reportreport/).filter({ visible: true }).first()).toBeVisible();
    expect.soft(await tooWide(page), path).toEqual([]);
  }
});

test("a long conversation scrolls inside its own list, never the page under it", async ({ page }) => {
  await newConversation(page);
  for (const n of ["one", "two", "three"]) {
    await send(page, `answer: ${n} ${"The gardener waters the beans. ".repeat(14)}`);
    await expect(page.getByText(`e2e answer: ${n}`)).toBeVisible();
    await turnDone(page);
  }
  expect(await scrollsBy(page)).toBe(0);
});

test("the composer stays above the bottom bar while the phone is offline", async ({ page, context }) => {
  await newConversation(page);
  await context.setOffline(true);
  await expect(page.getByText(/You're offline/)).toBeVisible();
  const composer = (await page.getByPlaceholder("Message the agent fleet…").boundingBox())!;
  const bar = (await page.getByRole("navigation", { name: "Main" }).boundingBox())!;
  expect(composer.y + composer.height).toBeLessThanOrEqual(bar.y);
  expect(await scrollsBy(page)).toBe(0);
  await context.setOffline(false);
});

test("an agent's sign-in, with its commands, fits the screen", async ({ page }) => {
  // The stand-in claude is always signed in, so the sign-in is made up here.
  const agent = {
    agent_type: "claude-code",
    available: true,
    version: "2.1.99",
    auth_status: "logged_out",
    checked_at: new Date().toISOString(),
    auth: { state: "logged_out" },
  };
  const session = {
    tmux_session: "loomux-signin-claude-code",
    started_at: new Date().toISOString(),
    attach_command: "tmux -L loomux attach -t loomux-signin-claude-code",
    capture_command: "tmux -L loomux capture-pane -p -J -S - -t loomux-signin-claude-code",
    login_url: `https://claude.ai/oauth/authorize?code=true&client_id=made-up&state=${"x".repeat(60)}`,
  };
  await page.route("**/api/v1/targets/*/probe", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), agents: [agent] } });
  });
  await page.route("**/api/v1/targets/*/agents/*/sign-in", (route) =>
    route.fulfill({ json: { agent: { ...agent, auth: { ...agent.auth, sign_in: session } }, opened: true, reused: false } }),
  );
  await page.goto("/machines");
  await page.getByRole("link", { name: "Settings and checks" }).first().click();
  await page.getByRole("button", { name: "Check agents and health" }).click();
  await page.getByRole("button", { name: /^Sign in claude/ }).click();
  await expect(page.getByRole("group", { name: /Signing in/ })).toBeVisible();
  expect(await tooWide(page)).toEqual([]);
});

test("the register form fits with the text size doubled", async ({ page }) => {
  await page.goto("/machines/new");
  await page.addStyleTag({ content: "html { font-size: 200% }" });
  await expect(page.getByRole("button", { name: "Register machine" })).toBeVisible();
  expect(await tooWide(page)).toEqual([]);
});

test("the daily screens fit with the text size doubled, and Today's cards stay readable", async ({ page }) => {
  await newConversation(page);
  await send(page, "answer: water the beans");
  await turnDone(page);
  for (const path of ["/", "/today", "/machines", "/vault"]) {
    await page.goto(path);
    await page.addStyleTag({ content: "html { font-size: 200% }" });
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    if (path === "/today") {
      // Beside its time, a card had room for one letter a line.
      const card = page.getByRole("listitem").getByRole("link").filter({ hasText: "water the beans", visible: true }).first();
      await expect(card).toBeVisible();
      expect.soft((await card.boundingBox())!.width, "a card on Today").toBeGreaterThan(150);
    }
    expect.soft(await tooWide(page), path).toEqual([]);
  }
});

test("Send can be reached with large text on a short screen", async ({ page }) => {
  await newConversation(page);
  await send(page, "answer: water the beans");
  await turnDone(page);
  await page.setViewportSize({ width: 390, height: 400 });
  await page.addStyleTag({ content: "html { font-size: 200% }" });
  await page.getByPlaceholder("Message the agent fleet…").fill("one\ntwo\nthree");
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  // The bottom bar lay over it, with nothing left to scroll.
  const button = (await page.getByRole("button", { name: "Send", exact: true }).boundingBox())!;
  const bar = (await page.getByRole("navigation", { name: "Main" }).boundingBox())!;
  expect(button.y + button.height).toBeLessThanOrEqual(bar.y);
});
