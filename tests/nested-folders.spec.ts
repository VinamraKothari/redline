import { expect, test, type Locator, type Page } from "@playwright/test";
import { FIXTURE, createProject, signIn } from "./helpers";

/**
 * Folders inside folders: building a tree in the UI, the breadcrumb (links,
 * drop targets, the "…" fold), moving folders and mixed selections by drag
 * and through the tree dialog, recursive badges and previews, and the two
 * ways to delete a folder with their permissions. Same setup as
 * folders.spec.ts. The Supabase adapter's tolerance of a database without
 * migration 011 can't be exercised here — the tests run on the local store.
 */

type F = { id: string; name: string; parent_id: string | null; position: number };

async function mkFolder(page: Page, projectId: string, name: string, parent: string | null = null): Promise<F> {
  const res = await page.request.post(`/api/projects/${projectId}/folders`, { data: { name, parent_id: parent } });
  expect(res.ok()).toBeTruthy();
  return (await res.json()).folder as F;
}

// each page its own address unless one is given (a hash route of the fixture): a project holds one page per address
let pages = 0;
async function addPage(page: Page, projectId: string, title: string, folder_id: string | null = null, url = `${FIXTURE}#/page-${++pages}`) {
  const res = await page.request.post("/api/reviews", { data: { project_id: projectId, url, viewport: 1440, title, folder_id } });
  expect(res.ok()).toBeTruthy();
  return (await res.json()).review as { id: string; title: string; folder_id: string | null };
}

const anchor = { selector: "h1", fx: 0.5, fy: 0.5, px: 300, py: 120 };
async function comment(page: Page, reviewId: string, body: string, parent_id?: string) {
  const res = await page.request.post(`/api/reviews/${reviewId}/comments`, { data: { body, viewport_width: 1440, ...(parent_id ? { parent_id } : { anchor }) } });
  expect(res.ok()).toBeTruthy();
  return (await res.json()).comment as { id: string };
}

/** a folder card by its exact name */
const folderTile = (page: Page, name: string) => page.locator('[data-testid="folder-tile"]').filter({ has: page.getByText(name, { exact: true }) });
const pageTile = (page: Page, id: string) => page.locator(`[data-testid="page-tile"][data-review-id="${id}"]`);
const preview = (tile: Locator) => tile.locator('[title="Click to select · double-click to open"]');
const crumbs = (page: Page) => page.getByRole("navigation", { name: "Breadcrumb" });
const bar = (page: Page) => page.getByTestId("selection-bar");

async function folders(page: Page, projectId: string): Promise<F[]> {
  return (await (await page.request.get(`/api/projects/${projectId}`)).json()).folders;
}
async function placeOf(page: Page, reviewId: string): Promise<string | null> {
  return (await (await page.request.get(`/api/reviews/${reviewId}`)).json()).review.folder_id ?? null;
}

test("nested folders: build a tree in the UI, walk the breadcrumb, drop a page on a crumb, drag a folder into a folder", async ({ page }) => {
  await signIn(page);
  const project = await createProject(page, "Nested shop");
  await page.goto(`/p/${project.id}`);

  // three levels, each created from inside the one above
  for (const [i, name] of ["Shop", "Checkout", "Payment"].entries()) {
    await page.getByRole("button", { name: "New folder" }).click();
    await page.getByLabel("New folder name").fill(name);
    await page.keyboard.press("Enter");
    await expect(folderTile(page, name)).toBeVisible();
    if (i < 2) await expect(page.getByText("This folder is empty")).toHaveCount(0);
    await folderTile(page, name).getByRole("link").click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(name);
    await expect(page.getByText("This folder is empty — add a page or a folder above, or drag pages and folders here.")).toBeVisible();
  }
  const tree = await folders(page, project.id);
  const byName = (n: string) => tree.find((f) => f.name === n)!;
  expect(byName("Shop").parent_id).toBeNull();
  expect(byName("Checkout").parent_id).toBe(byName("Shop").id);
  expect(byName("Payment").parent_id).toBe(byName("Checkout").id);
  await expect(page).toHaveURL(new RegExp(`/p/${project.id}/f/${byName("Payment").id}$`));

  // the breadcrumb shows every level; all but the last are links
  const nav = crumbs(page);
  await expect(nav).toContainText("Projects");
  await expect(nav.getByRole("link", { name: "Nested shop" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Shop", exact: true })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Checkout" })).toBeVisible();
  await expect(nav.locator('[aria-current="page"]')).toHaveText("Payment");
  await expect(nav.getByRole("link", { name: "Payment" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /more folder/ })).toHaveCount(0); // 4 places fit without folding

  // a page two levels down, dragged onto the level-1 crumb
  const deep = await addPage(page, project.id, "Card form", byName("Payment").id);
  await page.reload();
  await expect(pageTile(page, deep.id)).toBeVisible();
  const shopCrumb = nav.locator(`[data-testid="folder-crumb"][data-folder-id="${byName("Shop").id}"]`);
  await pageTile(page, deep.id).dragTo(shopCrumb);
  await expect(pageTile(page, deep.id)).toHaveCount(0);
  await expect.poll(() => placeOf(page, deep.id)).toBe(byName("Shop").id);
  // the crumb's drop look ends with the drop
  await expect(shopCrumb).not.toHaveClass(/bg-blue-soft/);

  // each crumb navigates
  await nav.getByRole("link", { name: "Checkout" }).click();
  await page.waitForURL(`**/p/${project.id}/f/${byName("Checkout").id}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Checkout");
  await crumbs(page).getByRole("link", { name: "Shop", exact: true }).click();
  await page.waitForURL(`**/p/${project.id}/f/${byName("Shop").id}`);
  // subfolders first, then the pages; the caption counts what sits directly inside
  const grid = page.getByTestId("tile-grid");
  await expect(grid.locator("li").first()).toHaveAttribute("data-testid", "folder-tile");
  await expect(pageTile(page, deep.id)).toBeVisible();
  await expect(folderTile(page, "Checkout")).toContainText("1 folder ·");
  await expect(page.getByRole("heading", { level: 2 })).toHaveText(/^In this folder · 1 folder · 1 page/);
  await crumbs(page).getByTestId("project-crumb").click();
  await page.waitForURL(`**/p/${project.id}`);
  await expect(folderTile(page, "Shop")).toContainText("1 folder · 1 page");

  // drag folder Bravo onto folder Charlie
  const bravo = await mkFolder(page, project.id, "Bravo");
  const charlie = await mkFolder(page, project.id, "Charlie");
  await page.reload();
  await expect(folderTile(page, "Bravo")).toHaveAttribute("draggable", "true");
  await folderTile(page, "Bravo").dragTo(folderTile(page, "Charlie"));
  await expect(folderTile(page, "Bravo")).toHaveCount(0);
  await expect(folderTile(page, "Charlie")).toContainText("1 folder");
  await expect.poll(async () => (await folders(page, project.id)).find((f) => f.id === bravo.id)?.parent_id).toBe(charlie.id);

  // a folder is selected by a click on its preview, and Enter opens it (as does a double-click)
  await preview(folderTile(page, "Charlie")).click();
  await expect(folderTile(page, "Charlie")).toHaveAttribute("aria-selected", "true");
  await expect(bar(page)).toContainText("1 folder selected");
  await page.keyboard.press("Enter");
  await page.waitForURL(`**/p/${project.id}/f/${charlie.id}`);
  await expect(folderTile(page, "Bravo")).toBeVisible();
  await preview(folderTile(page, "Bravo")).dblclick();
  await page.waitForURL(`**/p/${project.id}/f/${bravo.id}`);
  await expect(crumbs(page).locator('[aria-current="page"]')).toHaveText("Bravo");

  // Bravo is deleted behind this page's back: the next thing that fails here reloads and goes up to Charlie
  expect((await page.request.delete(`/api/projects/${project.id}/folders/${bravo.id}`)).ok()).toBeTruthy();
  await page.getByRole("button", { name: "New folder" }).click();
  await page.getByLabel("New folder name").fill("Too late");
  await page.keyboard.press("Enter");
  await page.waitForURL(`**/p/${project.id}/f/${charlie.id}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Charlie");
});

test("nested folders: rubber band a folder and a page, move them with the tree dialog (keyboard); a folder never goes inside itself", async ({ page }) => {
  await signIn(page);
  const project = await createProject(page, "Tree dialog");
  const work = await mkFolder(page, project.id, "Work");
  const zed = await mkFolder(page, project.id, "Zed");
  const a = await mkFolder(page, project.id, "Alpha", work.id);
  const a1 = await mkFolder(page, project.id, "Alpha one", a.id);
  const a1x = await mkFolder(page, project.id, "Alpha deep", a1.id);
  const p = await addPage(page, project.id, "Loose page", work.id);

  // inside Work: Alpha, then the page, then an empty cell — the band starts there
  await page.goto(`/p/${project.id}/f/${work.id}`);
  const grid = page.getByTestId("tile-grid");
  await expect(grid.locator("li")).toHaveCount(2);
  const g = (await grid.boundingBox())!;
  const alpha = (await folderTile(page, "Alpha").boundingBox())!;
  const start = { x: g.x + g.width - 20, y: alpha.y + alpha.height - 20 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x - 40, start.y - 10, { steps: 4 });
  await page.mouse.move(alpha.x + alpha.width / 2, alpha.y + alpha.height / 2, { steps: 8 });
  await expect(page.getByTestId("marquee")).toBeVisible();
  await page.mouse.up();
  await expect(folderTile(page, "Alpha")).toHaveAttribute("aria-selected", "true");
  await expect(pageTile(page, p.id)).toHaveAttribute("aria-selected", "true");
  await expect(bar(page)).toContainText("1 folder, 1 page selected");
  // folders move between folders only
  await expect(bar(page).getByRole("button", { name: "Move to project…" })).toHaveCount(0);

  await bar(page).getByRole("button", { name: "Move to folder…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Move 1 folder and 1 page");
  /** the radio of the place with exactly this name */
  const radio = (name: string) => dialog.locator("label").filter({ has: page.getByText(name, { exact: true }) }).getByRole("radio");
  // the current place, the moved folder and everything inside it can't be chosen
  await expect(radio("Work")).toBeDisabled();
  await expect(dialog.getByText("current")).toBeVisible();
  await expect(radio("Alpha one")).toBeDisabled();
  await expect(radio("Alpha deep")).toBeDisabled();
  await expect(radio("Alpha")).toBeDisabled();
  await expect(dialog.getByText("can't go inside itself")).toBeVisible();
  // its folders say why on the row too, not only in a tooltip a touch screen never shows
  await expect(dialog.getByText("inside it", { exact: true })).toHaveCount(2);
  await expect(radio("Zed")).toBeEnabled();
  await expect(radio("Project root (no folder)")).toBeEnabled();
  // the tree folds: Work's branch collapses and opens again
  await dialog.getByRole("button", { name: "Collapse Work" }).click();
  await expect(radio("Alpha one")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Expand Work" }).click();
  await expect(radio("Alpha one")).toBeDisabled();
  // keyboard: arrows skip the disabled places, Enter moves
  await radio("Project root (no folder)").check();
  await page.keyboard.press("ArrowDown");
  await expect(radio("Zed")).toBeChecked();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("This folder is empty")).toBeVisible();
  await expect.poll(() => placeOf(page, p.id)).toBe(zed.id);
  const after = await folders(page, project.id);
  expect(after.find((f) => f.id === a.id)?.parent_id).toBe(zed.id);
  // the subtree came along untouched
  expect(after.find((f) => f.id === a1.id)?.parent_id).toBe(a.id);
  expect(after.find((f) => f.id === a1x.id)?.parent_id).toBe(a1.id);

  // the server refuses a loop, whatever the UI shows
  for (const target of [a.id, a1.id, a1x.id]) {
    const res = await page.request.patch(`/api/projects/${project.id}/folders/${a.id}`, { data: { parent_id: target } });
    expect(res.status()).toBe(400);
    expect((await res.json()).error).toBe("A folder can't go inside itself or one of its own folders.");
  }
  const other = await createProject(page, "Elsewhere");
  const foreign = await mkFolder(page, other.id, "Foreign");
  expect((await page.request.patch(`/api/projects/${project.id}/folders/${a.id}`, { data: { parent_id: foreign.id } })).status()).toBe(400);
  expect((await page.request.post(`/api/projects/${project.id}/folders`, { data: { name: "x", parent_id: foreign.id } })).status()).toBe(400);
  expect((await page.request.post(`/api/projects/${project.id}/folders`, { data: { name: "x", parent_id: "nosuchfolder" } })).status()).toBe(400);
  // …while a move up or sideways is fine, and lands after the folders already there
  const up = await page.request.patch(`/api/projects/${project.id}/folders/${a1x.id}`, { data: { parent_id: null } });
  expect(up.ok()).toBeTruthy();
  expect((await up.json()).folder).toMatchObject({ parent_id: null, position: 2 });

  // two moves that cross (Work into Zed, Zed into Work) at the same moment: one goes through, the
  // other is refused with a 400 — by the route's check or the storage's, whichever sees it — never a loop or a 500
  const crossing = await Promise.all([
    page.request.patch(`/api/projects/${project.id}/folders/${work.id}`, { data: { parent_id: zed.id } }),
    page.request.patch(`/api/projects/${project.id}/folders/${zed.id}`, { data: { parent_id: work.id } }),
  ]);
  expect(crossing.map((r) => r.status()).sort()).toEqual([200, 400]);
  expect((await crossing.find((r) => r.status() === 400)!.json()).error).toBe("A folder can't go inside itself or one of its own folders.");
  const settled = await folders(page, project.id);
  const parentOf = (fid: string) => settled.find((f) => f.id === fid)?.parent_id ?? null;
  expect([parentOf(work.id), parentOf(zed.id)].filter(Boolean)).toHaveLength(1);
});

test("nested folders: a folder's badges add up every page inside at any depth; the mosaic falls back to its subfolders' previews", async ({ page }) => {
  await signIn(page);
  const project = await createProject(page, "Deep badges");
  const top = await mkFolder(page, project.id, "Top");
  const mid = await mkFolder(page, project.id, "Middle", top.id);
  const bottom = await mkFolder(page, project.id, "Bottom", mid.id);
  const deep = await addPage(page, project.id, "Deep page", bottom.id);
  await comment(page, deep.id, "Still wrong.");
  const done = await comment(page, deep.id, "Fixed.");
  expect((await page.request.patch(`/api/comments/${done.id}`, { data: { action: "resolve", resolved: true } })).ok()).toBeTruthy();
  await addPage(page, project.id, "Root page");
  // a server-rendered preview for the deep page
  const shot = await page.request.post(`/api/reviews/${deep.id}/thumbnail?force=1`);
  expect(shot.ok()).toBeTruthy();
  const thumb = (await shot.json()).review.thumbnail_url as string;
  expect(thumb).toBeTruthy();

  await page.goto(`/p/${project.id}`);
  const tile = folderTile(page, "Top");
  await expect(tile.locator("[data-badge='open']")).toHaveText("1");
  await expect(tile).toContainText("1 folder ·");
  // Top holds only a folder, and still shows the page two levels down
  await expect(tile.locator("img")).toHaveCount(1);
  await expect(tile.locator("img")).toHaveAttribute("src", thumb);
  await tile.getByRole("link").click();
  await expect(folderTile(page, "Middle").locator("[data-badge='open']")).toHaveText("1");
  await expect(folderTile(page, "Middle").locator("img")).toHaveAttribute("src", thumb);
});

test("nested folders: delete keeping the contents, delete everything inside, and who may", async ({ page, browser }) => {
  await signIn(page);
  const project = await createProject(page, "Deleting");
  const keep = await addPage(page, project.id, "Keep me");

  // ── "Move its contents up": Box holds Inner (with P2) and P1; both pages have comments
  const box = await mkFolder(page, project.id, "Box");
  const inner = await mkFolder(page, project.id, "Inner", box.id);
  const p1 = await addPage(page, project.id, "First", box.id);
  const p2 = await addPage(page, project.id, "Second", inner.id);
  await comment(page, p1.id, "One.");
  await comment(page, p2.id, "Two.");
  const before = await Promise.all([p1, p2].map(async (r) => (await (await page.request.get(`/api/reviews/${r.id}`)).json()).comments));

  await page.goto(`/p/${project.id}`);
  await page.getByRole("button", { name: "Options for folder Box" }).click();
  await page.getByRole("menuitem", { name: /Delete folder/ }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Delete the folder “Box”?");
  await expect(dialog.getByRole("radio", { name: /Move its contents up to the project/ })).toBeChecked();
  await expect(dialog).toContainText("The 1 folder and 1 page inside move back to the project — nothing is deleted.");
  await expect(dialog.getByRole("radio", { name: /Delete everything inside/ })).toBeEnabled();
  await expect(dialog).toContainText("The folder, 1 subfolder and 2 pages with 2 comments");
  await dialog.getByRole("button", { name: "Delete folder" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(folderTile(page, "Box")).toHaveCount(0);
  await expect(folderTile(page, "Inner")).toBeVisible();
  await expect(pageTile(page, p1.id)).toBeVisible();
  expect((await folders(page, project.id)).find((f) => f.id === inner.id)?.parent_id).toBeNull();
  expect(await placeOf(page, p1.id)).toBeNull();
  expect(await placeOf(page, p2.id)).toBe(inner.id);
  const afterMove = await Promise.all([p1, p2].map(async (r) => (await (await page.request.get(`/api/reviews/${r.id}`)).json()).comments));
  expect(afterMove).toEqual(before);

  // ── "Delete everything inside", as an admin: Trash › Bin, two pages, three comments
  const trash = await mkFolder(page, project.id, "Trash");
  const bin = await mkFolder(page, project.id, "Bin", trash.id);
  const t1 = await addPage(page, project.id, "Old one", trash.id);
  const t2 = await addPage(page, project.id, "Old two", bin.id);
  const c = await comment(page, t2.id, "Gone soon.");
  await comment(page, t2.id, "Indeed.", c.id);
  await comment(page, t1.id, "Me too.");
  await page.reload();
  await preview(folderTile(page, "Trash")).click({ button: "right" });
  await page.getByRole("menuitem", { name: /Delete folder/ }).click();
  await dialog.getByRole("radio", { name: /Delete everything inside/ }).check();
  const deep = dialog.getByRole("button", { name: "Delete the folder, 1 subfolder and 2 pages with 3 comments" });
  await expect(deep).toBeVisible();
  // unmistakably destructive: the red button
  await expect.poll(() => deep.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgb(226, 52, 43)");
  await deep.click();
  await expect(dialog).toHaveCount(0);
  await expect(folderTile(page, "Trash")).toHaveCount(0);
  await expect.poll(async () => (await page.request.get(`/api/reviews/${t1.id}`)).status()).toBe(404);
  expect((await page.request.get(`/api/reviews/${t2.id}`)).status()).toBe(404);
  expect((await folders(page, project.id)).map((f) => f.id).sort()).toEqual([inner.id]);
  for (const r of [keep, p1, p2]) expect((await page.request.get(`/api/reviews/${r.id}`)).ok()).toBeTruthy();

  // ── a folder and a page selected together: the page is said apart from what is inside the folder
  await page.reload();
  await preview(folderTile(page, "Inner")).click();
  await preview(pageTile(page, p1.id)).click({ modifiers: ["ControlOrMeta"] });
  await expect(bar(page)).toContainText("1 folder, 1 page selected");
  await page.keyboard.press("Delete");
  await expect(dialog).toContainText("Delete 1 folder and 1 page?");
  await expect(dialog).toContainText("The selected page is deleted with all its comments, whichever you choose below.");
  await expect(dialog.getByRole("button", { name: "Delete the folder and 1 selected page" })).toBeVisible();
  await dialog.getByRole("radio", { name: /Delete everything inside/ }).check();
  await expect(dialog.getByRole("button", { name: "Delete the folder (1 page with 1 comment inside) and 1 selected page" })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);

  // ── an editor may not delete pages someone else added: the option is off, the API says 403
  const shared = await mkFolder(page, project.id, "Shared");
  await addPage(page, project.id, "Admin's page", shared.id);
  const editorCtx = await browser.newContext();
  const ep = await editorCtx.newPage();
  const editor = await signIn(ep, "Eddie Editor");
  expect((await page.request.post(`/api/projects/${project.id}/members`, { data: { email: editor.email, role: "edit" } })).ok()).toBeTruthy();
  await ep.request.get("/api/me");
  await ep.goto(`/p/${project.id}`);
  await ep.getByRole("button", { name: "Options for folder Shared" }).click();
  await ep.getByRole("menuitem", { name: /Delete folder/ }).click();
  const edialog = ep.getByRole("dialog");
  await expect(edialog.getByRole("radio", { name: /Delete everything inside/ })).toBeDisabled();
  await expect(edialog).toContainText("Only project admins can delete pages other people added — move the contents up instead.");
  await expect(edialog.getByRole("button", { name: "Delete folder" })).toBeEnabled();
  await edialog.getByRole("button", { name: "Cancel" }).click();
  const refused = await ep.request.delete(`/api/projects/${project.id}/folders/${shared.id}?contents=delete`);
  expect(refused.status()).toBe(403);
  expect((await refused.json()).error).toBe("Only project admins can delete pages other people added — move the contents up instead.");
  // …but everything in a folder of their own pages is theirs to delete
  const mine = await mkFolder(ep, project.id, "Mine");
  const own = await addPage(ep, project.id, "My page", (await mkFolder(ep, project.id, "Mine inside", mine.id)).id);
  const summary = await (await ep.request.get(`/api/projects/${project.id}/folders/${mine.id}`)).json();
  expect(summary).toMatchObject({ counts: { folders: 1, pages: 1, comments: 0 }, canDeleteContents: true, reason: null });
  expect(summary.path.map((f: F) => f.name)).toEqual(["Mine"]);
  const gone = await ep.request.delete(`/api/projects/${project.id}/folders/${mine.id}?contents=delete`);
  expect(await gone.json()).toEqual({ ok: true, folders: 2, pages: 1 });
  expect((await ep.request.get(`/api/reviews/${own.id}`)).status()).toBe(404);
  await editorCtx.close();

  // ── a viewer browses: no New folder, nothing to drag, a selection without actions
  const viewerCtx = await browser.newContext();
  const vp = await viewerCtx.newPage();
  const viewer = await signIn(vp, "Vera Viewer");
  expect((await page.request.post(`/api/projects/${project.id}/members`, { data: { email: viewer.email, role: "view" } })).ok()).toBeTruthy();
  await vp.request.get("/api/me");
  await vp.goto(`/p/${project.id}/f/${shared.id}`);
  await expect(vp.getByRole("button", { name: "New folder" })).toHaveCount(0);
  await vp.goto(`/p/${project.id}`);
  await expect(vp.locator('[data-testid="folder-tile"]')).toHaveCount(2);
  await expect(vp.getByRole("button", { name: "New folder" })).toHaveCount(0);
  await expect(vp.locator("[draggable='true']")).toHaveCount(0);
  await expect(vp.getByRole("button", { name: /Options for/ })).toHaveCount(0);
  await vp.keyboard.press("ControlOrMeta+a");
  await expect(bar(vp)).toContainText("2 folders, 2 pages selected");
  await expect(bar(vp).getByRole("button", { name: /Move|Delete/ })).toHaveCount(0);
  expect((await vp.request.post(`/api/projects/${project.id}/folders`, { data: { name: "Nope", parent_id: shared.id } })).status()).toBe(403);
  expect((await vp.request.patch(`/api/projects/${project.id}/folders/${shared.id}`, { data: { parent_id: inner.id } })).status()).toBe(403);
  expect((await vp.request.delete(`/api/projects/${project.id}/folders/${shared.id}`)).status()).toBe(403);
  // and may read what a delete would touch, without being offered it
  expect(await (await vp.request.get(`/api/projects/${project.id}/folders/${shared.id}`)).json()).toMatchObject({ canDeleteContents: false });
  await viewerCtx.close();
});

test("nested folders: a six-level trail folds its middle into a menu and never overflows a phone", async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await signIn(page);
  const project = await createProject(page, "A project with a rather long name for a phone");
  let parent: string | null = null;
  const chain: F[] = [];
  for (let i = 1; i <= 6; i++) {
    const f = await mkFolder(page, project.id, `Level ${i} with a long descriptive folder name`, parent);
    chain.push(f);
    parent = f.id;
  }
  await page.goto(`/p/${project.id}/f/${chain[5].id}`);
  const nav = crumbs(page);
  await expect(nav.locator('[aria-current="page"]')).toHaveText(chain[5].name);
  // project › … › level 5 › level 6
  await expect(nav.getByTestId("project-crumb")).toBeVisible();
  await expect(nav.getByTestId("folder-crumb")).toHaveCount(1);
  await expect(nav.getByTestId("folder-crumb")).toHaveText(chain[4].name);
  const more = nav.getByRole("button", { name: "4 more folders" });
  await expect(more).toBeVisible();
  // nothing runs off the side; the last name is cut with an ellipsis
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  expect(await nav.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  expect(await nav.locator('[aria-current="page"]').evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  const box = (await nav.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(390 - 15);
  // the fold lists the hidden levels, top first, and each opens
  await more.click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem")).toHaveText(chain.slice(0, 4).map((f) => f.name));
  await menu.getByRole("menuitem", { name: chain[1].name }).click();
  await page.waitForURL(`**/p/${project.id}/f/${chain[1].id}`);
  // three levels down from the project fits without a fold
  await expect(crumbs(page).getByRole("button", { name: /more folder/ })).toHaveCount(0);
  await expect(crumbs(page).getByTestId("folder-crumb")).toHaveText([chain[0].name]);
  await ctx.close();
});
