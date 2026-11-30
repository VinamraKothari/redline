import { expect, test, type Page } from "@playwright/test";
import { FIXTURE, createProject, createReview, pointIn, signIn } from "./helpers";

const HOVER = FIXTURE.replace(/site\.html$/, "hover.html");
const TW4 = FIXTURE.replace(/site\.html$/, "tw4-grid.html");
const SITE_PATHS = FIXTURE.replace(/site\.html$/, "site-paths.html");
const ROUTER = FIXTURE.replace(/site\.html$/, "router-push.html");
const REFUSAL = "You've clicked through to another page. Go Back to freeze this one, or use “Review this page” to freeze that one.";
const IFRAME = 'iframe[title="Page under review"]';
const H1 = 'h1[data-testid="headline"]';
/** Tailwind's amber-600, the hovered card's border in tw4-grid.html */
const AMBER = "rgb(217, 119, 6)";

/** The review frame's document, for checks the locators can't make (classes, scroll, attributes). */
function frameEval<T>(page: Page, fn: string): Promise<T> {
  return page.evaluate((src) => {
    const f = document.querySelector<HTMLIFrameElement>('iframe[title="Page under review"]')!;
    return new Function("doc", "win", `return (${src})`)(f.contentDocument, f.contentWindow);
  }, fn) as Promise<T>;
}

const frameSrc = (page: Page) => page.locator(IFRAME).getAttribute("src");

/**
 * Wait until the frame shows the stored copy (`frozen`) or the live page —
 * not just its src, the document itself: right after the src changes the
 * outgoing document (which has the same elements) is still there, and acting
 * on it is what made these tests flaky.
 */
async function onFrame(page: Page, kind: "frozen" | "live") {
  await expect.poll(() => frameSrc(page)).toMatch(kind === "frozen" ? /^\/api\/snapshot\/[a-z0-9]+\?v=.+/ : /^\/api\/proxy\?url=/);
  await expect
    .poll(() =>
      page.evaluate((kind) => {
        const f = document.querySelector<HTMLIFrameElement>('iframe[title="Page under review"]');
        const d = f?.contentDocument;
        const root = d?.documentElement;
        if (!f || !d || !root || d.readyState !== "complete") return false;
        const frozen = root.hasAttribute("data-redline-frozen");
        if (kind === "frozen") return frozen && d.location.pathname + d.location.search === f.getAttribute("src");
        return !frozen && root.hasAttribute("data-redline");
      }, kind),
    )
    .toBe(true);
  // the host has taken the new document in (the loading cover is gone)
  await expect(page.getByText(/^Loading \S+…$/)).toHaveCount(0);
}

async function freeze(page: Page, toast: string | RegExp = /^Frozen/) {
  await page.keyboard.press("Shift+F");
  await expect(page.getByText(toast).first()).toBeVisible({ timeout: 30_000 });
  await onFrame(page, "frozen");
}

async function unfreeze(page: Page) {
  await page.keyboard.press("Shift+F");
  await expect(page.getByText("Back to the live page.").last()).toBeVisible();
  await onFrame(page, "live");
}

async function hover(page: Page, selector: string) {
  const p = await pointIn(page, selector, 0.5, 0.5);
  await page.mouse.move(p.x, p.y);
}

/** Pointer off the page (over the left rail), so only what is baked into a copy still looks hovered. */
const away = (page: Page) => page.mouse.move(20, 500);

const reviewId = (page: Page) => page.url().match(/\/r\/([a-z0-9]+)/)![1];

async function shot(page: Page, name: string) {
  if (process.env.FREEZE_SHOTS) await page.screenshot({ path: `${process.env.FREEZE_SHOTS}/${name}.png` });
}

/** For each card of tw4-grid.html: is its border amber, and is its "Quick Personalize" button showing? */
async function cards(page: Page) {
  const looks = await frameEval<Array<[string, string, string]>>(
    page,
    "Array.from(doc.querySelectorAll('article')).map((a) => [a.id, getComputedStyle(a).borderTopColor, getComputedStyle(a.querySelector('.qp')).opacity])",
  );
  return { amber: looks.filter((l) => l[1] === AMBER).map((l) => l[0]), button: looks.filter((l) => l[2] === "1").map((l) => l[0]) };
}

/**
 * Freezing in place swaps the frame from the live page to the stored copy at
 * /api/snapshot/<id>. The bridge in the outgoing page used to take that swap
 * for the site navigating itself and sent it to the site
 * (`site/api/snapshot/<id>` → "The site returned 404" + "You've left the
 * reviewed page"). And a freeze should keep what the reviewer was hovering.
 */
test("freeze in place (⇧F) while hovering: the frozen copy loads, keeps the hover, and stays the reviewed page", async ({ page }) => {
  const frame = await createReview(page, HOVER);
  await expect(frame.locator("#css-trigger")).toBeVisible();
  await page.keyboard.press("v");

  // hover the CSS menu (no H lock)
  await hover(page, "#css-trigger");
  await expect(frame.locator("#css-panel")).toBeVisible();

  await freeze(page, "Frozen with what you were hovering. Everyone now sees this exact version.");
  await expect(page.getByText("Frozen", { exact: true })).toBeVisible();
  // the capture toast made way for the result
  await expect(page.getByText("Capturing the page…")).toHaveCount(0);
  await shot(page, "freeze-toast");

  // the frame is on Redline's stored copy, not a proxied 404 from the site
  await expect(frame.locator("html[data-redline-error]")).toHaveCount(0);
  await expect(page.getByText(/You've left the reviewed page/)).toHaveCount(0);
  await expect(page.getByText(/The site returned/)).toHaveCount(0);

  // the hover is part of the copy: away from the menu, and after a fresh load, the panel is still open
  await away(page);
  await expect(frame.locator("#css-panel")).toBeVisible();
  // the live page let go of its hover afterwards (nothing locked, no banner)
  await expect(page.getByText(/Hover state locked/)).toHaveCount(0);
  await page.reload();
  await onFrame(page, "frozen");
  const again = page.frameLocator(IFRAME);
  await expect(again.locator("#css-panel")).toBeVisible();
  await expect(again.locator("#js-panel")).toBeHidden();

  // unfreezing goes back to the live page through the proxy, again without leaving the review
  await unfreeze(page);
  await expect(again.locator("#css-trigger")).toBeVisible();
  await expect(page.getByText(/You've left the reviewed page/)).toHaveCount(0);
  // and the live page's menu is closed again
  await away(page);
  await expect(again.locator("#css-panel")).toBeHidden();
});

test("freeze keeps a JS-opened menu and the scroll position; refuses a page you clicked through to", async ({ page }) => {
  const frame = await createReview(page, HOVER);
  await page.keyboard.press("v");
  await hover(page, "#js-trigger");
  await expect(frame.locator("#js-panel")).toBeVisible();
  // the pointer stays on the trigger for the capture; afterwards, away from it, the frozen copy keeps the menu
  await freeze(page);
  await away(page);
  await page.waitForTimeout(400);
  await expect(frame.locator("#js-panel")).toBeVisible();
  await unfreeze(page);
  await expect(frame.locator("#css-trigger")).toBeVisible();

  // scroll halfway down, freeze with the pointer off the page: it opens where you were
  await away(page);
  await frameEval(page, "win.scrollTo(0, 400)");
  await expect.poll(() => frameEval<number>(page, "win.scrollY")).toBeGreaterThan(350);
  await freeze(page, "Frozen. Everyone now sees this exact version.");
  await expect.poll(() => frameEval<number>(page, "win.scrollY")).toBeGreaterThan(350);
  // and back: the live page opens where the frozen copy was scrolled to
  await frameEval(page, "win.scrollTo(0, 600)");
  await expect.poll(() => frameEval<number>(page, "win.scrollY")).toBeGreaterThan(550);
  await unfreeze(page);
  await expect.poll(() => frameEval<number>(page, "win.scrollY")).toBeGreaterThan(550);
  await expect(frame.locator("#css-trigger")).toBeAttached();

  // clicked through to another page: freezing would file it under the wrong address
  // (the bridge reports a followed link to the host with exactly this message)
  const pageFrame = page.frames().find((f) => f !== page.mainFrame())!;
  await pageFrame.evaluate((url) => window.parent.postMessage({ __redline: true, type: "navigate", url }, "*"), FIXTURE);
  await expect(page.getByText(/You've left the reviewed page/)).toBeVisible();
  await expect.poll(() => frameSrc(page)).toContain(encodeURIComponent(FIXTURE));
  await page.keyboard.press("Shift+F");
  const refusal = page.getByText(REFUSAL);
  await expect(refusal).toBeVisible();
  // the toast's own "Review this page" starts a review of that page, like the banner's
  const from = page.url();
  await refusal.locator("..").getByRole("button", { name: "Review this page" }).click();
  await page.waitForURL((u) => /\/r\/[a-z0-9]+/.test(u.toString()) && u.toString() !== from);
  await expect(page.frameLocator(IFRAME).locator(H1)).toHaveText("Ship better design reviews");
  await expect(page.getByText(/You've left the reviewed page/)).toHaveCount(0);
});

/**
 * Tailwind v4 writes hover variants as nested CSS (`.x{&:hover{@media (hover:hover){…}}}`,
 * group-hover as `&:is(:where(.group):hover *)`): the held hover has to walk
 * into nested rules to see them. Also: freezing again right after unfreezing
 * shows the new copy (the snapshot URL is versioned, not served from the
 * cache), and H in a frozen copy never takes away what the copy has baked in.
 */
test("Tailwind v4 grid: freeze, refreeze and H keep exactly the hovered card", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const frame = await createReview(page, TW4);
  await expect(frame.locator("#tw-8")).toBeVisible();
  await page.keyboard.press("v");

  await hover(page, "#tw-3");
  await expect.poll(() => cards(page)).toEqual({ amber: ["tw-3"], button: ["tw-3"] });
  await freeze(page, "Frozen with what you were hovering. Everyone now sees this exact version.");
  await away(page);
  await expect.poll(() => cards(page)).toEqual({ amber: ["tw-3"], button: ["tw-3"] });
  await expect(frame.getByText("Quick Personalize").nth(2)).toBeVisible();
  await shot(page, "tw4-frozen-card-3");

  // unfreeze, hover another card, freeze again within the minute: the frame shows the new copy
  await unfreeze(page);
  await hover(page, "#tw-6");
  await expect.poll(() => cards(page)).toEqual({ amber: ["tw-6"], button: ["tw-6"] });
  await freeze(page, "Frozen with what you were hovering. Everyone now sees this exact version.");
  await away(page);
  await expect.poll(() => cards(page)).toEqual({ amber: ["tw-6"], button: ["tw-6"] });
  await shot(page, "tw4-refreeze-card-6");

  // H and H again on another card of the frozen copy: card 6 stays as the copy has it
  await hover(page, "#tw-2");
  await page.keyboard.press("h");
  await expect(page.getByText(/Hover state locked/)).toBeVisible();
  await away(page);
  await expect.poll(() => cards(page)).toEqual({ amber: ["tw-2", "tw-6"], button: ["tw-2", "tw-6"] });
  await page.keyboard.press("h");
  await expect(page.getByText(/Hover state locked/)).toHaveCount(0);
  await expect.poll(() => cards(page)).toEqual({ amber: ["tw-6"], button: ["tw-6"] });

  // H on the live page holds the nested hover rules too
  await unfreeze(page);
  await hover(page, "#tw-3");
  await page.keyboard.press("h");
  await expect(page.getByText(/Hover state locked/)).toBeVisible();
  await away(page);
  await expect.poll(() => cards(page)).toEqual({ amber: ["tw-3"], button: ["tw-3"] });
  // … and a freeze with it says what it kept
  await freeze(page, "Frozen with what you were hovering. Everyone now sees this exact version.");
  await expect.poll(() => cards(page)).toEqual({ amber: ["tw-3"], button: ["tw-3"] });
  expect(errors.filter((e) => /scrollWidth|documentElement/.test(e))).toEqual([]);
});

/**
 * Copy edits stay in Redline: the frozen copy is the site's own copy. The
 * held hover marks the hovered element inside the edited heading, which must
 * not make the edit look like the site's own change and get baked in.
 */
test("a freeze with the pointer (or the H lock) on an edited heading stores the site's own copy", async ({ page }) => {
  const frame = await createReview(page);
  const id = reviewId(page);
  const put = await page.request.put(`/api/reviews/${id}/text-edits`, {
    data: { selector: H1, label: "the heading", before_html: "Ship better design reviews", after_html: "Ship <b>great</b> design reviews", viewport_width: 1440 },
  });
  expect(put.status(), await put.text()).toBe(200);
  await page.reload();
  const bold = frame.locator(`${H1} strong, ${H1} b`);
  await expect(bold).toHaveText("great");
  await page.keyboard.press("v");
  const stored = async () => (await page.request.get(`/api/snapshot/${id}`)).text();

  await hover(page, `${H1} strong, ${H1} b`);
  await freeze(page);
  let snap = await stored();
  expect(snap).toContain("Ship better design reviews");
  expect(snap).not.toContain("great");

  await unfreeze(page);
  await expect(bold).toHaveText("great");
  await hover(page, `${H1} strong, ${H1} b`);
  await page.keyboard.press("h");
  await expect(page.getByText(/Hover state locked/)).toBeVisible();
  await freeze(page);
  snap = await stored();
  expect(snap).toContain("Ship better design reviews");
  expect(snap).not.toContain("great");
  // Redline still shows the edit on top of the frozen copy
  await expect(bold).toHaveText("great");
});

/**
 * Sites move their own address all the time without leaving the page: a
 * router's canonical path or locale prefix on boot (replaceState, or even
 * pushState before anyone touched the page). Those freeze without a word.
 * Only a push to another path after the reviewer used the page (a router
 * link they clicked) asks first — and "Freeze anyway" does.
 */
test("a site's own address changes on boot freeze quietly; after a click-through in the same document, ⇧F asks first", async ({ page }) => {
  await signIn(page);
  const project = await createProject(page, "Addresses");
  const cases: Array<[string, string]> = [
    ["boot-replace.html", "/collections/all"],
    ["boot-push.html", "/collections/all"],
    ["locale.html", "/en/locale.html"],
  ];
  for (const [file, moved] of cases) {
    const res = await page.request.post("/api/reviews", { data: { project_id: project.id, url: FIXTURE.replace(/site\.html$/, file), viewport: 1440 } });
    const id = ((await res.json()) as { review: { id: string } }).review.id;
    await page.goto(`/r/${id}`);
    await onFrame(page, "live");
    await expect.poll(() => frameEval<string>(page, "win.location.pathname")).toBe(moved);
    await freeze(page, "Frozen. Everyone now sees this exact version.");
    await expect(page.getByText(/address changed/)).toHaveCount(0);
  }

  // a product the reviewer clicked, opened by the site's router (pushState): ask, then freeze anyway
  await createReview(page, ROUTER);
  const frame = page.frameLocator(IFRAME);
  const freezes: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && /\/api\/reviews\/[a-z0-9]+\/freeze$/.test(r.url())) freezes.push(r.url());
  });
  await page.keyboard.press("v");
  await frame.locator("#to-product").click();
  await expect(frame.locator("h1")).toHaveText("Solitaire ring");
  await page.keyboard.press("Shift+F");
  const warning = page.getByText("This page's address changed to /products/42 since it loaded. Freeze it anyway, or press R to reload the reviewed page first.");
  await expect(warning).toBeVisible();
  expect(freezes).toEqual([]);
  await warning.locator("..").getByRole("button", { name: "Freeze anyway" }).click();
  await expect(page.getByText(/^Frozen/).first()).toBeVisible({ timeout: 30_000 });
  await onFrame(page, "frozen");
  await expect(frame.locator("h1")).toHaveText("Solitaire ring");
  expect(freezes).toHaveLength(1);
});

test("a second ⇧F while freezing is ignored", async ({ page }) => {
  await createReview(page);
  const freezes: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "POST" && /\/api\/reviews\/[a-z0-9]+\/freeze$/.test(r.url())) freezes.push(r.url());
  });
  await page.keyboard.press("Shift+F");
  await page.keyboard.press("Shift+F");
  await onFrame(page, "frozen");
  await page.waitForTimeout(1000);
  expect(freezes).toHaveLength(1);
  expect((await (await page.request.get(`/api/reviews/${reviewId(page)}`)).json()).review.mode).toBe("frozen");
});

test("“Review this page” on a page that failed to load starts clean", async ({ page }) => {
  await createReview(page);
  const pageFrame = page.frames().find((f) => f !== page.mainFrame())!;
  const missing = FIXTURE.replace(/site\.html$/, "no-such-page.html");
  await pageFrame.evaluate((url) => window.parent.postMessage({ __redline: true, type: "navigate", url }, "*"), missing);
  await expect(page.getByText(/You've left the reviewed page/)).toBeVisible();
  const from = page.url();
  await page.getByRole("button", { name: "Review this page" }).click();
  await page.waitForURL((u) => /\/r\/[a-z0-9]+/.test(u.toString()) && u.toString() !== from);
  await expect(page.locator(IFRAME)).toBeVisible();
  await page.waitForTimeout(1000);
  await expect(page.getByText(/You've left the reviewed page/)).toHaveCount(0);
  await page.keyboard.press("Shift+F");
  await page.waitForTimeout(500);
  await expect(page.getByText(/You've clicked through to another page/)).toHaveCount(0);
});

test("⇧P keeps the hovered menu in the saved tab", async ({ page }) => {
  const frame = await createReview(page, HOVER);
  await page.keyboard.press("v");
  await hover(page, "#css-trigger");
  await expect(frame.locator("#css-panel")).toBeVisible();
  const from = page.url();
  await page.keyboard.press("Shift+P");
  await expect(page.getByText("Save this state as a tab", { exact: true })).toBeVisible();
  await expect(page.getByText(/the menu or card under the pointer is included automatically/)).toBeVisible();
  await page.getByRole("button", { name: "Save as a tab" }).click();
  await page.waitForURL((u) => /\/r\/[a-z0-9]+/.test(u.toString()) && u.toString() !== from);
  await onFrame(page, "frozen");
  await away(page);
  await expect(page.frameLocator(IFRAME).locator("#css-panel")).toBeVisible();
  await expect(page.frameLocator(IFRAME).locator("#js-panel")).toBeHidden();
});

test("a site's own requests to /api/snapshot/… reach the site", async ({ page }) => {
  const frame = await createReview(page, SITE_PATHS);
  await expect(frame.locator("#stats")).toHaveText("from site");
});
