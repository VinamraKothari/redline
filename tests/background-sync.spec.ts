import { expect, test, type Page, type Request } from "@playwright/test";
import { FIXTURE, createProject, signIn } from "./helpers";

/**
 * Background refreshes (src/lib/realtime.ts) wait while the workspace tab is
 * out of sight and catch up the moment it is back: a forgotten tab must not
 * keep calling the server all night, and what the reviewer sees when they
 * return is as fresh as before (fresher: the catch-up is immediate).
 *
 * Test users have no Supabase session, so the workspace runs on polling —
 * comments, drawings and copy edits every 4 s, the page index every 10 s
 * with Auto pages on — which makes every round visible as a request here.
 */

const RUN = Date.now().toString(16).split("").reverse().join("");
const SITE = new URL(FIXTURE).origin;
const IFRAME = 'iframe[title="Page under review"]';

/** Requests the workspace's sync makes (not the page's own, not the proxy's). */
const isSync = (r: Request) => r.method() === "GET" && /\/api\/(reviews\/[^/]+\/(comments|shapes|text-edits)|projects\/[^/]+\/pages)(\?|$)/.test(new URL(r.url()).pathname + "?");

function watch(page: Page) {
  const seen: { at: number; path: string }[] = [];
  page.on("request", (r) => {
    if (isSync(r)) seen.push({ at: Date.now(), path: new URL(r.url()).pathname });
  });
  return seen;
}

/** What the browser reports when another tab is in front / the window is minimised. */
async function setHidden(page: Page, hidden: boolean) {
  await page.evaluate((h) => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (h ? "hidden" : "visible") });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => h });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

test("a hidden workspace stops asking the server, and catches up at once when it is back — a teammate's comment included", async ({ page }) => {
  await signIn(page);
  const project = await createProject(page, `Background ${RUN}`);
  // Auto pages on: the page index is polled too (every 10 s without realtime)
  expect((await page.request.patch(`/api/projects/${project.id}`, { data: { auto_pages: true } })).status()).toBe(200);
  const res = await page.request.post("/api/reviews", { data: { project_id: project.id, url: FIXTURE, viewport: 1440 } });
  expect(res.status(), await res.text()).toBe(200);
  const review = (await res.json()).review as { id: string };

  const seen = watch(page);
  await page.goto(`/r/${review.id}`);
  await expect(page.frameLocator(IFRAME).locator("h1")).toHaveText("Ship better design reviews");

  // in view: rounds keep coming as before
  const t0 = Date.now();
  await page.waitForTimeout(11_000);
  const visibleRounds = seen.filter((s) => s.at >= t0);
  expect(visibleRounds.some((s) => s.path.endsWith("/comments"))).toBe(true);
  expect(visibleRounds.some((s) => s.path.endsWith("/shapes"))).toBe(true);
  expect(visibleRounds.some((s) => s.path.endsWith("/text-edits"))).toBe(true);
  expect(visibleRounds.some((s) => s.path.endsWith("/pages"))).toBe(true);

  // out of sight: a round already under way may finish; after that, nothing for well over two rounds of each
  await setHidden(page, true);
  await page.waitForTimeout(1_500);
  const quietFrom = Date.now();
  // meanwhile a teammate comments (straight through the API, as another tab would)
  const body = `While you were away ${RUN}`;
  const post = await page.request.post(`/api/reviews/${review.id}/comments`, {
    data: { body, viewport_width: 1440, anchor: { selector: "h1", fx: 0.5, fy: 0.5, px: 100, py: 100, region: null, element_label: "h1" } },
  });
  expect(post.status(), await post.text()).toBeLessThan(300);
  await page.waitForTimeout(22_000);
  expect(seen.filter((s) => s.at >= quietFrom)).toEqual([]);
  await expect(page.locator("aside").getByText(body)).toHaveCount(0);

  // back in view: one round right away (not after the next interval), and the teammate's comment shows
  const back = Date.now();
  await setHidden(page, false);
  await expect.poll(() => seen.filter((s) => s.at >= back && s.path.endsWith("/comments")).length, { timeout: 2_500 }).toBeGreaterThan(0);
  await expect.poll(() => seen.filter((s) => s.at >= back && s.path.endsWith("/pages")).length, { timeout: 2_500 }).toBeGreaterThan(0);
  await expect(page.locator("aside").getByText(body)).toBeVisible({ timeout: 3_000 });

  // and the rounds carry on as before
  const again = Date.now();
  await page.waitForTimeout(9_000);
  expect(seen.filter((s) => s.at >= again && s.path.endsWith("/comments")).length).toBeGreaterThanOrEqual(2);
  expect(SITE).toBeTruthy();
});
