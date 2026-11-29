import { expect, test, type Page } from "@playwright/test";
import { FIXTURE, createProject, signIn } from "./helpers";

const TINY = FIXTURE.replace(/site\.html$/, "tiny.html");
const IFRAME = 'iframe[title="Page under review"]';

/**
 * A small (or cached) page can finish loading — the iframe's load event,
 * where the host marks the frame ready — before the bridge's first message
 * ("a new document is starting") arrives. That late hello must not reset the
 * frame to "not ready" for good: the review stayed on "Loading localhost…"
 * and ⇧F said the page hadn't loaded.
 */
async function becomesReady(page: Page) {
  await expect(page.frameLocator(IFRAME).locator("p")).toHaveText("Tiny page.");
  // the stuck state is permanent: give a late hello time to arrive, then the cover must be gone
  await page.waitForTimeout(700);
  await expect(page.getByText(/^Loading \S+…$/)).toHaveCount(0, { timeout: 5_000 });
}

test("a tiny page always becomes ready, however it is (re)loaded", async ({ page }) => {
  await signIn(page);
  const project = await createProject(page, "Tiny pages");
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) {
    const res = await page.request.post("/api/reviews", { data: { project_id: project.id, url: TINY, viewport: 1440 } });
    expect(res.ok()).toBeTruthy();
    ids.push(((await res.json()) as { review: { id: string } }).review.id);
  }
  for (let i = 0; i < 15; i++) {
    const id = ids[i % ids.length];
    if (i % 3 === 0) await page.goto(`/r/${id}`);
    else if (i % 3 === 1) await page.reload();
    else {
      // Redline's own reload (R) of the frame
      await page.locator("body").click({ position: { x: 5, y: 300 } });
      await page.keyboard.press("r");
    }
    await becomesReady(page);
  }
});
