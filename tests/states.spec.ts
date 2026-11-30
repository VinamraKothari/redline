import { expect, test, type APIRequestContext, type Browser, type FrameLocator, type Page } from "@playwright/test";
import { promises as fs } from "node:fs";
import { FIXTURE, createProject, pointIn, signIn } from "./helpers";

/**
 * Saved states as tabs (docs/auto-pages.md, "Tabs"): ⇧P saves what is on
 * screen as a tab of the page, the strip under the top bar switches between
 * "Page" and its tabs — the live frame kept as it was underneath — and the
 * project page, exports and the API know a tab from a page. On the fixture's
 * /shop/cart-demo: a button opens a cart drawer, a card has a CSS hover.
 */

const RUN = Date.now().toString(16).split("").reverse().join("");
const SITE = new URL(FIXTURE).origin;
const DEMO = `${SITE}/shop/cart-demo`;
const IFRAME = 'iframe[title="Page under review"]';

type Row = { id: string; url: string; title: string; kind: string | null; parent_review_id: string | null; folder_id: string | null; folder_path: string[]; mode: string; matchable: boolean };
type Review = { id: string; title: string; url: string; kind?: string | null; parent_review_id?: string | null; folder_id: string | null; mode: string; snapshot_path: string | null; thumbnail_url?: string | null };

const frameOf = (page: Page): FrameLocator => page.frameLocator(IFRAME);
const reviewId = (page: Page) => page.url().match(/\/r\/([a-z0-9]+)/)![1];
const strip = (page: Page) => page.getByRole("tablist", { name: "Saved states of this page" });
const tab = (page: Page, name: string | RegExp) => strip(page).getByRole("tab", { name: typeof name === "string" ? new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) : name });

async function project(page: Page, name: string, auto = false) {
  const p = await createProject(page, `${name} ${RUN}`);
  if (auto) expect((await page.request.patch(`/api/projects/${p.id}`, { data: { auto_pages: true } })).status()).toBe(200);
  return p;
}

async function addPage(req: APIRequestContext, projectId: string, url = DEMO) {
  const res = await req.post("/api/reviews", { data: { project_id: projectId, url, viewport: 1440 } });
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()).review as Review;
}

/** A tab made straight through the API, as ⇧P makes it. */
async function addTab(req: APIRequestContext, projectId: string, parentId: string, title: string) {
  const html = `<!doctype html><html><head><title>${title}</title></head><body><main><h1>${title}</h1>${"<p>The drawer is open.</p>".repeat(6)}</main></body></html>`;
  const res = await req.post("/api/reviews", { data: { project_id: projectId, url: DEMO, mode: "frozen", title, html, parent_review_id: parentId } });
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()).review as Review;
}

async function addComment(req: APIRequestContext, reviewId: string, body: string) {
  const res = await req.post(`/api/reviews/${reviewId}/comments`, { data: { body, viewport_width: 1440, anchor: { selector: "h1", fx: 0.5, fy: 0.5, px: 200, py: 120 } } });
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()).comment as { id: string };
}

const rows = async (req: APIRequestContext, projectId: string): Promise<Row[]> => (await (await req.get(`/api/projects/${projectId}/pages`)).json()).pages;
const reviewOf = async (req: APIRequestContext, id: string) => (await req.get(`/api/reviews/${id}`)).json() as Promise<{ review: Review; comments: { id: string; body: string }[] }>;

/** Opens the workspace on a page and waits for its document (and the project's pages: until then nothing can be marked up). */
async function open(page: Page, id: string, heading: string | RegExp = "Cart demo") {
  await page.goto(`/r/${id}`);
  await expect(frameOf(page).locator("h1")).toHaveText(heading);
  await expect(page.locator('header [role="switch"][aria-label="Auto pages"]:visible, header [data-testid="auto-pages-state"]').first()).toBeVisible();
}

/** Comment mode, click `selector` in the frame on screen, write, send — and wait until it is saved. */
async function comment(page: Page, selector: string, text: string) {
  await page.keyboard.press("c");
  const pt = await pointIn(page, selector);
  await page.mouse.click(pt.x, pt.y);
  await page.getByPlaceholder(/Leave a comment/).fill(text);
  await page.keyboard.press("Enter");
  await expect(page.locator("aside").getByText(text)).toBeVisible();
}

/** The frame on screen is a saved state's copy (its own snapshot, loaded and bridged). */
async function onSnapshot(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(() => {
        const f = document.querySelector<HTMLIFrameElement>('iframe[title="Page under review"]');
        const d = f?.contentDocument;
        const src = f?.getAttribute("src") ?? "";
        return Boolean(f && /^\/api\/snapshot\//.test(src) && d?.readyState === "complete" && d.location.pathname + d.location.search === src && d.body);
      }),
    )
    .toBe(true);
}

/** Counts the documents the frame loads through the proxy (one per site navigation). */
function countLoads(page: Page) {
  const loads: string[] = [];
  page.on("request", (r) => {
    if (r.resourceType() === "document" && r.url().includes("/api/proxy?url=")) loads.push(decodeURIComponent(r.url().split("url=")[1]));
  });
  return loads;
}

/** Marks the live frame's window and element, to tell later whether "Page" brought back the same document. */
async function probe(page: Page) {
  await page.evaluate(() => {
    const f = document.querySelector<HTMLIFrameElement>('iframe[title="Page under review"]')!;
    (f.contentWindow as unknown as { __probe: string }).__probe = "still-here";
    (window as unknown as { __liveFrame: Element }).__liveFrame = f;
  });
}
const probed = (page: Page) =>
  page.evaluate(() => {
    const f = document.querySelector<HTMLIFrameElement>('iframe[title="Page under review"]');
    return { same: f === (window as unknown as { __liveFrame: Element }).__liveFrame, probe: (f?.contentWindow as unknown as { __probe?: string } | null)?.__probe ?? null };
  });

async function member(browser: Browser, owner: Page, projectId: string, name: string, role: "edit" | "view") {
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  const who = await signIn(p, name);
  expect((await owner.request.post(`/api/projects/${projectId}/members`, { data: { email: who.email, role } })).ok()).toBeTruthy();
  return { ctx, page: p };
}

/** ⇧P, then the dialog's main button; returns the new tab's id once it is on screen. */
async function saveTab(page: Page, name?: string) {
  const from = page.url();
  await page.keyboard.press("Shift+P");
  const dialog = page.getByRole("dialog", { name: "Save this state as a tab" });
  await expect(dialog).toBeVisible();
  if (name) await dialog.getByLabel("State name").fill(name);
  await dialog.getByRole("button", { name: "Save as a tab" }).click();
  await expect(dialog).toHaveCount(0);
  await page.waitForURL((u) => u.toString() !== from && /\/r\/[a-z0-9]+/.test(u.toString()));
  await onSnapshot(page);
  return reviewId(page);
}

test("⇧P with the drawer open saves a tab and opens it; a comment there is the tab's; “Page” brings back the live drawer without a reload", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page, `Cap ${RUN}`);
  const p = await project(page, "Tabs", true);
  const demo = await addPage(page.request, p.id);
  await open(page, demo.id);
  // a page added by hand takes its name from its first load
  await expect.poll(async () => (await reviewOf(page.request, demo.id)).review.title).toBe("Cart demo");
  await page.keyboard.press("v");
  await frameOf(page).locator("#open-cart").click();
  await expect(frameOf(page).locator("#cart")).toBeVisible();
  await probe(page);
  const loads = countLoads(page);
  // no strip while the page has no tabs
  await expect(strip(page)).toHaveCount(0);

  await page.keyboard.press("Shift+P");
  const dialog = page.getByRole("dialog", { name: "Save this state as a tab" });
  await expect(dialog.getByLabel("State name")).toHaveValue("Cart open");
  // the strip shows while a tab is being saved (the dialog hides it from the accessibility tree)
  await expect(page.locator('[role="tablist"][aria-label="Saved states of this page"]')).toBeVisible();
  await dialog.getByRole("button", { name: "Save as a tab" }).click();
  await expect(page.getByText("Saved “Cart open” as a tab of this page.")).toBeVisible();
  await onSnapshot(page);
  const tabId = reviewId(page);
  expect(tabId).not.toBe(demo.id);
  await expect(tab(page, "Cart open")).toHaveAttribute("aria-selected", "true");
  await expect(tab(page, "Page")).toHaveAttribute("aria-selected", "false");
  await expect(frameOf(page).locator("#cart")).toBeVisible();
  await expect(frameOf(page).locator("#cart h2")).toHaveText("Your cart");
  // a review of its own: a frozen tab of the page, in its folder, at the address it was saved on, with its own snapshot
  const t = (await reviewOf(page.request, tabId)).review;
  expect(t).toMatchObject({ kind: "state", parent_review_id: demo.id, mode: "frozen", url: DEMO, title: "Cart open" });
  expect(t.folder_id ?? null).toBe(demo.folder_id ?? null);
  expect(t.snapshot_path).toMatch(new RegExp(`^${tabId}/`));
  // its own preview, as a page gets one
  await expect.poll(async () => (await reviewOf(page.request, tabId)).review.thumbnail_url ?? null, { timeout: 30_000 }).not.toBeNull();
  // the page switcher lists pages only, and names the tab's page
  await expect(page.getByRole("button", { name: "Pages in this project" })).toHaveText("Cart demo");
  await page.getByRole("button", { name: "Pages in this project" }).click();
  await expect(page.getByRole("menuitem", { name: /^Cart demo/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /^Cart open/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

  await comment(page, "#cart h2", "The cart heading is too small.");
  expect((await reviewOf(page.request, tabId)).comments.map((c) => c.body)).toEqual(["The cart heading is too small."]);
  expect((await reviewOf(page.request, demo.id)).comments).toEqual([]);
  // the tab's badge counts it
  await expect(tab(page, "Cart open")).toContainText("1");

  await tab(page, "Page").click();
  await expect(tab(page, "Page")).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => reviewId(page)).toBe(demo.id);
  await expect(frameOf(page).locator("#cart")).toBeVisible();
  expect(await probed(page)).toEqual({ same: true, probe: "still-here" });
  expect(loads).toEqual([]);
  // the markup is the page's again: the tab's pin and thread are gone with the tab
  await expect(page.locator("aside").getByText("The cart heading is too small.")).toHaveCount(0);
  await expect(page.locator("[data-pin]")).toHaveCount(0);
  // and back to the tab: its thread again
  await tab(page, "Cart open").click();
  await onSnapshot(page);
  await expect(page.locator("aside").getByText("The cart heading is too small.")).toBeVisible();
  // Share on a tab: its exports can take the page's other tabs along
  await page.keyboard.press("Shift+S");
  await expect(page.getByRole("dialog", { name: "Share this review" }).getByRole("checkbox", { name: "Include saved states (1) in the Jira CSV and Markdown" })).toBeChecked();
});

test("⇧P keeps the hovered card, named after it; a link in the tab carries on live and leaves the tab", async ({ page }) => {
  await signIn(page, `Hov ${RUN}`);
  const p = await project(page, "Tabs hover");
  const demo = await addPage(page.request, p.id);
  await open(page, demo.id);
  await page.keyboard.press("v");
  const at = await pointIn(page, "#gold-card", 0.5, 0.3);
  await page.mouse.move(at.x, at.y);
  await expect(frameOf(page).locator("#gold-card .quick")).toBeVisible();
  await page.keyboard.press("Shift+P");
  const dialog = page.getByRole("dialog", { name: "Save this state as a tab" });
  await expect(dialog.getByLabel("State name")).toHaveValue("Hover: Gold ring card");
  await dialog.getByRole("button", { name: "Save as a tab" }).click();
  await onSnapshot(page);
  await page.mouse.move(5, 300);
  await expect(tab(page, "Hover: Gold ring card")).toHaveAttribute("aria-selected", "true");
  await expect(frameOf(page).locator("#gold-card .quick")).toBeVisible();

  // a link of the saved copy: the site carries on live, on the page — the tab is left
  await page.keyboard.press("v");
  await frameOf(page).locator("#cart-checkout").evaluate((a) => (a as HTMLAnchorElement).closest(".cart-drawer")?.classList.add("open"));
  await frameOf(page).locator("#cart-checkout").click();
  await expect(frameOf(page).locator("h1")).toHaveText("Shop");
  await expect(page.getByText(/You've left the reviewed page/)).toBeVisible();
  await expect(tab(page, "Page")).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => reviewId(page)).toBe(demo.id);
});

test("⇧P on a page Auto pages hasn't added yet adds the page, then the tab under it", async ({ page }) => {
  await signIn(page, `Pend ${RUN}`);
  const p = await project(page, "Tabs pending", true);
  const home = await addPage(page.request, p.id, `${SITE}/`);
  await open(page, home.id, "Fine jewellery, made to last");
  await page.getByRole("button", { name: "Address" }).click();
  await page.getByRole("textbox", { name: "Go to address" }).fill(DEMO);
  await page.keyboard.press("Enter");
  await expect(frameOf(page).locator("h1")).toHaveText("Cart demo");
  await expect(page.getByTestId("pending-chip")).toBeVisible();
  await page.keyboard.press("v");
  await frameOf(page).locator("#open-cart").click();
  const tabId = await saveTab(page);
  const all = await rows(page.request, p.id);
  const demo = all.find((r) => r.url === DEMO && r.kind === "page")!;
  expect(demo).toBeTruthy();
  expect(demo.folder_path).toEqual(["Shop"]);
  const t = all.find((r) => r.id === tabId)!;
  expect(t).toMatchObject({ kind: "state", parent_review_id: demo.id, folder_id: demo.folder_id });
  await expect(tab(page, "Cart open")).toHaveAttribute("aria-selected", "true");
  await tab(page, "Page").click();
  await expect.poll(() => reviewId(page)).toBe(demo.id);
  await expect(frameOf(page).locator("#cart")).toBeVisible();
});

test("“Save as a separate page instead” makes a page of its own, never adopted as a tab", async ({ page }) => {
  await signIn(page, `Sep ${RUN}`);
  const p = await project(page, "Tabs separate");
  const demo = await addPage(page.request, p.id);
  await open(page, demo.id);
  await page.keyboard.press("v");
  await frameOf(page).locator("#open-cart").click();
  const from = page.url();
  await page.keyboard.press("Shift+P");
  const dialog = page.getByRole("dialog", { name: "Save this state as a tab" });
  await dialog.getByLabel("State name").fill("Cart drawer — own page");
  await dialog.getByRole("button", { name: "Save as a separate page instead" }).click();
  await page.waitForURL((u) => u.toString() !== from);
  await onSnapshot(page);
  const id = reviewId(page);
  await expect(strip(page)).toHaveCount(0);
  await expect(frameOf(page).locator("#cart")).toBeVisible();
  // listing the project twice runs the adoption of saved states from before tabs: this one is a page
  for (let i = 0; i < 2; i++) {
    await page.request.get(`/api/projects/${p.id}`);
    expect((await rows(page.request, p.id)).find((r) => r.id === id)).toMatchObject({ kind: "page", parent_review_id: null, mode: "frozen" });
  }
});

test("Free plan: ⇧P meets the paywall and saves nothing", async ({ page }) => {
  await signIn(page, `Free ${RUN}`);
  await page.request.get("/api/billing/fake-checkout?plan=free");
  const p = await project(page, "Tabs free");
  const demo = await addPage(page.request, p.id);
  await open(page, demo.id);
  await page.keyboard.press("Shift+P");
  await page.getByRole("dialog", { name: "Save this state as a tab" }).getByRole("button", { name: "Save as a tab" }).click();
  await expect(page.getByRole("dialog", { name: "Upgrade to Pro" })).toContainText(/Frozen versions|frozen versions/);
  expect((await rows(page.request, p.id)).map((r) => r.id)).toEqual([demo.id]);
  // and straight through the API
  const res = await page.request.post("/api/reviews", { data: { project_id: p.id, url: DEMO, mode: "frozen", title: "x", html: "<html><body>x</body></html>", parent_review_id: demo.id } });
  expect(res.status()).toBe(402);
});

test("POST with parent_review_id: same project, a page (not a tab, not archived), edit rights", async ({ page, browser }) => {
  await signIn(page, `Val ${RUN}`);
  const p = await project(page, "Tabs rules");
  const other = await project(page, "Tabs other");
  const demo = await addPage(page.request, p.id);
  const elsewhere = await addPage(page.request, other.id);
  const t = await addTab(page.request, p.id, demo.id, "Cart open");
  const post = (data: Record<string, unknown>, req = page.request) => req.post("/api/reviews", { data: { project_id: p.id, url: DEMO, mode: "frozen", title: "x", html: "<html><body>x</body></html>", ...data } });
  expect((await post({ parent_review_id: elsewhere.id })).status()).toBe(400);
  expect((await post({ parent_review_id: t.id })).status()).toBe(400);
  expect((await post({ parent_review_id: "nosuchpage" })).status()).toBeGreaterThanOrEqual(400);
  expect((await post({ parent_review_id: demo.id, mode: "live", html: undefined })).status()).toBe(400);
  const viewer = await member(browser, page, p.id, `Viewer ${RUN}`, "view");
  expect((await post({ parent_review_id: demo.id }, viewer.page.request)).status()).toBe(403);
  await viewer.ctx.close();
  // an archived page (merged away) takes no tabs
  const into = await addPage(page.request, p.id, `${SITE}/shop`);
  const m = await page.request.post(`/api/reviews/${demo.id}/merge`, { data: { into: into.id, confirm: true } });
  expect(m.status(), await m.text()).toBe(200);
  expect((await post({ parent_review_id: demo.id })).status()).toBe(400);
});

test("Freeze works on “Page” and isn't there on a tab", async ({ page }) => {
  await signIn(page, `Frz ${RUN}`);
  const p = await project(page, "Tabs freeze");
  const demo = await addPage(page.request, p.id);
  await addTab(page.request, p.id, demo.id, "Cart open");
  await open(page, demo.id);
  const snowflake = page.locator("header button:has(svg.lucide-snowflake)");
  await expect(snowflake).toBeVisible();
  await tab(page, "Cart open").click();
  await onSnapshot(page);
  await expect(snowflake).toHaveCount(0);
  await expect(page.locator("header button:has(svg.lucide-sun)")).toHaveCount(0);
  // labelled as what it is: a saved state, not the page frozen
  await expect(page.getByTestId("state-chip")).toHaveText("Saved state");
  await expect(page.locator("header").getByText("Frozen", { exact: true })).toHaveCount(0);
  // ⇧F does nothing on a tab: it is frozen for good
  await page.keyboard.press("Shift+F");
  await page.waitForTimeout(800);
  await expect(page.getByText(/Everyone now sees this exact version|Unfrozen/)).toHaveCount(0);
  expect(reviewId(page)).not.toBe(demo.id);
  expect((await reviewOf(page.request, reviewId(page))).review.mode).toBe("frozen");
  await tab(page, "Page").click();
  await expect(frameOf(page).locator("h1")).toHaveText("Cart demo");
  await page.keyboard.press("Shift+F");
  await expect(page.getByText(/Everyone now sees this exact version/)).toBeVisible();
  await expect.poll(async () => (await reviewOf(page.request, demo.id)).review.mode).toBe("frozen");
  await expect(page.locator("header").getByText("Frozen", { exact: true })).toBeVisible();
  await expect(page.getByTestId("state-chip")).toHaveCount(0);
  // the tabs stay
  await expect(tab(page, "Cart open")).toBeVisible();
});

test("/r/<tab> opens that tab in its page's strip; the live page loads only when “Page” is picked", async ({ page }) => {
  await signIn(page, `Dir ${RUN}`);
  const p = await project(page, "Tabs direct", true);
  const demo = await addPage(page.request, p.id);
  const t = await addTab(page.request, p.id, demo.id, "Cart open");
  await addComment(page.request, t.id, "On the open cart");
  const loads = countLoads(page);
  await page.goto(`/r/${t.id}`);
  await onSnapshot(page);
  await expect(frameOf(page).locator("h1")).toHaveText("Cart open");
  await expect(tab(page, "Cart open")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("aside").getByText("On the open cart")).toBeVisible();
  await page.waitForTimeout(800);
  expect(loads).toEqual([]);
  await tab(page, "Page").click();
  await expect(frameOf(page).locator("h1")).toHaveText("Cart demo");
  await expect.poll(() => reviewId(page)).toBe(demo.id);
  expect(loads).toEqual([DEMO]);
  await expect(page.locator("aside").getByText("On the open cart")).toHaveCount(0);
});

test("the strip: rename, keyboard, “Make it a separate page” and back, delete with counts and permission", async ({ page, browser }) => {
  await signIn(page, `Mng ${RUN}`);
  const p = await project(page, "Tabs manage");
  const demo = await addPage(page.request, p.id);
  const a = await addTab(page.request, p.id, demo.id, "Cart open");
  const b = await addTab(page.request, p.id, demo.id, "Menu open");
  const c1 = await addComment(page.request, b.id, "On the menu");
  await open(page, demo.id);

  // keyboard: arrows move between the tabs, Enter opens one
  await tab(page, "Page").focus();
  await page.keyboard.press("ArrowRight");
  await expect(tab(page, "Cart open")).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(tab(page, "Menu open")).toBeFocused();
  await page.keyboard.press("Enter");
  await onSnapshot(page);
  await expect.poll(() => reviewId(page)).toBe(b.id);

  // rename
  await strip(page).getByRole("button", { name: "Options for the tab Cart open" }).click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  await page.getByRole("textbox", { name: "Tab name" }).fill("Cart drawer open");
  await page.keyboard.press("Enter");
  await expect(tab(page, "Cart drawer open")).toBeVisible();
  await expect.poll(async () => (await reviewOf(page.request, a.id)).review.title).toBe("Cart drawer open");
  await page.reload();
  await onSnapshot(page);
  await expect(tab(page, "Cart drawer open")).toBeVisible();

  // a separate page and back: the same row, with everything on it
  await strip(page).getByRole("button", { name: "Options for the tab Menu open" }).click();
  await page.getByRole("menuitem", { name: "Make it a separate page" }).click();
  await expect(page.getByText("“Menu open” is a separate page now — find it in the project.")).toBeVisible();
  await expect(tab(page, "Menu open")).toHaveCount(0);
  let row = (await rows(page.request, p.id)).find((r) => r.id === b.id)!;
  expect(row.kind).toBeNull();
  expect(row.parent_review_id).toBeNull();
  await page.goto(`/p/${p.id}`);
  const tile = (id: string) => page.locator(`[data-testid="page-tile"][data-review-id="${id}"]`);
  await tile(b.id).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Make this a tab of…" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByText("Cart demo", { exact: true }).click();
  await dialog.getByRole("button", { name: "Make it a tab" }).click();
  await expect(tile(b.id)).toHaveCount(0);
  row = (await rows(page.request, p.id)).find((r) => r.id === b.id)!;
  expect(row).toMatchObject({ kind: "state", parent_review_id: demo.id });
  expect((await reviewOf(page.request, b.id)).comments.map((c) => c.id)).toEqual([c1.id]);

  // delete: an editor who didn't save it can't; the owner confirms with what goes
  const ed = await member(browser, page, p.id, `Ed ${RUN}`, "edit");
  await open(ed.page, demo.id);
  await strip(ed.page).getByRole("button", { name: "Options for the tab Menu open" }).click();
  await expect(ed.page.getByRole("menuitem", { name: /Delete tab/ })).toHaveAttribute("aria-disabled", "true");
  expect((await ed.page.request.delete(`/api/reviews/${b.id}`)).status()).toBe(403);
  await ed.ctx.close();

  await open(page, demo.id);
  await strip(page).getByRole("button", { name: "Options for the tab Menu open" }).click();
  await page.getByRole("menuitem", { name: "Delete tab…" }).click();
  const confirm = page.getByRole("dialog", { name: "Delete the tab “Menu open”?" });
  await expect(confirm).toContainText("Its 1 comment, 0 drawings, 0 copy changes go with it.");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  expect((await page.request.get(`/api/reviews/${b.id}`)).status()).toBe(200);
  await strip(page).getByRole("button", { name: "Options for the tab Menu open" }).click();
  await page.getByRole("menuitem", { name: "Delete tab…" }).click();
  await confirm.getByRole("button", { name: "Delete tab" }).click();
  await expect(tab(page, "Menu open")).toHaveCount(0);
  await expect.poll(async () => (await page.request.get(`/api/reviews/${b.id}`)).status()).toBe(404);
  await expect(tab(page, "Cart drawer open")).toBeVisible();
});

test("the project page: one card with “n saved states” and every thread on its badge; deleting it keeps its tabs as pages with their comments", async ({ page }) => {
  await signIn(page, `Prj ${RUN}`);
  const p = await project(page, "Tabs project");
  const demo = await addPage(page.request, p.id);
  const a = await addTab(page.request, p.id, demo.id, "Cart open");
  const b = await addTab(page.request, p.id, demo.id, "Menu open");
  await addComment(page.request, demo.id, "On the page");
  const ca = await addComment(page.request, a.id, "On the cart");
  await addComment(page.request, b.id, "On the menu");
  await page.goto(`/p/${p.id}`);
  const tile = (id: string) => page.locator(`[data-testid="page-tile"][data-review-id="${id}"]`);
  await expect(page.locator('[data-testid="page-tile"]')).toHaveCount(1);
  await expect(tile(demo.id).getByTestId("states-chip")).toHaveText("2 saved states");
  await expect(tile(demo.id).getByTestId("thread-badges")).toHaveAttribute("title", "3 unresolved comments");
  await tile(demo.id).getByTestId("states-chip").click();
  await expect(page.getByRole("menuitem", { name: /Cart open/ })).toHaveAttribute("href", `/r/${a.id}`);
  await page.keyboard.press("Escape");

  await tile(demo.id).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete page…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("radio", { name: /Keep its 2 saved states as separate pages/ })).toBeChecked();
  await expect(dialog.getByRole("radio", { name: /Delete them too \(2 comments\)/ })).toBeVisible();
  await dialog.getByRole("button", { name: "Delete page" }).click();
  await expect(tile(demo.id)).toHaveCount(0);
  await expect(tile(a.id)).toBeVisible();
  await expect(tile(b.id)).toBeVisible();
  // (the cards go at once; the server's delete lands a moment later)
  await expect.poll(async () => (await rows(page.request, p.id)).map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
  const left = await rows(page.request, p.id);
  for (const r of left) expect(r.parent_review_id).toBeNull();
  expect((await reviewOf(page.request, a.id)).comments.map((c) => c.id)).toEqual([ca.id]);

  // "Delete them too" goes with the page only when asked
  const demo2 = await addPage(page.request, p.id, `${SITE}/shop`);
  const c = await addTab(page.request, p.id, demo2.id, "Shop menu");
  expect((await page.request.delete(`/api/reviews/${demo2.id}?states=delete`)).status()).toBe(200);
  expect((await page.request.get(`/api/reviews/${c.id}`)).status()).toBe(404);
});

test("hand-off: the Jira CSV and Markdown include the saved states, their rows named “Page › State”", async ({ page }) => {
  test.setTimeout(150_000);
  await signIn(page, `Jira ${RUN}`);
  const p = await project(page, "Tabs export");
  const demo = await addPage(page.request, p.id);
  const t = await addTab(page.request, p.id, demo.id, "Cart open");
  await page.request.post(`/api/reviews/${demo.id}/comments`, { data: { title: "Hero spacing", body: "More room above.", viewport_width: 1440, anchor: { selector: "h1", fx: 0.5, fy: 0.5, px: 200, py: 120 } } });
  await page.request.post(`/api/reviews/${t.id}/comments`, { data: { title: "Cart total", body: "Show VAT.", viewport_width: 1440, anchor: { selector: "h1", fx: 0.5, fy: 0.5, px: 200, py: 120 } } });
  await open(page, demo.id);
  await page.keyboard.press("Shift+S");
  const share = page.getByRole("dialog", { name: "Share this review" });
  const box = share.getByRole("checkbox", { name: /Include saved states \(1\)/ });
  await expect(box).toBeChecked();

  const md = page.waitForEvent("download");
  await share.getByRole("button", { name: /Markdown/ }).click();
  const mdText = await fs.readFile((await (await md).path())!, "utf8");
  expect(mdText).toContain("# Design feedback — Cart demo");
  expect(mdText).toContain("Hero spacing");
  expect(mdText).toContain("# Saved state “Cart open” of Cart demo");
  expect(mdText).toContain("Cart total");

  const csv = page.waitForEvent("download", { timeout: 90_000 });
  await share.getByRole("button", { name: /Jira CSV/ }).click();
  const csvText = await fs.readFile((await (await csv).path())!, "utf8");
  expect(csvText).toContain("Hero spacing");
  expect(csvText).toContain("[Cart demo › Cart open] Cart total");

  // unticked: the page's rows only
  await box.uncheck();
  const md2 = page.waitForEvent("download");
  await share.getByRole("button", { name: /Markdown/ }).click();
  const only = await fs.readFile((await (await md2).path())!, "utf8");
  expect(only).toContain("Hero spacing");
  expect(only).not.toContain("Cart total");
});

test("merging the page moves its tabs to the page that stays, and that page's strip shows them", async ({ page }) => {
  await signIn(page, `Mrg ${RUN}`);
  const p = await project(page, "Tabs merge");
  const demo = await addPage(page.request, p.id);
  const t = await addTab(page.request, p.id, demo.id, "Cart open");
  const into = await addPage(page.request, p.id, `${SITE}/shop`);
  const res = await page.request.post(`/api/reviews/${demo.id}/merge`, { data: { into: into.id, confirm: true } });
  expect(res.status(), await res.text()).toBe(200);
  expect((await rows(page.request, p.id)).find((r) => r.id === t.id)).toMatchObject({ kind: "state", parent_review_id: into.id });
  await open(page, into.id, "Shop");
  await expect(tab(page, "Cart open")).toBeVisible();
  await tab(page, "Cart open").click();
  await onSnapshot(page);
  await expect.poll(() => reviewId(page)).toBe(t.id);
});

test("390 px with six tabs: the strip scrolls inside itself, the page never does", async ({ page }) => {
  await signIn(page, `Pho ${RUN}`);
  const p = await project(page, "Tabs phone");
  const demo = await addPage(page.request, p.id);
  for (const name of ["Cart open", "Menu open", "Hover: Gold ring card", "Search open", "Size guide open", "Checkout step 2"]) await addTab(page.request, p.id, demo.id, name);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/r/${demo.id}`);
  await expect(frameOf(page).locator("h1")).toHaveText("Cart demo");
  await expect(strip(page).getByRole("tab")).toHaveCount(7);
  const sizes = await page.evaluate(() => {
    const list = document.querySelector('[role="tablist"][aria-label="Saved states of this page"]') as HTMLElement;
    return { page: document.documentElement.scrollWidth, body: document.body.scrollWidth, list: list.scrollWidth, shown: list.clientWidth };
  });
  expect(sizes.page).toBeLessThanOrEqual(390);
  expect(sizes.body).toBeLessThanOrEqual(390);
  expect(sizes.list).toBeGreaterThan(sizes.shown);
  // the last tab can be reached
  await tab(page, "Checkout step 2").click();
  await onSnapshot(page);
  await expect(tab(page, "Checkout step 2")).toBeInViewport();
});

test("commenting on a held hover says once that ⇧P keeps it for everyone", async ({ page }) => {
  await signIn(page, `Hint ${RUN}`);
  const p = await project(page, "Tabs hint");
  const demo = await addPage(page.request, p.id);
  await open(page, demo.id);
  await page.keyboard.press("v");
  const at = await pointIn(page, "#gold-card", 0.5, 0.3);
  await page.mouse.move(at.x, at.y);
  await page.keyboard.press("h");
  await expect(page.getByText(/Hover state locked/)).toBeVisible();
  await page.keyboard.press("c");
  const pt = await pointIn(page, "#gold-card .quick");
  await page.mouse.click(pt.x, pt.y);
  await expect(page.getByText("Press ⇧P to save this hover as a tab so others see it.")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.mouse.click(pt.x + 4, pt.y);
  await page.waitForTimeout(500);
  await expect(page.getByText("Press ⇧P to save this hover as a tab so others see it.")).toHaveCount(1);
});

test("a hover held with H on the page is let go when a tab opens: back on “Page” nothing is held, and H holds it again", async ({ page }) => {
  await signIn(page, `Lock ${RUN}`);
  const p = await project(page, "Tabs lock");
  const demo = await addPage(page.request, p.id);
  await addTab(page.request, p.id, demo.id, "Cart open");
  await open(page, demo.id);
  // the live frame, whether it is on screen or hidden behind a tab
  const held = () =>
    page.evaluate(() => document.querySelector<HTMLIFrameElement>('iframe[src^="/api/proxy"]')?.contentDocument?.querySelectorAll("[data-redline-hover]").length ?? -1);
  const banner = page.getByText(/Hover state locked/);
  await page.keyboard.press("v");
  const at = await pointIn(page, "#gold-card", 0.5, 0.3);
  await page.mouse.move(at.x, at.y);
  await page.keyboard.press("h");
  await expect(banner).toBeVisible();
  expect(await held()).toBeGreaterThan(0);

  await tab(page, "Cart open").click();
  await onSnapshot(page);
  await expect(banner).toHaveCount(0);
  await expect.poll(held).toBe(0);
  await tab(page, "Page").click();
  await expect(frameOf(page).locator("h1")).toHaveText("Cart demo");
  await expect(banner).toHaveCount(0);
  expect(await held()).toBe(0);

  // H holds the hover again, as on any page
  await page.mouse.move(at.x, at.y);
  await page.keyboard.press("h");
  await expect(banner).toBeVisible();
  expect(await held()).toBeGreaterThan(0);
});

test("viewers and view-only links see “No comments yet.” — no “Press C” and no “+ Comment”", async ({ page, browser }) => {
  await signIn(page, `View ${RUN}`);
  const p = await project(page, "Tabs viewer");
  const demo = await addPage(page.request, p.id);
  const press = /Press C and click anywhere/;
  const add = (pg: Page) => pg.locator("aside").getByRole("button", { name: /\+ Comment/ });
  // an editor gets both
  await open(page, demo.id);
  await expect(page.locator("aside").getByText("No comments yet.")).toBeVisible();
  await expect(page.locator("aside").getByText(press)).toBeVisible();
  await expect(add(page)).toBeVisible();
  // the same person on the view-only link
  await page.goto(`/r/${demo.id}?mode=view`);
  await expect(frameOf(page).locator("h1")).toHaveText("Cart demo");
  await expect(page.locator("aside").getByText("No comments yet.")).toBeVisible();
  await expect(page.locator("aside").getByText(press)).toHaveCount(0);
  await expect(add(page)).toHaveCount(0);
  // a viewer of the project
  const viewer = await member(browser, page, p.id, `Viewer2 ${RUN}`, "view");
  await viewer.page.goto(`/r/${demo.id}`);
  await expect(frameOf(viewer.page).locator("h1")).toHaveText("Cart demo");
  await expect(viewer.page.locator("aside").getByText("No comments yet.")).toBeVisible();
  await expect(viewer.page.locator("aside").getByText(press)).toHaveCount(0);
  await expect(add(viewer.page)).toHaveCount(0);
  await viewer.ctx.close();
});
