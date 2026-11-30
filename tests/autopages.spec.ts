import { expect, test, type Browser, type FrameLocator, type Page } from "@playwright/test";
import { FIXTURE, createProject, pointIn, signIn } from "./helpers";

/**
 * Auto pages, phase B (docs/auto-pages.md, "The workspace"): browsing the
 * "Fixture House" site of tests/fixtures/server.py in the workspace. The
 * workspace follows every address the frame reaches to its page, shows an
 * address the project doesn't have as a pending page, adds it with the first
 * markup, and never reloads the site to switch pages.
 */

const RUN = Date.now().toString(16).split("").reverse().join("");
const SITE = new URL(FIXTURE).origin;
const HOST = new URL(FIXTURE).hostname;
const IFRAME = 'iframe[title="Page under review"]';

type Row = { id: string; url: string; title: string; key: string | null; folder_path: string[]; mode: string; matchable: boolean };

const frameOf = (page: Page): FrameLocator => page.frameLocator(IFRAME);
/** A link of the site (the proxy makes every link absolute). */
const link = (path: string, within = "") => `${within}a[href="${SITE}${path}"]`;

async function autoProject(page: Page, name: string, on = true) {
  const project = await createProject(page, `${name} ${RUN}`);
  if (on) expect((await page.request.patch(`/api/projects/${project.id}`, { data: { auto_pages: true } })).status()).toBe(200);
  return project;
}

async function addPage(page: Page, projectId: string, path: string) {
  const res = await page.request.post("/api/reviews", { data: { project_id: projectId, url: SITE + path, viewport: 1440 } });
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()).review as { id: string; url: string; title: string };
}

/** Opens the workspace for a page and waits until its document is in the frame. */
async function open(page: Page, reviewId: string, heading: string | RegExp) {
  await page.goto(`/r/${reviewId}`);
  await expect(frameOf(page).locator("h1")).toHaveText(heading);
  await expect(page.locator(`${IFRAME}`)).toBeVisible();
  // the project's pages have loaded (the switch shows then): until they have, nothing can be marked up
  await expect(page.locator('header [role="switch"][aria-label="Auto pages"]:visible, header [data-testid="auto-pages-state"]').first()).toBeVisible();
}

async function pages(page: Page, projectId: string): Promise<Row[]> {
  return (await (await page.request.get(`/api/projects/${projectId}/pages`)).json()).pages;
}

async function commentsOn(page: Page, reviewId: string): Promise<{ body: string }[]> {
  return (await (await page.request.get(`/api/reviews/${reviewId}/comments`)).json()).comments;
}

/** Comment mode, click `selector` in the frame, write `text`, send — and wait until the pin is saved. */
async function comment(page: Page, selector: string, text: string) {
  await page.keyboard.press("c");
  const pt = await pointIn(page, selector);
  await page.mouse.click(pt.x, pt.y);
  await page.getByPlaceholder(/Leave a comment/).fill(text);
  await page.keyboard.press("Enter");
  await expect(page.locator("aside").getByText(text)).toBeVisible();
}

/** Browse mode, then a real click on an element of the page (a link of the mega menu, a router button). */
async function click(page: Page, selector: string) {
  await page.keyboard.press("v");
  const f = frameOf(page);
  const panel = await f.locator(selector).evaluate((el) => el.closest(".has-panel")?.querySelector(":scope > a")?.getAttribute("href") ?? null);
  // a link inside the mega menu: hover its section first, as a person would
  if (panel) await f.locator(`.has-panel > a[href="${panel}"]`).hover();
  await f.locator(selector).click();
}

/** Type an address into the top bar's field and press Enter. */
async function goTo(page: Page, address: string) {
  await page.getByRole("button", { name: "Address" }).click();
  await page.getByRole("textbox", { name: "Go to address" }).fill(address);
  await page.keyboard.press("Enter");
}

const pendingChip = (page: Page) => page.getByTestId("pending-chip");
const reviewId = (page: Page) => page.url().match(/\/r\/([a-z0-9]+)/)![1];

/** Counts the documents the frame loads through the proxy (one per site navigation). */
function countLoads(page: Page) {
  const loads: string[] = [];
  page.on("request", (r) => {
    if (r.resourceType() === "document" && r.url().includes("/api/proxy?url=")) loads.push(decodeURIComponent(r.url().split("url=")[1]));
  });
  return loads;
}

async function member(browser: Browser, owner: Page, projectId: string, name: string, role: "edit" | "view") {
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  const who = await signIn(p, name);
  expect((await owner.request.post(`/api/projects/${projectId}/members`, { data: { email: who.email, role } })).ok()).toBeTruthy();
  return { ctx, page: p };
}

test("switch off: today's banner — and it opens the page the project already has for that address", async ({ page }) => {
  await signIn(page, `Off ${RUN}`);
  const p = await autoProject(page, "Off", false);
  const home = await addPage(page, p.id, "/");
  const shop = await addPage(page, p.id, "/shop");
  await open(page, home.id, "Fine jewellery, made to last");
  await click(page, link("/shop", ".mega > ul > li > "));
  await expect(page.getByText(/You've left the reviewed page/)).toBeVisible();
  await expect(frameOf(page).locator("h1")).toHaveText("Shop");
  // (a page added by hand and never opened is still called after its host)
  await page.getByRole("button", { name: /^Open “/ }).click();
  await page.waitForURL(`**/r/${shop.id}`);
  await expect(page.getByText("This page is already in the project — opened it.")).toBeVisible();
  // an address without a page still offers to review it
  await click(page, link("/education/diamonds", ".mega > ul > li > "));
  await expect(page.getByRole("button", { name: "Review this page" })).toBeVisible();
  expect((await pages(page, p.id)).length).toBe(2);
});

test("following a link: no banner, one load; the first comment adds “Gold Ring” to Shop › Rings and the app URL follows", async ({ page }) => {
  await signIn(page, `Link ${RUN}`);
  const p = await autoProject(page, "Links");
  const home = await addPage(page, p.id, "/");
  await open(page, home.id, "Fine jewellery, made to last");
  await comment(page, "main h1", "Hero copy reads well.");
  const loads = countLoads(page);
  await page.evaluate(() => ((window as unknown as { __host: Element | null }).__host = document.querySelector("header")));

  await click(page, link("/shop/rings/gold-ring", ".panel "));
  await expect(frameOf(page).locator("h1")).toHaveText("Gold ring");
  await expect(pendingChip(page)).toBeVisible();
  await expect(page.getByText(/You've left/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Pages in this project" })).toHaveText("Gold Ring");
  await expect(page.locator("aside")).toContainText(`Your first comment adds this page to Links ${RUN} › Shop › Rings.`);
  // the previous page's pin is gone with its page
  await expect(page.locator("[data-pin]")).toHaveCount(0);
  expect(new URL(page.url()).searchParams.get("u")).toBe(`${SITE}/shop/rings/gold-ring`);

  await comment(page, ".price", "Price needs the VAT note.");
  await expect(page.getByText("Added “Gold Ring” to Shop › Rings.")).toBeVisible();
  await expect(pendingChip(page)).toHaveCount(0);
  const rows = await pages(page, p.id);
  const ring = rows.find((r) => r.url === `${SITE}/shop/rings/gold-ring`)!;
  expect(ring).toBeTruthy();
  expect(ring.title).toBe("Gold Ring");
  expect(ring.folder_path).toEqual(["Shop", "Rings"]);
  await expect.poll(() => reviewId(page)).toBe(ring.id);
  expect(new URL(page.url()).search).toBe("");
  expect(await page.title()).toBe("Gold Ring — Redline");
  expect((await commentsOn(page, ring.id)).map((c) => c.body)).toEqual(["Price needs the VAT note."]);
  expect((await commentsOn(page, home.id)).map((c) => c.body)).toEqual(["Hero copy reads well."]);
  // a second comment on the same page adds no second page
  await comment(page, "main h1", "Heading could be bigger.");
  expect((await pages(page, p.id)).length).toBe(2);
  // one document for the one navigation; switching pages loaded nothing, and the workspace was never rebuilt
  expect(loads).toEqual([`${SITE}/shop/rings/gold-ring`]);
  expect(await page.evaluate(() => (window as unknown as { __host: Element | null }).__host === document.querySelector("header"))).toBe(true);

  // Back: the first page again, with its pin — the ring's pins are gone
  await page.goBack();
  await expect(frameOf(page).locator("h1")).toHaveText("Fine jewellery, made to last");
  await expect.poll(() => reviewId(page)).toBe(home.id);
  await expect(page.locator("[data-pin]:not([data-pin='draft'])")).toHaveCount(1);
  await expect(page.locator("aside").getByText("Hero copy reads well.")).toBeVisible();
  await expect(page.locator("aside").getByText("Price needs the VAT note.")).toHaveCount(0);
  // Forward: the ring again, its two pins from the cache first
  await page.goForward();
  await expect(frameOf(page).locator("h1")).toHaveText("Gold ring");
  await expect.poll(() => reviewId(page)).toBe(ring.id);
  await expect(page.locator("[data-pin]:not([data-pin='draft'])")).toHaveCount(2);
  expect(await page.evaluate(() => (window as unknown as { __host: Element | null }).__host === document.querySelector("header"))).toBe(true);
});

test("a single-page app: a router move switches pages without touching the document; copy edits of the page left go back to the site's copy", async ({ page }) => {
  await signIn(page, `Spa ${RUN}`);
  const p = await autoProject(page, "Spa");
  const app = await addPage(page, p.id, "/app");
  await open(page, app.id, "Dashboard");
  await comment(page, "#view", "Dashboard needs a date range.");
  // a copy change on the header, which stays the same element on every route
  await page.keyboard.press("t");
  const brand = await pointIn(page, "#brand", 0.2);
  await page.mouse.click(brand.x, brand.y);
  await page.keyboard.press("End");
  await page.keyboard.type(" Fast.");
  await page.keyboard.press("Enter");
  await expect(frameOf(page).locator("#brand")).toHaveText("Acme Orders keeps every order in one place. Fast.");
  await expect.poll(async () => (await (await page.request.get(`/api/reviews/${app.id}/text-edits`)).json()).edits.length).toBe(1);
  const loads = countLoads(page);
  await page.evaluate((sel) => ((document.querySelector(sel) as HTMLIFrameElement).contentWindow as unknown as { __probe: number }).__probe = 42, IFRAME);

  await click(page, "#go-order7");
  await expect(frameOf(page).locator("#view")).toHaveText("Order 7");
  await expect(pendingChip(page)).toBeVisible();
  // the title the router sets 100 ms after the move names the page
  await expect(page.getByRole("button", { name: "Pages in this project" })).toHaveText("Order 7");
  await expect(page.locator("[data-pin]")).toHaveCount(0);
  await expect(frameOf(page).locator("#brand")).toHaveText("Acme Orders keeps every order in one place.");
  await page.keyboard.press("c");
  await expect(page.locator("aside")).toContainText(`Your first comment adds this page to Spa ${RUN} › App › Orders.`);
  await comment(page, "#view", "Show the courier.");
  await expect(page.getByText("Added “Order 7” to App › Orders.")).toBeVisible();
  const order = (await pages(page, p.id)).find((r) => r.url === `${SITE}/app/orders/7`)!;
  expect(order.title).toBe("Order 7");
  await expect.poll(() => reviewId(page)).toBe(order.id);

  // Back inside the app: the dashboard, its pin and its copy change — the same document all along
  await page.goBack();
  await expect(frameOf(page).locator("#view")).toHaveText("Dashboard");
  await expect.poll(() => reviewId(page)).toBe(app.id);
  await expect(page.locator("aside").getByText("Dashboard needs a date range.")).toBeVisible();
  await expect(frameOf(page).locator("#brand")).toHaveText("Acme Orders keeps every order in one place. Fast.");
  expect(await page.evaluate((sel) => ((document.querySelector(sel) as HTMLIFrameElement).contentWindow as unknown as { __probe?: number }).__probe, IFRAME)).toBe(42);
  expect(loads).toEqual([]);

  // hash routes are pages too
  await goTo(page, "/hash#/a");
  await expect(frameOf(page).locator("#view")).toHaveText("Screen A");
  await comment(page, "#view", "Screen A copy is fine.");
  await click(page, "#to-b");
  await expect(frameOf(page).locator("#view")).toHaveText("Screen B");
  await expect(pendingChip(page)).toBeVisible();
  await expect(page.locator("[data-pin]")).toHaveCount(0);
  const keys = (await pages(page, p.id)).map((r) => r.key);
  expect(keys).toContain(`${HOST}:3999/hash#/a`);
  expect(keys).not.toContain(`${HOST}:3999/hash#/b`);
});

test("the address field, a drawing and a copy change as first markup, and a reload of a pending page", async ({ page }) => {
  await signIn(page, `Addr ${RUN}`);
  const p = await autoProject(page, "Address");
  const home = await addPage(page, p.id, "/");
  await open(page, home.id, "Fine jewellery, made to last");

  await goTo(page, "/education/diamonds");
  await expect(frameOf(page).locator("h1")).toHaveText("Diamonds");
  await expect(pendingChip(page)).toBeVisible();
  // a reload at ?u= comes back to the same place, still pending
  expect(new URL(page.url()).searchParams.get("u")).toBe(`${SITE}/education/diamonds`);
  await page.reload();
  await expect(frameOf(page).locator("h1")).toHaveText("Diamonds");
  await expect(pendingChip(page)).toBeVisible();
  // R reloads the address the frame is on, not the page the workspace opened
  const loads = countLoads(page);
  await page.keyboard.press("v");
  await page.locator("header").click({ position: { x: 600, y: 24 } });
  await page.keyboard.press("r");
  await expect.poll(() => loads).toEqual([`${SITE}/education/diamonds`]);
  await expect(frameOf(page).locator("h1")).toHaveText("Diamonds");
  await comment(page, "main p", "Explain carat with a picture.");
  await expect(page.getByText("Added “Diamonds” to Education.")).toBeVisible();

  // `shop/rings/silver-ring` without the slash, then a drawing is the first markup
  await goTo(page, "shop/rings/silver-ring");
  await expect(frameOf(page).locator("h1")).toHaveText("Silver ring");
  await page.keyboard.press("d");
  await page.keyboard.press("r");
  const box = await pointIn(page, ".price", 0, 0);
  await page.mouse.move(box.x, box.y);
  await page.mouse.down();
  await page.mouse.move(box.x + 120, box.y + 60, { steps: 4 });
  await page.mouse.up();
  await expect(page.getByText("Added “Silver Ring” to Shop › Rings.")).toBeVisible();
  const silver = (await pages(page, p.id)).find((r) => r.url === `${SITE}/shop/rings/silver-ring`)!;
  await expect.poll(async () => (await (await page.request.get(`/api/reviews/${silver.id}/shapes`)).json()).shapes.length).toBe(1);
  await page.keyboard.press("Escape");

  // a full address on the same site, then a copy change is the first markup
  await goTo(page, `${SITE}/about`);
  await expect(frameOf(page).locator("h1")).toHaveText("About us");
  await page.keyboard.press("t");
  const pt = await pointIn(page, "main p", 0.2);
  await page.mouse.click(pt.x, pt.y);
  await page.keyboard.press("End");
  await page.keyboard.type(" Still family-run.");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Added “About” to the project.")).toBeVisible();
  const about = (await pages(page, p.id)).find((r) => r.url === `${SITE}/about`)!;
  await expect.poll(async () => (await (await page.request.get(`/api/reviews/${about.id}/text-edits`)).json()).edits.length).toBe(1);
  expect((await pages(page, p.id)).length).toBe(4);
});

test("a redirect keeps the comments with the opened page, and the address it landed on opens that page later", async ({ page }) => {
  await signIn(page, `Redir ${RUN}`);
  const p = await autoProject(page, "Redirect");
  const old = await addPage(page, p.id, "/old-shop");
  await open(page, old.id, "Shop");
  await comment(page, "main p", "Collections need an intro.");
  expect((await commentsOn(page, old.id)).length).toBe(1);
  await expect(pendingChip(page)).toHaveCount(0);
  // /shop became another address of the page
  await expect.poll(async () => (await (await page.request.get(`/api/projects/${p.id}/pages`)).json()).keys[`${HOST}:3999/shop`]).toBe(old.id);
  await goTo(page, "/about");
  await expect(pendingChip(page)).toBeVisible();
  await goTo(page, "/shop");
  await expect(frameOf(page).locator("h1")).toHaveText("Shop");
  await expect.poll(() => reviewId(page)).toBe(old.id);
  await expect(pendingChip(page)).toHaveCount(0);
  await expect(page.locator("aside").getByText("Collections need an intro.")).toBeVisible();
  expect((await pages(page, p.id)).length).toBe(1);

  // a boot-time move of the address is the same page, too
  await goTo(page, "/boot");
  await expect(frameOf(page).locator("h1")).toHaveText("All jewellery");
  await expect.poll(() => page.evaluate((sel) => (document.querySelector(sel) as HTMLIFrameElement).contentWindow!.location.pathname, IFRAME)).toBe("/collections/all");
  await comment(page, "main p, body p", "Filters are missing.");
  const boot = (await pages(page, p.id)).find((r) => r.url.endsWith("/collections/all"))!;
  expect(boot).toBeTruthy();
  await expect.poll(async () => (await (await page.request.get(`/api/projects/${p.id}/pages`)).json()).keys[`${HOST}:3999/boot`]).toBe(boot.id);
});

test("another website: the banner, no page — and an existing page there can be opened", async ({ page }) => {
  await signIn(page, `Site ${RUN}`);
  const p = await autoProject(page, "Sites");
  const home = await addPage(page, p.id, "/");
  await open(page, home.id, "Fine jewellery, made to last");
  await click(page, "#other-site");
  await expect(page.getByText(`You've left ${HOST} — Auto pages only adds pages on ${HOST}.`)).toBeVisible();
  await expect(page.getByRole("button", { name: /^Open “/ })).toHaveCount(0);
  // no pins, no composer: nothing is added there
  await page.keyboard.press("c");
  const pt = await pointIn(page, "main h1");
  await page.mouse.click(pt.x, pt.y);
  await expect(page.getByPlaceholder(/Leave a comment/)).toHaveCount(0);
  expect((await pages(page, p.id)).length).toBe(1);
  await page.getByRole("button", { name: "Back" }).click();
  await expect(page.getByText(/You've left/)).toHaveCount(0);
  await expect.poll(() => reviewId(page)).toBe(home.id);

  // a page the project has for that exact address: offered, never followed
  const other = await page.request.post("/api/reviews", { data: { project_id: p.id, url: `${SITE.replace("localhost", "127.0.0.1")}/`, title: "Other site" } });
  expect(other.ok()).toBeTruthy();
  await page.reload();
  await expect(frameOf(page).locator("h1")).toHaveText("Fine jewellery, made to last");
  await click(page, "#other-site");
  await page.getByRole("button", { name: "Open “Other site”" }).click();
  await page.waitForURL(`**/r/${(await other.json()).review.id}`);
});

test("a same-site link to a new tab opens here, with a toast", async ({ page }) => {
  await signIn(page, `Tab ${RUN}`);
  const p = await autoProject(page, "Tabs");
  const about = await addPage(page, p.id, "/about");
  await open(page, about.id, "About us");
  await click(page, "#team-new-tab");
  await expect(page.getByText("Opened here instead of a new tab.")).toBeVisible();
  await expect(frameOf(page).locator("h1")).toHaveText("Our team");
  await expect(pendingChip(page)).toBeVisible();
});

test("two reviewers commenting on the same new address at once get one page, and each sees both comments", async ({ page, browser }) => {
  await signIn(page, `Duo ${RUN}`);
  const p = await autoProject(page, "Duo");
  const home = await addPage(page, p.id, "/");
  const other = await member(browser, page, p.id, `Bea ${RUN}`, "edit");
  for (const who of [page, other.page]) {
    await open(who, home.id, "Fine jewellery, made to last");
    await goTo(who, "/education/diamonds");
    await expect(pendingChip(who)).toBeVisible();
    await who.keyboard.press("c");
    const pt = await pointIn(who, "main h1");
    await who.mouse.click(pt.x, pt.y);
    await who.getByPlaceholder(/Leave a comment/).fill(who === page ? "First voice." : "Second voice.");
  }
  await Promise.all([page.keyboard.press("Enter"), other.page.keyboard.press("Enter")]);
  await expect(page.locator("aside").getByText("First voice.")).toBeVisible();
  await expect(other.page.locator("aside").getByText("Second voice.")).toBeVisible();
  const made = (await pages(page, p.id)).filter((r) => r.url === `${SITE}/education/diamonds`);
  expect(made.length).toBe(1);
  expect((await commentsOn(page, made[0].id)).map((c) => c.body).sort()).toEqual(["First voice.", "Second voice."]);
  // both workspaces are on that page and pick up the other's comment
  for (const who of [page, other.page]) {
    await expect.poll(() => reviewId(who)).toBe(made[0].id);
    await expect(who.locator("aside").getByText("First voice.")).toBeVisible({ timeout: 20_000 });
    await expect(who.locator("aside").getByText("Second voice.")).toBeVisible({ timeout: 20_000 });
  }
  await other.ctx.close();
});

test("another reviewer adding the page you are on: your pending page becomes it, with their pins", async ({ page, browser }) => {
  await signIn(page, `Tia ${RUN}`);
  const p = await autoProject(page, "Index");
  const home = await addPage(page, p.id, "/");
  await open(page, home.id, "Fine jewellery, made to last");
  await goTo(page, "/about/team");
  await expect(pendingChip(page)).toBeVisible();
  const other = await member(browser, page, p.id, `Uma ${RUN}`, "edit");
  const made = await other.page.request.post(`/api/projects/${p.id}/pages/ensure`, { data: { url: `${SITE}/about/team`, start: `${SITE}/`, title: "Team | Fixture House", site_name: "Fixture House" } });
  const team = (await made.json()).review;
  await other.page.request.post(`/api/reviews/${team.id}/comments`, { data: { body: "Add photos.", viewport_width: 1440, anchor: { selector: "main h1", fx: 0.5, fy: 0.5, px: 100, py: 100, region: null, element_label: "h1" } } });
  // the index refresh (or the project channel) brings it in
  await expect(pendingChip(page)).toHaveCount(0, { timeout: 25_000 });
  await expect.poll(() => reviewId(page)).toBe(team.id);
  await expect(page.locator("aside").getByText("Add photos.")).toBeVisible();
  await other.ctx.close();
});

test("viewers follow into existing pages and never add one", async ({ page, browser }) => {
  await signIn(page, `Vic ${RUN}`);
  const p = await autoProject(page, "Viewers");
  const home = await addPage(page, p.id, "/");
  const shop = await addPage(page, p.id, "/shop");
  await page.request.post(`/api/reviews/${shop.id}/comments`, { data: { body: "Shop intro is long.", viewport_width: 1440, anchor: { selector: "main h1", fx: 0.5, fy: 0.5, px: 100, py: 100, region: null, element_label: "h1" } } });
  const viewer = await member(browser, page, p.id, `Val ${RUN}`, "view");
  const v = viewer.page;
  await open(v, home.id, "Fine jewellery, made to last");
  await click(v, link("/shop", ".mega > ul > li > "));
  await expect(frameOf(v).locator("h1")).toHaveText("Shop");
  await expect.poll(() => reviewId(v)).toBe(shop.id);
  await expect(v.locator("aside").getByText("Shop intro is long.")).toBeVisible();
  await click(v, link("/education/diamonds", ".mega > ul > li > "));
  await expect(pendingChip(v)).toBeVisible();
  await expect(v.getByRole("button", { name: "Add now" })).toHaveCount(0);
  await expect(v.locator("aside")).toContainText("No comments on this page yet.");
  // the tools are off as always for viewers, and Share has nothing to share yet
  await v.keyboard.press("c");
  const pt = await pointIn(v, "main h1");
  await v.mouse.click(pt.x, pt.y);
  await expect(v.getByPlaceholder(/Leave a comment/)).toHaveCount(0);
  await v.getByRole("button", { name: "Share" }).click();
  await expect(v.getByRole("dialog")).toContainText("An editor adds it to the project by commenting on it.");
  expect((await pages(page, p.id)).length).toBe(2);
  await viewer.ctx.close();
});

test("a draft keeps its text when the site moves on, and is saved to the page it was started on", async ({ page }) => {
  await signIn(page, `Dra ${RUN}`);
  const p = await autoProject(page, "Drafts");
  const home = await addPage(page, p.id, "/");
  await open(page, home.id, "Fine jewellery, made to last");
  // (named after the site once it has loaded)
  await expect(page.getByRole("button", { name: "Pages in this project" })).toHaveText("Home");
  await page.keyboard.press("c");
  const pt = await pointIn(page, "main h1");
  await page.mouse.click(pt.x, pt.y);
  await page.getByPlaceholder(/Leave a comment/).fill("Written on the home page.");
  await goTo(page, "/about");
  await expect(frameOf(page).locator("h1")).toHaveText("About us");
  await expect(page.getByPlaceholder(/Leave a comment/)).toHaveValue("Written on the home page.");
  await expect(page.getByText("Saves to “Home”, where you started it")).toBeVisible();
  await page.getByPlaceholder(/Leave a comment/).press("Enter");
  await expect(page.getByText("Comment added to “Home”.")).toBeVisible();
  expect((await commentsOn(page, home.id)).map((c) => c.body)).toEqual(["Written on the home page."]);
  // the page the site moved to was not added
  expect((await pages(page, p.id)).length).toBe(1);
  await expect(pendingChip(page)).toBeVisible();
});

test("when adding the page fails, the draft keeps its text and nothing is posted; Share and PNG wait for “Add now”", async ({ page }) => {
  await signIn(page, `Err ${RUN}`);
  const p = await autoProject(page, "Errors");
  const home = await addPage(page, p.id, "/");
  await open(page, home.id, "Fine jewellery, made to last");
  await goTo(page, "/education/diamonds");
  await expect(pendingChip(page)).toBeVisible();
  await page.route("**/pages/ensure", (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "The server had a problem." }) }));
  await page.keyboard.press("c");
  const pt = await pointIn(page, "main h1");
  await page.mouse.click(pt.x, pt.y);
  await page.getByPlaceholder(/Leave a comment/).fill("Keep me.");
  await page.keyboard.press("Enter");
  await expect(page.getByText("The server had a problem.")).toBeVisible();
  await expect(page.getByPlaceholder(/Leave a comment/)).toHaveValue("Keep me.");
  expect((await pages(page, p.id)).length).toBe(1);
  await page.unroute("**/pages/ensure");
  await page.getByPlaceholder(/Leave a comment/).press("Enter");
  await expect(page.locator("aside").getByText("Keep me.")).toBeVisible();
  expect((await pages(page, p.id)).length).toBe(2);

  await goTo(page, "/about");
  await expect(pendingChip(page)).toBeVisible();
  await page.getByRole("button", { name: "Share" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Add this page first");
  await expect(dialog.getByText("PNG")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Add now" }).click();
  await expect(dialog.getByText("Review link")).toBeVisible();
  await expect(pendingChip(page)).toHaveCount(0);
  expect((await pages(page, p.id)).length).toBe(3);
});

test("freezing a page reached by browsing adds and freezes that page", async ({ page }) => {
  await signIn(page, `Fre ${RUN}`);
  const p = await autoProject(page, "Freeze");
  const home = await addPage(page, p.id, "/");
  await open(page, home.id, "Fine jewellery, made to last");
  await goTo(page, "/about");
  await expect(pendingChip(page)).toBeVisible();
  await page.keyboard.press("Shift+F");
  await expect(page.getByText(/^Frozen\./)).toBeVisible();
  const about = (await pages(page, p.id)).find((r) => r.url === `${SITE}/about`)!;
  expect(about.mode).toBe("frozen");
  await expect.poll(() => reviewId(page)).toBe(about.id);
  expect((await (await page.request.get(`/api/reviews/${home.id}`)).json()).review.mode).toBe("live");
  await expect(page.getByText("Frozen version of “About”")).toBeVisible();
  await expect.poll(() => page.evaluate((sel) => (document.querySelector(sel) as HTMLIFrameElement).getAttribute("src"), IFRAME)).toMatch(new RegExp(`^/api/snapshot/${about.id}`));
});

test("a frozen page reached while browsing shows its frozen copy; “Back to the live site” carries on, and a link in the copy goes on live", async ({ page }) => {
  await signIn(page, `Ice ${RUN}`);
  const p = await autoProject(page, "Frozen");
  const home = await addPage(page, p.id, "/");
  const ring = await addPage(page, p.id, "/shop/rings/gold-ring");
  // a frozen copy as Freeze stores it: the page's DOM with the bridge script still in it
  const bridge = `<script src="/bridge.js" data-redline-url="${SITE}/shop/rings/gold-ring" data-redline-final="${SITE}/shop/rings/gold-ring"></script>`;
  const html = `<!doctype html><html data-redline="1"><head>${bridge}<title>Gold Ring | Fixture House</title></head><body><main><h1>Gold ring (frozen)</h1><p class="price">€ 400</p><a id="learn" href="${SITE}/education/diamonds">Learn about diamonds</a></main></body></html>`;
  expect((await page.request.post(`/api/reviews/${ring.id}/freeze`, { data: { html } })).ok()).toBeTruthy();
  await page.request.post(`/api/reviews/${ring.id}/comments`, { data: { body: "Frozen price check.", viewport_width: 1440, anchor: { selector: "main h1", fx: 0.5, fy: 0.5, px: 100, py: 100, region: null, element_label: "h1" } } });
  await open(page, home.id, "Fine jewellery, made to last");
  const loads = countLoads(page);
  await click(page, link("/shop/rings/gold-ring", ".panel "));
  await expect(frameOf(page).locator("h1")).toHaveText("Gold ring (frozen)");
  await expect(page.getByText("Frozen version of “Gold Ring”")).toBeVisible();
  await expect.poll(() => reviewId(page)).toBe(ring.id);
  await expect(page.locator("aside").getByText("Frozen price check.")).toBeVisible();
  // straight to the frozen copy: the live page was never loaded
  expect(loads).toEqual([]);

  await page.getByRole("button", { name: "Back to the live site" }).click();
  await expect(frameOf(page).locator("h1")).toHaveText("Gold ring");
  await expect(page.getByText("“Gold Ring” is frozen in Redline — its comments are on the frozen version.")).toBeVisible();
  await expect(page.locator("[data-pin]")).toHaveCount(0);
  await page.getByRole("button", { name: "Show frozen version" }).first().click();
  await expect(frameOf(page).locator("h1")).toHaveText("Gold ring (frozen)");

  // a link inside the frozen copy: browsing goes on, live
  await click(page, "#learn");
  await expect(frameOf(page).locator("h1")).toHaveText("Diamonds");
  await expect(pendingChip(page)).toBeVisible();
  await expect(page.getByText(/Frozen version of/)).toHaveCount(0);
});

test("the switch: an admin flips it in the workspace (⇧A too); an editor's read-only switch follows", async ({ page, browser }) => {
  await signIn(page, `Adm ${RUN}`);
  const p = await autoProject(page, "Switch", false);
  const home = await addPage(page, p.id, "/");
  const editor = await member(browser, page, p.id, `Edd ${RUN}`, "edit");
  await open(page, home.id, "Fine jewellery, made to last");
  await open(editor.page, home.id, "Fine jewellery, made to last");
  const sw = page.getByRole("switch", { name: "Auto pages" });
  await expect(sw).toHaveAttribute("aria-checked", "false");
  const state = editor.page.getByTestId("auto-pages-state");
  await expect(state).toHaveText("Auto pages: off");
  await expect(editor.page.getByRole("switch", { name: "Auto pages" })).toHaveCount(0);
  await state.hover();
  await expect(editor.page.getByText(/Set by a project admin\./).first()).toBeVisible();
  // ⇧A is the admin's: for the editor nothing changes
  await editor.page.keyboard.press("Shift+A");
  expect((await (await page.request.get(`/api/projects/${p.id}`)).json()).project.auto_pages).toBe(false);

  await sw.click();
  await expect(sw).toHaveAttribute("aria-checked", "true");
  await expect.poll(async () => (await (await page.request.get(`/api/projects/${p.id}`)).json()).project.auto_pages).toBe(true);
  // while the switch is off a workspace only looks once a minute — and whenever its tab comes back into view
  await editor.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(state).toHaveText("Auto pages: on", { timeout: 25_000 });
  // on for the editor too: browsing now follows
  await goTo(editor.page, "/shop");
  await expect(pendingChip(editor.page)).toBeVisible();
  await expect(editor.page.getByText(/You've left/)).toHaveCount(0);

  await page.locator("header").click({ position: { x: 600, y: 24 } });
  await page.keyboard.press("Shift+A");
  await expect(sw).toHaveAttribute("aria-checked", "false");
  await expect.poll(async () => (await (await page.request.get(`/api/projects/${p.id}`)).json()).project.auto_pages).toBe(false);
  // off again: the editor's pending page gives way to today's banner
  await expect(editor.page.getByText(/You've left the reviewed page/)).toBeVisible({ timeout: 25_000 });
  await expect(state).toHaveText("Auto pages: off");
  await editor.ctx.close();
});

test("the page switcher lists the project's pages (no saved states) and opens a page of the site right here", async ({ page }) => {
  await signIn(page, `Swi ${RUN}`);
  const p = await autoProject(page, "Switcher");
  const home = await addPage(page, p.id, "/");
  const shop = await addPage(page, p.id, "/shop");
  await page.request.patch(`/api/reviews/${shop.id}`, { data: { title: "Shop" } });
  const state = await page.request.post("/api/reviews", { data: { project_id: p.id, mode: "frozen", url: `${SITE}/`, title: "Home — menu open", html: `<html><body><h1>Menu</h1>${"<p>menu open</p>".repeat(10)}</body></html>` } });
  expect(state.status(), await state.text()).toBe(200);
  const sid = (await state.json()).review.id;
  expect((await page.request.patch(`/api/reviews/${sid}`, { data: { parent_review_id: home.id } })).ok()).toBeTruthy();
  await open(page, home.id, "Fine jewellery, made to last");
  await page.evaluate(() => ((window as unknown as { __host: Element | null }).__host = document.querySelector("header")));
  await page.getByRole("button", { name: "Pages in this project" }).click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem")).toHaveCount(3); // two pages and "Add a page / manage project"
  await expect(menu.getByText("Home — menu open")).toHaveCount(0);
  await menu.getByRole("menuitem", { name: /^Shop/ }).click();
  await expect(frameOf(page).locator("h1")).toHaveText("Shop");
  await expect.poll(() => reviewId(page)).toBe(shop.id);
  expect(await page.evaluate(() => (window as unknown as { __host: Element | null }).__host === document.querySelector("header"))).toBe(true);
});

test("a sign-in page reached by a redirect is never a page: the page is the one that was asked for", async ({ page }) => {
  await signIn(page, `Log ${RUN}`);
  // the proxy keeps a site session per account: start signed out of the fixture
  await page.request.delete(`/api/proxy/session?url=${encodeURIComponent(SITE + "/account")}`);
  const p = await autoProject(page, "Login");
  const home = await addPage(page, p.id, "/");
  await open(page, home.id, "Fine jewellery, made to last");
  await goTo(page, "/account");
  await expect(frameOf(page).locator("h1")).toHaveText("Sign in");
  await expect(page.getByText(/The site sent you to its sign-in page/)).toBeVisible();
  await expect(pendingChip(page)).toBeVisible();
  await expect(page.getByRole("button", { name: "Pages in this project" })).toHaveText("Account");
  await page.getByRole("button", { name: "Add now" }).click();
  await expect(page.getByText("Added “Account” to the project.")).toBeVisible();
  const rows = await pages(page, p.id);
  expect(rows.find((r) => r.url === `${SITE}/account`)?.title).toBe("Account");
  expect(rows.some((r) => r.url.includes("/login"))).toBe(false);
  const ix = await (await page.request.get(`/api/projects/${p.id}/pages`)).json();
  expect(Object.keys(ix.keys).some((k) => k.includes("/login"))).toBe(false);
});

test("while the project's pages are still loading, the frame's address is nobody's page: no pins, no tools, no renaming", async ({ page }) => {
  await signIn(page, `Slo ${RUN}`);
  const p = await autoProject(page, "Slow");
  const home = await addPage(page, p.id, "/");
  await page.request.post(`/api/reviews/${home.id}/comments`, { data: { body: "Home pin.", viewport_width: 1440, anchor: { selector: "main h1", fx: 0.5, fy: 0.5, px: 100, py: 100, region: null, element_label: "h1" } } });
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route("**/api/projects/*/pages", async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(`/r/${home.id}?u=${encodeURIComponent(`${SITE}/shop/rings/gold-ring`)}`);
  await expect(frameOf(page).locator("main h1")).toHaveText("Gold ring");
  await expect(page.locator("aside")).toContainText("Looking this address up in the project…");
  await page.waitForTimeout(1500);
  await expect(page.locator("[data-pin]")).toHaveCount(0);
  // the tools draw nothing on it
  await page.keyboard.press("c");
  const pt = await pointIn(page, ".price");
  await page.mouse.click(pt.x, pt.y);
  await expect(page.getByPlaceholder(/Leave a comment/)).toHaveCount(0);
  await page.keyboard.press("Shift+F");
  await expect(page.getByText("The page is still loading — try again in a moment.")).toBeVisible();
  release();
  await expect(pendingChip(page)).toBeVisible();
  await expect(page.getByRole("button", { name: "Pages in this project" })).toHaveText("Gold Ring");
  await page.unroute("**/api/projects/*/pages");
  // the opened page kept its name and its comment, and nothing was frozen or added
  const rows = await pages(page, p.id);
  expect(rows.length).toBe(1);
  expect(rows[0].mode).toBe("live");
  expect(rows[0].title).not.toBe("Gold Ring");
  expect((await commentsOn(page, home.id)).map((c) => c.body)).toEqual(["Home pin."]);
});

test("a client-side sign-in guard is never another address of a page; a sign-in screen is only added when asked", async ({ page }) => {
  await signIn(page, `Gua ${RUN}`);
  const p = await autoProject(page, "Guard");
  const home = await addPage(page, p.id, "/");
  const orders = await addPage(page, p.id, "/members/orders");
  await page.request.post(`/api/reviews/${orders.id}/comments`, { data: { body: "Orders pin.", viewport_width: 1440, anchor: { selector: "h1", fx: 0.5, fy: 0.5, px: 100, py: 100, region: null, element_label: "h1" } } });
  await open(page, orders.id, "Sign in");
  // the guard moved the address to /login: still the orders page, with the sign-in banner — and no alias
  await expect(page.getByText(/The site sent you to its sign-in page/)).toBeVisible();
  await page.waitForTimeout(2500);
  expect(reviewId(page)).toBe(orders.id);
  const keys = Object.keys((await (await page.request.get(`/api/projects/${p.id}/pages`)).json()).keys);
  expect(keys.some((k) => k.includes("/login"))).toBe(false);

  // another guarded page: its own (pending) page, never the orders page's pins
  await open(page, home.id, "Fine jewellery, made to last");
  await goTo(page, "/members/settings");
  await expect(frameOf(page).locator("h1")).toHaveText("Sign in");
  await expect(page.getByRole("button", { name: "Pages in this project" })).toHaveText("Settings");
  await expect(pendingChip(page)).toBeVisible();
  await expect(page.locator("aside").getByText("Orders pin.")).toHaveCount(0);
  expect(new URL(page.url()).searchParams.get("u")).toBe(`${SITE}/members/settings`);

  // a sign-in screen browsed to directly: commenting asks first, and keeps the comment meanwhile
  await page.request.delete(`/api/proxy/session?url=${encodeURIComponent(SITE + "/login")}`);
  await goTo(page, "/login");
  await expect(frameOf(page).locator("h1")).toHaveText("Sign in");
  await expect(pendingChip(page)).toBeVisible();
  await page.keyboard.press("c");
  const pt = await pointIn(page, "h1");
  await page.mouse.click(pt.x, pt.y);
  await page.getByPlaceholder(/Leave a comment/).fill("The form needs a show-password toggle.");
  await page.keyboard.press("Enter");
  await expect(page.getByText("This looks like a sign-in screen — add it to the project as a page anyway?")).toBeVisible();
  await expect(page.getByPlaceholder(/Leave a comment/)).toHaveValue("The form needs a show-password toggle.");
  expect((await pages(page, p.id)).length).toBe(2);
  // yes: the page is added and the comment that was waiting is sent, without sending it again
  await page.getByRole("button", { name: "Add as a page" }).click();
  await expect(pendingChip(page)).toHaveCount(0);
  await expect(page.locator("aside").getByText("The form needs a show-password toggle.")).toBeVisible();
  await expect(page.getByPlaceholder(/Leave a comment/)).toHaveCount(0);
  const login = (await pages(page, p.id)).find((r) => r.url === `${SITE}/login`)!;
  expect((await commentsOn(page, login.id)).length).toBe(1);
});

test("markup is bound to the page it was started on: a copy edit or a stroke under way when the site moves on is saved nowhere else", async ({ page }) => {
  await signIn(page, `Bnd ${RUN}`);
  const p = await autoProject(page, "Bound");
  const app = await addPage(page, p.id, "/app");
  await open(page, app.id, "Dashboard");
  const move = (path: string) =>
    frameOf(page)
      .locator("body")
      .evaluate((_, to) => {
        history.pushState({}, "", to);
        dispatchEvent(new PopStateEvent("popstate"));
      }, path);

  // a copy edit open on /app when the app's router moves on by itself
  await page.keyboard.press("t");
  const brand = await pointIn(page, "#brand", 0.2);
  await page.mouse.click(brand.x, brand.y);
  await page.keyboard.press("End");
  await page.keyboard.type(" Typed on the dashboard.");
  await move("/app/orders/7");
  await expect(page.getByText(/The page changed while you were editing, so your copy change to .* wasn't saved\./)).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy the text" })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(frameOf(page).locator("#brand")).toHaveText("Acme Orders keeps every order in one place.");

  // a stroke started on one page and finished after the router moved on
  await page.goBack();
  await expect(frameOf(page).locator("#view")).toHaveText("Dashboard");
  await expect.poll(() => reviewId(page)).toBe(app.id);
  await page.keyboard.press("d");
  const a = await pointIn(page, "#body", 0.1);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(a.x + 60, a.y + 30, { steps: 5 });
  await move("/app/orders");
  await expect(pendingChip(page)).toBeVisible();
  await page.mouse.move(a.x + 120, a.y + 60, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(1500);

  const rows = await pages(page, p.id);
  expect(rows.map((r) => r.id)).toEqual([app.id]);
  expect((await (await page.request.get(`/api/reviews/${app.id}/text-edits`)).json()).edits).toEqual([]);
  expect((await (await page.request.get(`/api/reviews/${app.id}/shapes`)).json()).shapes).toEqual([]);
});

test("when both the address asked for and the one the site lands on are pages, the one asked for opens", async ({ page }) => {
  await signIn(page, `Ask ${RUN}`);
  const p = await autoProject(page, "Asked");
  const pairs: [string, string, string][] = [
    ["/old-shop", "/shop", "Shop"],
    ["/boot", "/collections/all", "All jewellery"],
  ];
  for (const [asked, landed, heading] of pairs) {
    const a = await addPage(page, p.id, asked);
    const b = await addPage(page, p.id, landed);
    await page.request.post(`/api/reviews/${a.id}/comments`, { data: { body: `On ${asked}.`, viewport_width: 1440, anchor: { selector: "h1", fx: 0.5, fy: 0.5, px: 100, py: 100, region: null, element_label: "h1" } } });
    await page.request.post(`/api/reviews/${b.id}/comments`, { data: { body: `On ${landed}.`, viewport_width: 1440, anchor: { selector: "h1", fx: 0.5, fy: 0.5, px: 100, py: 100, region: null, element_label: "h1" } } });
    await open(page, a.id, heading);
    await page.waitForTimeout(1500);
    expect(reviewId(page)).toBe(a.id);
    await expect(page.locator("aside").getByText(`On ${asked}.`)).toBeVisible();
    await expect(page.locator("aside").getByText(`On ${landed}.`)).toHaveCount(0);
    // browsing to the other address opens its own page
    await goTo(page, landed);
    await expect.poll(() => reviewId(page)).toBe(b.id);
    await expect(page.locator("aside").getByText(`On ${landed}.`)).toBeVisible();
  }
});

test("a half-written reply comes back when its thread is opened again after the site moved on", async ({ page }) => {
  await signIn(page, `Rep ${RUN}`);
  const p = await autoProject(page, "Replies");
  const home = await addPage(page, p.id, "/");
  await page.request.post(`/api/reviews/${home.id}/comments`, { data: { body: "Hero needs air.", viewport_width: 1440, anchor: { selector: "main h1", fx: 0.5, fy: 0.5, px: 100, py: 100, region: null, element_label: "h1" } } });
  await open(page, home.id, "Fine jewellery, made to last");
  await page.locator("aside").getByText("Hero needs air.").click();
  await page.getByPlaceholder("Reply…").fill("Agreed, and the subtitle too");
  await goTo(page, "/about");
  await expect(pendingChip(page)).toBeVisible();
  await expect(page.getByPlaceholder("Reply…")).toHaveCount(0);
  await page.goBack();
  await expect.poll(() => reviewId(page)).toBe(home.id);
  await page.locator("aside").getByText("Hero needs air.").click();
  await expect(page.getByPlaceholder("Reply…")).toHaveValue("Agreed, and the subtitle too");
});

test("only a sign-in form that is the point of the page asks first: a hidden header login or a far-down account field doesn't", async ({ page }) => {
  await signIn(page, `Hid ${RUN}`);
  const p = await autoProject(page, "Hidden login");
  const store = await addPage(page, p.id, "/store");
  await open(page, store.id, "Store");
  await click(page, "#to-rings");
  await expect(frameOf(page).locator("h1")).toHaveText("Rings");
  await comment(page, "h1", "Rings need bigger photos.");
  await expect(page.getByText(/looks like a sign-in screen/)).toHaveCount(0);
  await goTo(page, "/checkout");
  await expect(frameOf(page).locator("h1")).toHaveText("Checkout");
  await comment(page, "h1", "Show the total first.");
  await expect(page.getByText(/looks like a sign-in screen/)).toHaveCount(0);
  await expect(page.getByText(/The site sent you to its sign-in page/)).toHaveCount(0);
  expect((await pages(page, p.id)).map((r) => new URL(r.url).pathname).sort()).toEqual(["/checkout", "/store", "/store/rings"]);
});

test("a thread action that returns after the site moved on never shows on the next page", async ({ page }) => {
  await signIn(page, `Thr ${RUN}`);
  const p = await autoProject(page, "Thread race");
  const app = await addPage(page, p.id, "/app");
  const orders = await addPage(page, p.id, "/app/orders");
  const c = (await (await page.request.post(`/api/reviews/${app.id}/comments`, { data: { body: "App thread.", viewport_width: 1440, anchor: { selector: "#view", fx: 0.5, fy: 0.5, px: 100, py: 100, region: null, element_label: "h1" } } })).json()).comment;
  await page.goto(`/r/${app.id}?c=${c.id}`);
  await expect(frameOf(page).locator("#view")).toHaveText("Dashboard");
  const resolve = page.getByRole("button", { name: /Mark as resolved/ }).first();
  await expect(resolve).toBeVisible();
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  await page.route("**/api/comments/**", async (route) => {
    await held;
    await route.continue().catch(() => {});
  });
  await resolve.click();
  await frameOf(page)
    .locator("body")
    .evaluate(() => {
      history.pushState({}, "", "/app/orders");
      dispatchEvent(new PopStateEvent("popstate"));
    });
  await expect.poll(() => reviewId(page)).toBe(orders.id);
  release();
  await page.waitForTimeout(1500);
  await expect(page.locator("aside").getByText("App thread.")).toHaveCount(0);
  await expect(page.locator("[data-pin]")).toHaveCount(0);
  await page.unroute("**/api/comments/**");
  // back on /app the thread is there, resolved
  await page.goBack();
  await expect.poll(() => reviewId(page)).toBe(app.id);
  expect((await commentsOn(page, app.id)).length).toBe(1);
});

test("a recording and an attached image belong to the comment's page", async ({ page }) => {
  // No screen to share in a test, whichever Chromium runs it: sharing is refused at once (the full browser
  // would otherwise open a picker nobody can answer, and the recording would never settle).
  await page.addInitScript(() => {
    const refuse = () => Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
    Object.defineProperty(navigator, "mediaDevices", { value: { getDisplayMedia: refuse }, configurable: true });
  });
  await signIn(page, `Att ${RUN}`);
  const p = await autoProject(page, "Attachments");
  const home = await addPage(page, p.id, "/");
  await open(page, home.id, "Fine jewellery, made to last");
  await expect(page.getByRole("button", { name: "Pages in this project" })).toHaveText("Home");
  // a draft started on the home page; the site moves on; recording is checked against the home page
  await page.keyboard.press("c");
  let pt = await pointIn(page, "main h1");
  await page.mouse.click(pt.x, pt.y);
  await page.getByPlaceholder(/Leave a comment/).fill("Recording for home.");
  await goTo(page, "/about");
  await expect(pendingChip(page)).toBeVisible();
  const asked = page.waitForRequest((r) => /\/api\/reviews\/[^/]+\/recordings/.test(r.url()));
  await page.getByRole("button", { name: "Record screen" }).click();
  expect((await asked).url()).toContain(`/api/reviews/${home.id}/recordings`);
  // (headless has no screen to share) — the draft is let go
  await page.keyboard.press("Escape");
  await expect(page.getByPlaceholder(/Leave a comment/)).toHaveCount(0);
  expect((await pages(page, p.id)).length).toBe(1);

  // an image attached on a page not in the project yet: the page is added and the image uploaded to it
  await goTo(page, "/education/diamonds");
  await expect(frameOf(page).locator("h1")).toHaveText("Diamonds");
  await page.keyboard.press("c");
  pt = await pointIn(page, "main h1");
  await page.mouse.click(pt.x, pt.y);
  await page.getByPlaceholder(/Leave a comment/).fill("See the screenshot.");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==", "base64");
  await page.locator('input[type="file"]').first().setInputFiles({ name: "shot.png", mimeType: "image/png", buffer: png });
  await expect(page.getByText("Added “Diamonds” to Education.")).toBeVisible();
  await expect(page.locator('img[alt="shot.png"]')).toHaveAttribute("src", /^(?!data:)/);
  await page.getByPlaceholder(/Leave a comment/).press("Enter");
  await expect(page.locator("aside").getByText("See the screenshot.")).toBeVisible();
  const diamonds = (await pages(page, p.id)).find((r) => r.url === `${SITE}/education/diamonds`)!;
  const made = (await (await page.request.get(`/api/reviews/${diamonds.id}/comments`)).json()).comments as { attachments: { url: string }[] }[];
  expect(made[0].attachments.length).toBe(1);
  expect(made[0].attachments[0].url.startsWith("data:")).toBe(false);
});

test("merging the page browsed into: an idle workspace follows to the page it went into; one with a comment half-written waits with a bar and takes the text along", async ({ page, browser }) => {
  await signIn(page, `Merged ${RUN}`);
  const p = await autoProject(page, "Merged");
  const home = await addPage(page, p.id, "/");
  const shop = await addPage(page, p.id, "/shop");
  const gold = await addPage(page, p.id, "/shop/rings/gold-ring");
  const silver = await addPage(page, p.id, "/shop/rings/silver-ring");
  // a teammate merges, from the project page or anywhere
  const { ctx, page: mate } = await member(browser, page, p.id, `Mate ${RUN}`, "edit");
  const merge = async (source: string, into: string) => expect((await mate.request.post(`/api/reviews/${source}/merge`, { data: { into, confirm: true } })).status()).toBe(200);

  // idle: browsed from Home into Shop, Shop is merged into Gold Ring — the workspace goes there and says so
  await open(page, home.id, "Fine jewellery, made to last");
  await click(page, link("/shop", ".mega > ul > li > "));
  await expect(frameOf(page).locator("h1")).toHaveText("Shop");
  await expect(page).toHaveURL(new RegExp(`/r/${shop.id}$`));
  await merge(shop.id, gold.id);
  await expect(page).toHaveURL(new RegExp(`/r/${gold.id}$`), { timeout: 15_000 });
  await expect(page.getByText(/was merged into this page\./)).toBeVisible();

  // writing: browsed into Silver Ring with a comment half-written — a bar, no jump; "Go there" takes the text along
  await click(page, link("/shop/rings/silver-ring", ".panel "));
  await expect(frameOf(page).locator("h1")).toHaveText("Silver ring");
  await expect(page).toHaveURL(new RegExp(`/r/${silver.id}$`));
  await page.keyboard.press("c");
  const pt = await pointIn(page, "main > h1");
  await page.mouse.click(pt.x, pt.y);
  const words = `Half-written on silver ${RUN}`;
  await page.getByPlaceholder(/Leave a comment/).fill(words);
  await merge(silver.id, gold.id);
  const bar = page.getByTestId("merged-away");
  await expect(bar).toContainText("What you're writing goes along.", { timeout: 15_000 });
  await page.waitForTimeout(4500);
  await expect(page).toHaveURL(new RegExp(`/r/${silver.id}$`));
  await bar.getByRole("button", { name: "Go there" }).click();
  await expect(page).toHaveURL(new RegExp(`/r/${gold.id}$`));
  await expect(page.getByPlaceholder(/Leave a comment/)).toHaveValue(words);
  // the carried draft is bound to the page it arrived on: browsing on before sending doesn't move it
  await goTo(page, "/about");
  await expect(frameOf(page).locator("h1")).toHaveText("About us");
  await expect(page.getByText(/^Saves to “.+”, where you started it$/)).toBeVisible();
  await page.getByPlaceholder(/Leave a comment/).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByPlaceholder(/Leave a comment/)).toHaveCount(0);
  await expect.poll(async () => (await commentsOn(page, gold.id)).map((c) => c.body)).toContain(words);
  expect((await pages(page, p.id)).some((r) => r.url.endsWith("/about"))).toBe(false);
  await ctx.close();
});

test("a draft bound to a page that is merged while the reviewer is elsewhere is re-pointed before it is sent", async ({ page, browser }) => {
  await signIn(page, `Repoint ${RUN}`);
  const p = await autoProject(page, "Repoint");
  const home = await addPage(page, p.id, "/");
  const gold = await addPage(page, p.id, "/shop/rings/gold-ring");
  const { ctx, page: mate } = await member(browser, page, p.id, `Rmate ${RUN}`, "edit");
  await open(page, home.id, "Fine jewellery, made to last");
  // a comment started on Home, then the site moves on to Shop (not in the project yet)
  await page.keyboard.press("c");
  const pt = await pointIn(page, "main h1");
  await page.mouse.click(pt.x, pt.y);
  const words = `Started on home ${RUN}`;
  await page.getByPlaceholder(/Leave a comment/).fill(words);
  await goTo(page, "/shop");
  await expect(frameOf(page).locator("h1")).toHaveText("Shop");
  // meanwhile Home is merged into Gold Ring: the next page index tells the draft, before any send
  expect((await mate.request.post(`/api/reviews/${home.id}/merge`, { data: { into: gold.id, confirm: true } })).status()).toBe(200);
  await expect(page.getByText(/was merged into “.+” — your comment goes there\./)).toBeVisible({ timeout: 25_000 });
  await page.getByPlaceholder(/Leave a comment/).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByPlaceholder(/Leave a comment/)).toHaveCount(0);
  await expect.poll(async () => (await commentsOn(page, gold.id)).map((c) => c.body)).toContain(words);
  await ctx.close();
});
