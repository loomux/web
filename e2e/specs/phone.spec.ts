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
