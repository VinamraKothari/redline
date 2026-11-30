import { promises as fs } from "node:fs";
import path from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { FIXTURE, createProject, signIn } from "./helpers";

/**
 * Auto pages, phase A (docs/auto-pages.md): one page per address and
 * project, folders that follow the address, saved states from before tabs
 * turned into tabs, and the switch. Against the "Fixture House" site of
 * tests/fixtures/server.py, through the API — the workspace that browses
 * and adds pages as you comment comes later. The local store is what runs
 * here; the Supabase adapter's tolerance of a database without migration 012
 * can't be exercised.
 */

// helpers.ts derives the user id from the first twelve hex-ish characters of the name (other letters
// count as 0), so names are short, differ in those characters, and the fast-changing digits of the stamp
// come right after (the file can run again on a kept .data)
const RUN = Date.now().toString(16).split("").reverse().join("");
const SITE = new URL(FIXTURE).origin;
/** the same fixture server under another host name: another website */
const OTHER = SITE.replace("localhost", "127.0.0.1");
const TITLE = (name: string) => `${name} | Fixture House`;

type Review = { id: string; url: string; title: string; folder_id?: string | null; mode: string; kind?: string | null; parent_review_id?: string | null; auto_created?: boolean; snapshot_path?: string | null };
type Folder = { id: string; name: string; parent_id: string | null; auto_key?: string | null };
type Ensured = { review: Review; existing: boolean; folders: { id: string; name: string }[] };

async function autoProject(page: Page, name: string) {
  const project = await createProject(page, name);
  const res = await page.request.patch(`/api/projects/${project.id}`, { data: { auto_pages: true } });
  expect(res.status(), await res.text()).toBe(200);
  return project;
}

async function ensure(req: APIRequestContext, projectId: string, url: string, title?: string): Promise<Ensured> {
  // what the workspace reads from the page: its title and og:site_name
  const res = await req.post(`/api/projects/${projectId}/pages/ensure`, { data: { url, start: `${SITE}/`, title, site_name: "Fixture House", viewport: 1440 } });
  expect(res.status(), await res.text()).toBe(200);
  return res.json();
}

async function addPage(req: APIRequestContext, projectId: string, url: string, extra: Record<string, unknown> = {}) {
  const res = await req.post("/api/reviews", { data: { project_id: projectId, url, viewport: 1440, ...extra } });
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()) as { review: Review; existing: boolean };
}

const STORE = path.join(process.cwd(), ".data", "redline.json");
/** Changes rows of the local store directly, under the app's own lock file (see src/lib/db/local.ts). */
type StoredEvent = { project_id: string; review_id: string; action: string; actor_id: string | null; details: Record<string, unknown>; at: string };
async function inStore(change: (store: { reviews: Record<string, Review>; pageKeys: Record<string, { review_id: string }>; pageEvents: StoredEvent[] }) => void) {
  const lock = path.join(process.cwd(), ".data", "redline.lock");
  for (let i = 0; ; i++) {
    try {
      await (await fs.open(lock, "wx")).close();
      break;
    } catch {
      if (i > 500) throw new Error("the store stayed locked");
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  try {
    const store = JSON.parse(await fs.readFile(STORE, "utf8"));
    change(store);
    await fs.writeFile(STORE, JSON.stringify(store, null, 1), "utf8");
  } finally {
    await fs.unlink(lock).catch(() => {});
  }
}

/** A frozen page of its own whose url is the page it was captured from (⇧P, "Save this state as a new page"). */
async function newCapture(req: APIRequestContext, projectId: string, url: string, title: string, folder_id?: string) {
  const res = await req.post("/api/reviews", { data: { project_id: projectId, mode: "frozen", url, title, folder_id, html: `<html><body><h1>${title}</h1>${"<p>menu open</p>".repeat(10)}</body></html>` } });
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()).review as Review;
}
/**
 * A ⇧P capture as it was made before tabs: since migration 012 every new row
 * says it is a page (`kind`), so the test takes that away again — the row then
 * looks exactly like one from before the migration.
 */
async function capture(req: APIRequestContext, projectId: string, url: string, title: string, folder_id?: string) {
  const r = await newCapture(req, projectId, url, title, folder_id);
  expect(r.kind).toBe("page");
  await inStore((store) => {
    delete store.reviews[r.id].kind;
  });
  return { ...r, kind: undefined };
}

async function project(req: APIRequestContext, id: string) {
  const res = await req.get(`/api/projects/${id}`);
  expect(res.status()).toBe(200);
  return (await res.json()) as { project: { auto_pages: boolean }; features: { auto: boolean; states: boolean }; reviews: Review[]; folders: Folder[]; counts: Record<string, { open: number }> };
}

const review = async (req: APIRequestContext, id: string) => (await (await req.get(`/api/reviews/${id}`)).json()) as { review: Review; comments: { id: string; body: string }[]; shapes: { id: string }[] };

const anchor = { selector: "h1", fx: 0.5, fy: 0.5, px: 300, py: 120 };
async function comment(req: APIRequestContext, reviewId: string, body: string) {
  const res = await req.post(`/api/reviews/${reviewId}/comments`, { data: { body, viewport_width: 1440, anchor } });
  expect(res.ok()).toBeTruthy();
  return (await res.json()).comment as { id: string };
}

/** What the local store logged about pages (the page_events table on Supabase). */
async function pageEvents(reviewId: string): Promise<{ action: string; review_id: string; details: Record<string, unknown> }[]> {
  const store = JSON.parse(await fs.readFile(STORE, "utf8")) as { pageEvents?: { action: string; review_id: string; details: Record<string, unknown> }[] };
  return (store.pageEvents ?? []).filter((e) => e.review_id === reviewId);
}

test("ensure: an address gets one page, named after the site, filed in Shop › Rings — the folders made once; a section's page goes inside its folder", async ({ page }) => {
  await signIn(page);
  const p = await autoProject(page, "House auto");

  const gold = await ensure(page.request, p.id, `${SITE}/shop/rings/gold-ring`, TITLE("Gold Ring"));
  expect(gold.existing).toBe(false);
  expect(gold.review.title).toBe("Gold Ring");
  expect(gold.review.auto_created).toBe(true);
  expect(gold.folders.map((f) => f.name)).toEqual(["Shop", "Rings"]);
  expect(gold.review.folder_id).toBe(gold.folders[1].id);

  // the same address again — and the way people and sites write it differently — is the same page
  for (const url of [`${SITE}/shop/rings/gold-ring`, `${SITE}/shop/rings/gold-ring/`, `${SITE}/shop/rings/gold-ring?sort=price`, `${SITE}/shop/rings/gold-ring?utm_source=mail#reviews`, SITE.replace("localhost", "www.localhost") + "/shop/rings/gold-ring"]) {
    const again = await ensure(page.request, p.id, url, "Something else");
    expect(again.existing, url).toBe(true);
    expect(again.review.id).toBe(gold.review.id);
    expect(again.review.title).toBe("Gold Ring");
  }

  const silver = await ensure(page.request, p.id, `${SITE}/shop/rings/silver-ring`, TITLE("Silver Ring"));
  expect(silver.existing).toBe(false);
  expect(silver.review.folder_id).toBe(gold.review.folder_id);
  const shop = await ensure(page.request, p.id, `${SITE}/shop`, TITLE("Shop"));
  expect(shop.review.folder_id).toBe(gold.folders[0].id);
  expect(shop.folders.map((f) => f.name)).toEqual(["Shop"]);
  // ids and one-letter prefixes are not folders; the root page is "Home"
  expect((await ensure(page.request, p.id, `${SITE}/p/12345`, TITLE("Order 12345"))).review.folder_id ?? null).toBeNull();
  const home = await ensure(page.request, p.id, `${SITE}/`, "Fixture House");
  expect(home.review.title).toBe("Home");
  expect(home.review.folder_id ?? null).toBeNull();

  const { folders, reviews } = await project(page.request, p.id);
  expect(folders.map((f) => `${f.name}:${f.auto_key}`).sort()).toEqual(["Rings:/shop/rings", "Shop:/shop"]);
  expect(folders.find((f) => f.name === "Rings")!.parent_id).toBe(folders.find((f) => f.name === "Shop")!.id);
  expect(reviews).toHaveLength(5);

  // the manual way in answers with the same page, untouched
  const manual = await addPage(page.request, p.id, `${SITE}/shop/rings/gold-ring?utm_campaign=x`, { title: "Renamed", folder_id: null });
  expect(manual.existing).toBe(true);
  expect(manual.review.id).toBe(gold.review.id);
  expect(manual.review.folder_id).toBe(gold.review.folder_id);
  expect(manual.review.title).toBe("Gold Ring");

  // the index the workspace resolves against
  const index = await (await page.request.get(`/api/projects/${p.id}/pages`)).json();
  expect(index.auto_pages).toBe(true);
  expect(index.features).toEqual({ auto: true, states: true, merge: true, copy: true });
  const row = index.pages.find((r: { id: string }) => r.id === gold.review.id);
  expect(row).toMatchObject({ key: new URL(SITE).host + "/shop/rings/gold-ring", matchable: true, folder_path: ["Shop", "Rings"], mode: "live", kind: "page", auto_created: true });
  expect(index.keys[new URL(SITE).host + "/shop/rings/gold-ring"]).toBe(gold.review.id);
});

test("ten reviewers adding the same new address at once get one page and one folder", async ({ page }) => {
  await signIn(page);
  const p = await autoProject(page, "House race");
  const all = await Promise.all(Array.from({ length: 10 }, () => ensure(page.request, p.id, `${SITE}/education/diamonds`, TITLE("Diamonds"))));
  const ids = new Set(all.map((r) => r.review.id));
  expect(ids.size).toBe(1);
  expect(all.filter((r) => !r.existing)).toHaveLength(1);
  const { reviews, folders } = await project(page.request, p.id);
  expect(reviews.map((r) => r.id)).toEqual([...ids]);
  expect(folders.map((f) => f.name)).toEqual(["Education"]);
  // and the same through the add-page box, in parallel with Auto pages
  const mixed = await Promise.all([
    ...Array.from({ length: 4 }, () => addPage(page.request, p.id, `${SITE}/about/team`)),
    ...Array.from({ length: 4 }, () => ensure(page.request, p.id, `${SITE}/about/team`, TITLE("Team"))),
  ]);
  expect(new Set(mixed.map((r) => r.review.id)).size).toBe(1);
  expect((await project(page.request, p.id)).reviews).toHaveLength(2);
});

test("/about stays at the root until /about/team makes “About” — then it moves in with its comments, unless a person had moved or added it", async ({ page }) => {
  await signIn(page);
  const p = await autoProject(page, "House about");
  const about = (await ensure(page.request, p.id, `${SITE}/about`, TITLE("About"))).review;
  expect(about.folder_id ?? null).toBeNull();
  const note = await comment(page.request, about.id, "Typo in the second paragraph");
  const team = await ensure(page.request, p.id, `${SITE}/about/team`, TITLE("Team"));
  expect(team.folders.map((f) => f.name)).toEqual(["About"]);
  const moved = await review(page.request, about.id);
  expect(moved.review.folder_id).toBe(team.folders[0].id);
  expect(moved.comments.map((c) => c.id)).toEqual([note.id]);
  expect((await pageEvents(about.id)).map((e) => e.action)).toEqual(["page.file"]);

  // a person moved the auto page elsewhere: it stays there
  const q = await autoProject(page, "House about moved");
  const misc = (await (await page.request.post(`/api/projects/${q.id}/folders`, { data: { name: "Misc" } })).json()).folder as Folder;
  const about2 = (await ensure(page.request, q.id, `${SITE}/about`, TITLE("About"))).review;
  await page.request.patch(`/api/reviews/${about2.id}`, { data: { folder_id: misc.id } });
  await ensure(page.request, q.id, `${SITE}/about/team`, TITLE("Team"));
  expect((await review(page.request, about2.id)).review.folder_id).toBe(misc.id);

  // a page a person added is never moved
  const r = await autoProject(page, "House about manual");
  const about3 = (await addPage(page.request, r.id, `${SITE}/about`)).review;
  const team3 = await ensure(page.request, r.id, `${SITE}/about/team`, TITLE("Team"));
  expect(team3.folders.map((f) => f.name)).toEqual(["About"]);
  expect((await review(page.request, about3.id)).review.folder_id ?? null).toBeNull();
});

test("a renamed or moved folder still receives the next page; a manual page elsewhere is matched and stays put", async ({ page }) => {
  await signIn(page);
  const p = await autoProject(page, "House folders");
  const gold = await ensure(page.request, p.id, `${SITE}/shop/rings/gold-ring`, TITLE("Gold Ring"));
  const [shop, rings] = gold.folders;
  const catalog = (await (await page.request.post(`/api/projects/${p.id}/folders`, { data: { name: "Catalog" } })).json()).folder as Folder;
  expect((await page.request.patch(`/api/projects/${p.id}/folders/${rings.id}`, { data: { name: "Ringe" } })).ok()).toBeTruthy();
  expect((await page.request.patch(`/api/projects/${p.id}/folders/${shop.id}`, { data: { parent_id: catalog.id } })).ok()).toBeTruthy();
  const silver = await ensure(page.request, p.id, `${SITE}/shop/rings/silver-ring`, TITLE("Silver Ring"));
  expect(silver.review.folder_id).toBe(rings.id);
  expect(silver.folders.map((f) => f.name)).toEqual(["Catalog", "Shop", "Ringe"]);
  expect((await project(page.request, p.id)).folders).toHaveLength(3);

  // a folder somebody made by hand with the section's name, in the right place, is the one Auto pages uses
  const q = await autoProject(page, "House hand-made");
  const mine = (await (await page.request.post(`/api/projects/${q.id}/folders`, { data: { name: "education" } })).json()).folder as Folder;
  expect((await ensure(page.request, q.id, `${SITE}/education/diamonds`, TITLE("Diamonds"))).review.folder_id).toBe(mine.id);
  expect((await project(page.request, q.id)).folders.map((f) => `${f.name}:${f.auto_key}`)).toEqual(["education:/education"]);

  // a page someone added by hand, in a folder of their choosing, is the page — not moved, no folders made
  const r = await autoProject(page, "House manual");
  const misc = (await (await page.request.post(`/api/projects/${r.id}/folders`, { data: { name: "Misc" } })).json()).folder as Folder;
  const manual = (await addPage(page.request, r.id, `${SITE}/shop/rings/gold-ring`, { folder_id: misc.id })).review;
  const found = await ensure(page.request, r.id, `${SITE}/shop/rings/gold-ring`, TITLE("Gold Ring"));
  expect(found.existing).toBe(true);
  expect(found.review.id).toBe(manual.id);
  expect(found.review.folder_id).toBe(misc.id);
  expect((await project(page.request, r.id)).folders.map((f) => f.name)).toEqual(["Misc"]);
});

test("the add-page box: ?, a trailing slash, www. and http/https open the existing page; another host is another page; Auto pages never leaves the start website", async ({ page }) => {
  await signIn(page);
  const p = await createProject(page, "House manual dedupe");
  const shop = await addPage(page.request, p.id, `${SITE}/shop`);
  expect(shop.existing).toBe(false);
  for (const url of [`${SITE}/shop?sort=x`, `${SITE}/shop/?utm_source=newsletter`, `${SITE}/shop#top`, SITE.replace("localhost", "www.localhost") + "/shop", `${SITE}/shop/index.html`]) {
    const again = await addPage(page.request, p.id, url);
    expect(again.existing, url).toBe(true);
    expect(again.review.id).toBe(shop.review.id);
  }
  const other = await addPage(page.request, p.id, `${OTHER}/shop`);
  expect(other.existing).toBe(false);
  expect(other.review.id).not.toBe(shop.review.id);
  // the same address in another project is that project's own page
  const q = await createProject(page, "House elsewhere");
  expect((await addPage(page.request, q.id, `${SITE}/shop`)).existing).toBe(false);

  // ensure refuses a page on another website than the one the reviewer started on (D1)
  const auto = await autoProject(page, "House offsite");
  const off = await page.request.post(`/api/projects/${auto.id}/pages/ensure`, { data: { url: `${OTHER}/shop`, start: `${SITE}/` } });
  expect(off.status()).toBe(400);
  expect((await project(page.request, auto.id)).reviews).toHaveLength(0);
  // an address the site redirected to is an alias of the page it was opened as
  const shop2 = await ensure(page.request, auto.id, `${SITE}/shop`, TITLE("Shop"));
  const alias = await (await page.request.post(`/api/projects/${auto.id}/pages/alias`, { data: { url: `${SITE}/old-shop`, review_id: shop2.review.id } })).json();
  expect(alias).toEqual({ review_id: shop2.review.id, claimed: true });
  expect((await ensure(page.request, auto.id, `${SITE}/old-shop`)).review.id).toBe(shop2.review.id);
  // an address that already has its own page keeps it
  const team = await ensure(page.request, auto.id, `${SITE}/about/team`, TITLE("Team"));
  expect(await (await page.request.post(`/api/projects/${auto.id}/pages/alias`, { data: { url: `${SITE}/about/team`, review_id: shop2.review.id } })).json()).toEqual({ review_id: team.review.id, claimed: false });
  expect((await page.request.post(`/api/projects/${auto.id}/pages/alias`, { data: { url: `${OTHER}/shop`, review_id: shop2.review.id } })).status()).toBe(400);
});

test("an alias never takes an address that already has a page — claimed or not, as every page from before migration 012 is", async ({ page }) => {
  await signIn(page);
  const p = await autoProject(page, "House alias");
  const shop = (await addPage(page.request, p.id, `${SITE}/shop`)).review;
  await comment(page.request, shop.id, "On the shop page");
  const old = (await addPage(page.request, p.id, `${SITE}/old-shop`)).review;
  // /shop as a page from before the migration: no claim on its address
  await inStore((store) => {
    for (const [k, row] of Object.entries(store.pageKeys)) if (row.review_id === shop.id) delete store.pageKeys[k];
  });
  const alias = await page.request.post(`/api/projects/${p.id}/pages/alias`, { data: { url: `${SITE}/shop`, review_id: old.id } });
  expect(await alias.json()).toEqual({ review_id: shop.id, claimed: false });
  expect((await addPage(page.request, p.id, `${SITE}/shop`)).review.id).toBe(shop.id);
  expect((await ensure(page.request, p.id, `${SITE}/shop`)).review.id).toBe(shop.id);
  expect((await review(page.request, shop.id)).comments).toHaveLength(1);
});

test("a page moved away and back by a person, or whose folder was deleted around it, is never moved into a new section folder", async ({ page }) => {
  await signIn(page);
  const p = await autoProject(page, "House placed");
  const x = (await (await page.request.post(`/api/projects/${p.id}/folders`, { data: { name: "Somewhere" } })).json()).folder as Folder;
  const about = (await ensure(page.request, p.id, `${SITE}/about`, TITLE("About"))).review;
  expect((await page.request.patch(`/api/reviews/${about.id}`, { data: { folder_id: x.id } })).ok()).toBeTruthy();
  expect((await page.request.patch(`/api/reviews/${about.id}`, { data: { folder_id: null } })).ok()).toBeTruthy();
  const team = await ensure(page.request, p.id, `${SITE}/about/team`, TITLE("Team"));
  expect(team.folders.map((f) => f.name)).toEqual(["About"]);
  expect((await review(page.request, about.id)).review.folder_id ?? null).toBeNull();
  expect(await pageEvents(about.id)).toEqual([]);

  // the section folder of /education/diamonds is deleted (its pages kept): the page now sits at the root, put there by a person's choice
  const diamonds = await ensure(page.request, p.id, `${SITE}/education/diamonds`, TITLE("Diamonds"));
  expect((await page.request.delete(`/api/projects/${p.id}/folders/${diamonds.folders[0].id}?contents=move`)).ok()).toBeTruthy();
  expect((await review(page.request, diamonds.review.id)).review.folder_id ?? null).toBeNull();
  const cut = await ensure(page.request, p.id, `${SITE}/education/diamonds/cut`, TITLE("Cut"));
  expect(cut.folders.map((f) => f.name)).toEqual(["Education", "Diamonds"]);
  expect((await review(page.request, diamonds.review.id)).review.folder_id ?? null).toBeNull();
});

test("ensure needs the address the review started on and never adds a page of another website; new pages leave tracking parameters behind", async ({ page }) => {
  await signIn(page);
  const p = await autoProject(page, "House start");
  const ask = (data: Record<string, unknown>) => page.request.post(`/api/projects/${p.id}/pages/ensure`, { data });
  expect((await ask({ url: `${SITE}/shop` })).status()).toBe(400);
  expect((await ask({ url: `${SITE}/shop`, start: "" })).status()).toBe(400);
  expect((await ask({ url: `${OTHER}/shop`, start: `${SITE}/shop/rings/gold-ring` })).status()).toBe(400);
  expect((await ask({ url: `${SITE}/shop`, start: SITE.replace("localhost", "www.localhost") + "/" })).status()).toBe(200);
  expect((await project(page.request, p.id)).reviews).toHaveLength(1);

  const gold = await ensure(page.request, p.id, `${SITE}/shop/rings/gold-ring?utm_source=mail&utm_medium=email&color=gold&fbclid=x`, TITLE("Gold Ring"));
  expect(gold.review.url).toBe(`${SITE}/shop/rings/gold-ring?color=gold`);
  const manual = await addPage(page.request, p.id, `${SITE}/about?gclid=1&utm_campaign=spring`);
  expect(manual.review.url).toBe(`${SITE}/about`);
});

test("viewers' visits change nothing; an editor's turn saved states into tabs, and the project says how many", async ({ page, browser }) => {
  await signIn(page, `Ob ${RUN}`);
  const p = await createProject(page, "House viewer visits");
  const shop = (await addPage(page.request, p.id, `${SITE}/shop`)).review;
  const state = await capture(page.request, p.id, `${SITE}/shop`, "Shop — menu open");
  // a capture made now says it is a page: it is never taken for a saved state from before tabs
  const fresh = await newCapture(page.request, p.id, `${SITE}/shop`, "Shop — saved as its own page");
  const ctx = await browser.newContext();
  const viewer = await ctx.newPage();
  const vi = await signIn(viewer, `Vc ${RUN}`);
  await page.request.post(`/api/projects/${p.id}/members`, { data: { email: vi.email, role: "view" } });
  for (const url of [`/api/projects/${p.id}`, `/api/projects/${p.id}/pages`]) expect((await viewer.request.get(url)).ok()).toBeTruthy();
  expect((await review(page.request, state.id)).review.kind ?? null).toBeNull();
  expect(await pageEvents(state.id)).toEqual([]);
  expect((await (await viewer.request.get(`/api/projects/${p.id}`)).json()).adopted_states).toEqual([]);

  const after = await (await page.request.get(`/api/projects/${p.id}`)).json();
  expect(after.adopted_states).toEqual([state.id]);
  expect(after.reviews.find((r: Review) => r.id === state.id)).toMatchObject({ kind: "state", parent_review_id: shop.id });
  const own = after.reviews.find((r: Review) => r.id === fresh.id) as Review;
  expect([own.kind, own.parent_review_id ?? null]).toEqual(["page", null]);
  expect((await (await viewer.request.get(`/api/projects/${p.id}`)).json()).adopted_states).toEqual([state.id]);
  // the projects list counts pages, not their tabs
  const listed = (await (await page.request.get("/api/projects")).json()).projects.find((x: { id: string }) => x.id === p.id);
  expect(listed.review_count).toBe(2);
  await ctx.close();
});

test("roles: viewers can't add pages, only admins flip the switch, ensure waits for the switch", async ({ page, browser }) => {
  await signIn(page, `Ada ${RUN}`);
  const p = await createProject(page, "House roles");
  const ctx = await browser.newContext();
  const editor = await ctx.newPage();
  const ed = await signIn(editor, `Ed ${RUN}`);
  const vctx = await browser.newContext();
  const viewer = await vctx.newPage();
  const vi = await signIn(viewer, `Vi ${RUN}`);
  for (const [who, role] of [[ed, "edit"], [vi, "view"]] as const) expect((await page.request.post(`/api/projects/${p.id}/members`, { data: { email: who.email, role } })).ok()).toBeTruthy();

  // off: nothing is added automatically
  expect((await editor.request.post(`/api/projects/${p.id}/pages/ensure`, { data: { url: `${SITE}/shop`, start: `${SITE}/` } })).status()).toBe(409);
  // the switch is the admin's
  expect((await editor.request.patch(`/api/projects/${p.id}`, { data: { auto_pages: true } })).status()).toBe(403);
  expect((await viewer.request.patch(`/api/projects/${p.id}`, { data: { auto_pages: true } })).status()).toBe(403);
  expect((await project(editor.request, p.id)).project.auto_pages).toBe(false);
  expect((await page.request.patch(`/api/projects/${p.id}`, { data: { auto_pages: "yes" } })).status()).toBe(400);
  expect((await page.request.patch(`/api/projects/${p.id}`, { data: { auto_pages: true } })).status()).toBe(200);
  expect((await project(editor.request, p.id)).project.auto_pages).toBe(true);
  expect((await project(viewer.request, p.id)).project.auto_pages).toBe(true);
  // renaming still works as before
  expect((await page.request.patch(`/api/projects/${p.id}`, { data: { name: "House roles 2" } })).status()).toBe(200);

  // editors add pages; viewers follow but never create
  const made = await ensure(editor.request, p.id, `${SITE}/shop`, TITLE("Shop"));
  expect(made.existing).toBe(false);
  expect((await viewer.request.post(`/api/projects/${p.id}/pages/ensure`, { data: { url: `${SITE}/about`, start: `${SITE}/` } })).status()).toBe(403);
  expect((await viewer.request.post(`/api/projects/${p.id}/pages/ensure`, { data: { url: `${SITE}/shop`, start: `${SITE}/` } })).status()).toBe(403);
  expect((await viewer.request.post("/api/reviews", { data: { project_id: p.id, url: `${SITE}/about` } })).status()).toBe(403);
  expect((await viewer.request.post(`/api/projects/${p.id}/pages/alias`, { data: { url: `${SITE}/old-shop`, review_id: made.review.id } })).status()).toBe(403);
  const index = await viewer.request.get(`/api/projects/${p.id}/pages`);
  expect(index.status()).toBe(200);
  expect((await index.json()).pages.map((r: { id: string }) => r.id)).toEqual([made.review.id]);
  // the switch off again: ensure stops
  await page.request.patch(`/api/projects/${p.id}`, { data: { auto_pages: false } });
  expect((await editor.request.post(`/api/projects/${p.id}/pages/ensure`, { data: { url: `${SITE}/about`, start: `${SITE}/` } })).status()).toBe(409);
  await ctx.close();
  await vctx.close();
});

test("Free plan: the fourth page meets the paywall, an address the project already has still opens", async ({ page }) => {
  await signIn(page, `Fi ${RUN}`);
  await page.request.get("/api/billing/fake-checkout?plan=free");
  const p = await autoProject(page, "House on Free");
  for (const path of ["/shop", "/about", "/education/diamonds"]) expect((await ensure(page.request, p.id, SITE + path)).existing).toBe(false);
  const fourth = await page.request.post(`/api/projects/${p.id}/pages/ensure`, { data: { url: `${SITE}/about/team`, start: `${SITE}/` } });
  expect(fourth.status()).toBe(402);
  expect((await fourth.json()).upgrade).toBe(true);
  const manual = await page.request.post("/api/reviews", { data: { project_id: p.id, url: `${SITE}/shop/rings/gold-ring` } });
  expect(manual.status()).toBe(402);
  expect((await ensure(page.request, p.id, `${SITE}/about?ref=menu`)).existing).toBe(true);
  expect((await addPage(page.request, p.id, `${SITE}/shop/`)).existing).toBe(true);
  // nothing was made by the refused requests — not even a folder for /about/team
  const { reviews, folders } = await project(page.request, p.id);
  expect(reviews).toHaveLength(3);
  expect(folders.map((f) => f.name)).toEqual(["Education"]);
});

test("a saved state from before tabs becomes a tab of its page — its comments, drawings and copy edits untouched — and “Make it a separate page” puts it back", async ({ page }) => {
  await signIn(page);
  const p = await createProject(page, "House states");
  const misc = (await (await page.request.post(`/api/projects/${p.id}/folders`, { data: { name: "Captures" } })).json()).folder as Folder;
  const shop = (await addPage(page.request, p.id, `${SITE}/shop`)).review;
  await comment(page.request, shop.id, "On the page itself");
  const state = await capture(page.request, p.id, `${SITE}/shop?menu=open`, "Shop — menu open", misc.id);
  const c1 = await comment(page.request, state.id, "Menu overlaps the logo");
  const c2 = await comment(page.request, state.id, "Second note on the state");
  const shape = { id: `sh${RUN}`.slice(0, 14), type: "rect", viewport_width: 1440, data: { x: 10, y: 10, w: 50, h: 40 }, style: { stroke: "#e2342b", width: 2, opacity: 1 }, z: 1 };
  expect((await page.request.put(`/api/reviews/${state.id}/shapes`, { data: shape })).ok()).toBeTruthy();
  const edit = await page.request.put(`/api/reviews/${state.id}/text-edits`, { data: { selector: "h1", label: "the heading", before_html: "Shop — menu open", after_html: "Shop — <b>menu</b>", viewport_width: 1440 } });
  expect(edit.status(), await edit.text()).toBe(200);
  await page.request.put(`/api/reviews/${state.id}/reads`, { data: { reads: { [c1.id]: new Date().toISOString() } } });
  const before = await review(page.request, state.id);
  const editsBefore = await (await page.request.get(`/api/reviews/${state.id}/text-edits`)).json();
  const readsBefore = await (await page.request.get(`/api/reviews/${state.id}/reads`)).json();
  // a capture of an address with no page in the project stays a page of its own
  const lonely = await capture(page.request, p.id, `${SITE}/education/diamonds`, "Diamonds — tooltip");

  // listing the project adopts it — once
  for (let i = 0; i < 2; i++) {
    const { reviews, counts } = await project(page.request, p.id);
    const s = reviews.find((r) => r.id === state.id)!;
    expect(s.kind).toBe("state");
    expect(s.parent_review_id).toBe(shop.id);
    expect(s.folder_id).toBe(misc.id);
    expect(s.title).toBe("Shop — menu open");
    expect(counts[state.id]?.open).toBe(2);
    expect(reviews.find((r) => r.id === lonely.id)!.kind ?? null).toBeNull();
  }
  const events = await pageEvents(state.id);
  expect(events.map((e) => e.action)).toEqual(["state.adopt"]);
  expect(events[0].details.parent).toBe(shop.id);
  const after = await review(page.request, state.id);
  expect(after.comments).toEqual(before.comments);
  expect(after.shapes).toEqual(before.shapes);
  expect(after.review.snapshot_path).toBe(before.review.snapshot_path);
  expect(await (await page.request.get(`/api/reviews/${state.id}/text-edits`)).json()).toEqual(editsBefore);
  expect(await (await page.request.get(`/api/reviews/${state.id}/reads`)).json()).toEqual(readsBefore);
  // the index has it as a tab; a tab is never the page at its address
  const index = await (await page.request.get(`/api/projects/${p.id}/pages`)).json();
  expect(index.pages.find((r: { id: string }) => r.id === state.id)).toMatchObject({ kind: "state", parent_review_id: shop.id, matchable: false });
  expect((await addPage(page.request, p.id, `${SITE}/shop`)).review.id).toBe(shop.id);
  // a tab doesn't take a page's room under the plan, and is always frozen
  expect((await page.request.patch(`/api/reviews/${state.id}`, { data: { mode: "live" } })).status()).toBe(400);

  // "Make it a separate page": exactly as it was, and it stays that way
  const detached = await page.request.patch(`/api/reviews/${state.id}`, { data: { parent_review_id: null } });
  expect(detached.status(), await detached.text()).toBe(200);
  for (let i = 0; i < 2; i++) {
    const s = (await project(page.request, p.id)).reviews.find((r) => r.id === state.id)!;
    expect(s.kind ?? null).toBeNull();
    expect(s.parent_review_id ?? null).toBeNull();
    expect(s.folder_id).toBe(misc.id);
  }
  expect((await pageEvents(state.id)).map((e) => e.action)).toEqual(["state.adopt", "state.detach"]);
  const back = await review(page.request, state.id);
  expect(back.comments).toEqual(before.comments);
  expect(back.shapes).toEqual(before.shapes);
  expect(back.comments.map((c) => c.id)).toEqual([c1.id, c2.id]);

  // the capture of an address without a page isn't that page; once the page exists, the capture becomes its tab
  const diamonds = await addPage(page.request, p.id, `${SITE}/education/diamonds`);
  expect(diamonds.existing).toBe(false);
  expect((await project(page.request, p.id)).reviews.find((r) => r.id === lonely.id)).toMatchObject({ kind: "state", parent_review_id: diamonds.review.id });

  // "Make this a tab of…" by hand, and back; only frozen pages, only onto pages of this project
  expect((await page.request.patch(`/api/reviews/${state.id}`, { data: { parent_review_id: shop.id } })).status()).toBe(200);
  expect((await review(page.request, state.id)).review).toMatchObject({ kind: "state", parent_review_id: shop.id, folder_id: misc.id });
  const solo = await capture(page.request, p.id, `${SITE}/p/12345`, "Order — print view");
  expect((await page.request.patch(`/api/reviews/${shop.id}`, { data: { parent_review_id: solo.id } })).status()).toBe(400); // a live page
  expect((await page.request.patch(`/api/reviews/${solo.id}`, { data: { parent_review_id: state.id } })).status()).toBe(400); // onto a state
  expect((await page.request.patch(`/api/reviews/${solo.id}`, { data: { parent_review_id: solo.id } })).status()).toBe(400);
  expect((await page.request.patch(`/api/reviews/${shop.id}`, { data: { parent_review_id: shop.id } })).status()).toBe(400);
  const elsewhere = await createProject(page, "House states elsewhere");
  const foreign = (await addPage(page.request, elsewhere.id, `${SITE}/shop`)).review;
  expect((await page.request.patch(`/api/reviews/${solo.id}`, { data: { parent_review_id: foreign.id } })).status()).toBe(400);
  expect((await page.request.patch(`/api/reviews/${solo.id}`, { data: { parent_review_id: diamonds.review.id } })).status()).toBe(200);
  // "Make it a separate page" gives back the kind the page had: null for a state from before tabs, "page" for a page made a tab
  expect((await (await page.request.patch(`/api/reviews/${solo.id}`, { data: { parent_review_id: null } })).json()).review.kind ?? null).toBeNull();
  const fresh = await newCapture(page.request, p.id, `${SITE}/about`, "About — team photo open");
  expect((await page.request.patch(`/api/reviews/${fresh.id}`, { data: { parent_review_id: diamonds.review.id } })).status()).toBe(200);
  expect((await (await page.request.patch(`/api/reviews/${fresh.id}`, { data: { parent_review_id: null } })).json()).review.kind).toBe("page");
  expect((await pageEvents(fresh.id)).map((e) => [e.action, e.details.previous_kind ?? e.details.kind])).toEqual([
    ["state.attach", "page"],
    ["state.detach", "page"],
  ]);
  expect((await page.request.patch(`/api/reviews/${shop.id}`, { data: { parent_review_id: null } })).status()).toBe(400); // not a tab
  expect((await page.request.patch(`/api/reviews/${state.id}`, { data: { parent_review_id: null } })).status()).toBe(200);

  // deleting a page never deletes its tabs: they become pages of their own
  expect((await page.request.patch(`/api/reviews/${state.id}`, { data: { parent_review_id: shop.id } })).status()).toBe(200);
  expect((await page.request.delete(`/api/reviews/${shop.id}`)).status()).toBe(200);
  const orphan = await review(page.request, state.id);
  expect(orphan.review.parent_review_id ?? null).toBeNull();
  expect(orphan.comments).toEqual(before.comments);
});

test("a state that could belong to two equally likely pages is left alone; a page moved in from another project says it is a duplicate", async ({ page }) => {
  await signIn(page);
  const p = await createProject(page, "House ambiguous");
  const first = (await addPage(page.request, p.id, `${SITE}/shop`)).review;
  // two more copies of /shop arrive from other projects (duplicates from before dedupe look like this)
  const copies: Review[] = [];
  for (const name of ["House B", "House C"]) {
    const other = await createProject(page, name);
    const copy = (await addPage(page.request, other.id, `${SITE}/shop`)).review;
    await comment(page.request, copy.id, `From ${name}`);
    const moved = await page.request.patch(`/api/reviews/${copy.id}`, { data: { project_id: p.id } });
    expect(moved.status()).toBe(200);
    expect((await moved.json()).duplicate_of).toBe(first.id);
    copies.push(copy);
  }
  // with the first one gone, nobody owns /shop and two live copies are equally likely
  await page.request.delete(`/api/reviews/${first.id}`);
  const state = await capture(page.request, p.id, `${SITE}/shop`, "Shop — drawer");
  await comment(page.request, state.id, "On the drawer");
  const { reviews } = await project(page.request, p.id);
  expect(reviews.find((r) => r.id === state.id)!.kind ?? null).toBeNull();
  expect(reviews.find((r) => r.id === state.id)!.parent_review_id ?? null).toBeNull();
  expect(await pageEvents(state.id)).toEqual([]);
  // both copies kept their comments
  for (const c of copies) expect((await review(page.request, c.id)).comments).toHaveLength(1);
  // a person can still decide
  expect((await page.request.patch(`/api/reviews/${state.id}`, { data: { parent_review_id: copies[1].id } })).status()).toBe(200);
});

test("a decision that never happened doesn't count: an attach taken back after a conflict leaves the state to adoption", async ({ page }) => {
  await signIn(page);
  const p = await createProject(page, "House undone");
  const shop = (await addPage(page.request, p.id, `${SITE}/shop`)).review;
  const state = await capture(page.request, p.id, `${SITE}/shop`, "Shop — drawer");
  // what a lost "Make this a tab of…" leaves behind: the attach it logged first, and its undo
  const at = new Date().toISOString();
  await inStore((store) => {
    store.pageEvents.push({ project_id: p.id, review_id: state.id, action: "state.attach", actor_id: null, details: { parent: shop.id, previous_kind: null }, at });
    store.pageEvents.push({ project_id: p.id, review_id: state.id, action: "state.attach", actor_id: null, details: { undone: "conflict" }, at });
  });
  const listed = await project(page.request, p.id);
  expect(listed.reviews.find((r) => r.id === state.id)).toMatchObject({ kind: "state", parent_review_id: shop.id });
  // …while a detach that stands keeps it a separate page
  await page.request.patch(`/api/reviews/${state.id}`, { data: { parent_review_id: null } });
  expect((await project(page.request, p.id)).reviews.find((r) => r.id === state.id)!.kind ?? null).toBeNull();
});

test("UI: the note about adopted states names the page and links to its folder", async ({ page }) => {
  await signIn(page);
  const p = await createProject(page, "House note");
  const shopF = (await (await page.request.post(`/api/projects/${p.id}/folders`, { data: { name: "Shop" } })).json()).folder as Folder;
  const rings = (await (await page.request.post(`/api/projects/${p.id}/folders`, { data: { name: "Rings", parent_id: shopF.id } })).json()).folder as Folder;
  await addPage(page.request, p.id, `${SITE}/shop/rings/gold-ring`, { title: "Gold Ring", folder_id: rings.id });
  await capture(page.request, p.id, `${SITE}/shop/rings/gold-ring`, "Gold Ring — zoom open");
  await capture(page.request, p.id, `${SITE}/shop/rings/gold-ring`, "Gold Ring — size guide");
  await page.goto(`/p/${p.id}`);
  const notice = page.getByTestId("states-notice");
  await expect(notice).toHaveText("Saved states now live as tabs on their page — look for the “2 saved states” chip on Gold Ring’s card (Shop › Rings). Nothing was deleted.");
  await notice.getByRole("link", { name: "Shop › Rings" }).click();
  await page.waitForURL(new RegExp(`/p/${p.id}/f/${rings.id}$`));
  await expect(page.locator('[data-testid="page-tile"]').getByTestId("states-chip")).toHaveText("2 saved states");
  // with states on several pages, it counts the pages
  const q = await createProject(page, "House note 2");
  for (const path of ["/shop", "/about"]) {
    await addPage(page.request, q.id, SITE + path);
    await capture(page.request, q.id, SITE + path, `${path} — open`);
  }
  await page.goto(`/p/${q.id}`);
  await expect(page.getByTestId("states-notice")).toHaveText("Saved states now live as tabs on their page — look for the “saved states” chip on 2 pages’ cards. Nothing was deleted.");
});

test("uploads are never matched: an uploaded file is no page of an address, and an upload is never deduplicated", async ({ page }) => {
  await signIn(page);
  const p = await createProject(page, "House uploads");
  const html = "<html><body><h1>Shop</h1></body></html>";
  const up = async () => {
    const res = await page.request.post("/api/reviews", { data: { project_id: p.id, mode: "upload", html, title: "shop" } });
    expect(res.status()).toBe(200);
    return (await res.json()) as { review: Review; existing: boolean };
  };
  const a = await up();
  const b = await up();
  expect(a.existing || b.existing).toBe(false);
  expect(a.review.id).not.toBe(b.review.id);
  const index = await (await page.request.get(`/api/projects/${p.id}/pages`)).json();
  for (const r of index.pages) expect(r).toMatchObject({ key: null, matchable: false });
  expect((await page.request.post("/api/reviews", { data: { project_id: p.id, url: "upload://shop" } })).status()).toBe(400);
  // an upload can't be a page's tab's page either
  const state = await capture(page.request, p.id, `${SITE}/shop`, "Shop — captured");
  expect((await page.request.patch(`/api/reviews/${state.id}`, { data: { parent_review_id: a.review.id } })).status()).toBe(400);
});

test("UI: the add-page box with an address the project already has opens that page, with its comments", async ({ page }) => {
  await signIn(page);
  const p = await createProject(page, "House add box");
  const existing = (await addPage(page.request, p.id, FIXTURE)).review;
  await comment(page.request, existing.id, "Existing feedback on the hero");
  await page.goto(`/p/${p.id}`);
  await page.getByPlaceholder(/paste a URL/i).fill(`${FIXTURE}?utm_source=newsletter`);
  await page.getByRole("button", { name: "Review" }).click();
  await page.waitForURL(new RegExp(`/r/${existing.id}$`));
  await expect(page.getByText("This page is already in the project — opened it.")).toBeVisible();
  await expect(page.getByText("Existing feedback on the hero")).toBeVisible();
  await expect(page.frameLocator('iframe[title="Page under review"]').locator("h1")).toHaveText("Ship better design reviews");
  expect((await project(page.request, p.id)).reviews).toHaveLength(1);
});

test("UI: the project page shows saved states as a chip on their page's card, counts their threads, and makes them separate pages and tabs again; the switch is the admin's", async ({ page, browser }) => {
  await signIn(page, `Ac ${RUN}`);
  const p = await createProject(page, "House chips");
  const shop = (await addPage(page.request, p.id, `${SITE}/shop`, { title: "Shop" })).review;
  await comment(page.request, shop.id, "On the page");
  const state = await capture(page.request, p.id, `${SITE}/shop`, "Shop — menu open");
  await comment(page.request, state.id, "On the open menu");
  await comment(page.request, state.id, "Another on the menu");
  await page.goto(`/p/${p.id}`);

  // once per person and project: where the saved states went
  const notice = page.getByTestId("states-notice");
  await expect(notice).toHaveText("Saved states now live as tabs on their page — look for the “1 saved state” chip on Shop’s card. Nothing was deleted.");
  await notice.getByRole("button", { name: "Dismiss" }).click();
  await expect(notice).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("House chips");
  await expect(notice).toHaveCount(0);

  const tile = (id: string) => page.locator(`[data-testid="page-tile"][data-review-id="${id}"]`);
  await expect(tile(shop.id)).toBeVisible();
  await expect(tile(state.id)).toHaveCount(0);
  await expect(tile(shop.id).getByTestId("thread-badges")).toHaveAttribute("title", "3 unresolved comments");
  await expect(page.getByRole("heading", { level: 2 })).toContainText("1 page");
  await tile(shop.id).getByTestId("states-chip").click();
  await expect(page.getByText("Saved states now live as tabs on their page.")).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /Shop — menu open/ })).toHaveAttribute("href", `/r/${state.id}`);
  await page.getByRole("menuitem", { name: "Make it a separate page" }).click();
  await expect(tile(state.id)).toBeVisible();
  await expect(tile(shop.id).getByTestId("states-chip")).toHaveCount(0);
  await expect(tile(shop.id).getByTestId("thread-badges")).toHaveAttribute("title", "1 unresolved comment");

  // and back, from the frozen page's own menu
  await tile(state.id).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Make this a tab of…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("same address")).toBeVisible();
  await dialog.getByText("Shop", { exact: true }).click();
  await dialog.getByRole("button", { name: "Make it a tab" }).click();
  await expect(tile(state.id)).toHaveCount(0);
  await expect(tile(shop.id).getByTestId("states-chip")).toHaveText("1 saved state");
  // a live page has no such item
  await tile(shop.id).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Make this a tab of…" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // the switch: off, then on for everyone
  const sw = page.getByRole("switch", { name: "Auto pages" });
  await expect(sw).toHaveAttribute("aria-checked", "false");
  await sw.click();
  await expect(sw).toHaveAttribute("aria-checked", "true");
  await page.reload();
  await expect(page.getByRole("switch", { name: "Auto pages" })).toHaveAttribute("aria-checked", "true");

  const ctx = await browser.newContext();
  const editor = await ctx.newPage();
  const ed = await signIn(editor, `Ec ${RUN}`);
  await page.request.post(`/api/projects/${p.id}/members`, { data: { email: ed.email, role: "edit" } });
  await editor.goto(`/p/${p.id}`);
  await expect(editor.getByTestId("auto-pages-state")).toHaveText("Auto pages: on");
  await expect(editor.getByRole("switch")).toHaveCount(0);
  await page.getByRole("switch", { name: "Auto pages" }).click();
  await expect(page.getByRole("switch", { name: "Auto pages" })).toHaveAttribute("aria-checked", "false");
  await editor.reload();
  await expect(editor.getByRole("heading", { level: 1 })).toHaveText("House chips");
  await expect(editor.getByTestId("auto-pages-state")).toHaveCount(0);
  await ctx.close();
});
