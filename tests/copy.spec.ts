import { promises as fs } from "node:fs";
import path from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { FIXTURE, signIn } from "./helpers";

/**
 * "Copy or move to…" (docs/auto-pages.md, "Copy or move"): markup goes to the
 * page with the SAME ADDRESS in the project picked — the one there, or a new
 * one filed by its address as Auto pages files pages. A copy never touches
 * the source; a move is always undoable; nothing is lost. Undo is where
 * people look: the notice, "Brought in" in the target project, "Moved away"
 * in the source, the line on the page's comments. Against the local store,
 * which implements what migration 013's functions do in SQL (exercised on a
 * scratch Postgres separately). Rows are compared by id, not just counted.
 */

const RUN = Date.now().toString(16).split("").reverse().join("").slice(0, 6);
const SITE = new URL(FIXTURE).origin;
const OTHER = SITE.replace("localhost", "127.0.0.1");
const DIAMONDS = `${SITE}/diamonds`;
const STORE = path.join(process.cwd(), ".data", "redline.json");
const IFRAME = 'iframe[title="Page under review"]';
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

type Review = { id: string; url: string; title: string; project_id: string; folder_id?: string | null; archived_at?: string | null; merged_into?: string | null; auto_placed?: boolean; kind?: string | null };
type Comment = { id: string; review_id: string; parent_id: string | null; body: string; author_name: string; created_at: string; resolved: boolean; anchor: unknown; attachments: { id: string; url: string }[] };
type Row = { id: string; review_id: string } & Record<string, unknown>;
type Stored = {
  reviews: Record<string, Review & Record<string, unknown>>;
  comments: Record<string, Comment & Record<string, unknown>>;
  shapes: Record<string, Row>;
  textEdits: Record<string, Row & { selector: string }>;
  folders: Record<string, { id: string; project_id: string; name: string; auto_key?: string | null }>;
  pageKeys: Record<string, { project_id: string; page_key: string; review_id: string }>;
  merges: Record<string, { id: string; mode?: string; undone_at: string | null; copied?: { comments: { id: string; from: string }[] } | null }>;
  pageEvents: { project_id: string; action: string; details: Record<string, unknown> }[];
};
type Plan = { target: { id: string; title: string } | null; picked: boolean; warning: string | null; placed: string[] | null; modes: string[]; counts: { comments: number; replies: number; drawings: number; copy: number; states: number }; conflicts: { id: string; label: string }[] };
type Result = { merge: { id: string }; kind: "copy" | "merge" | "move"; page: { id: string; title: string; project_id: string }; page_created: boolean };

const readStore = async () => JSON.parse(await fs.readFile(STORE, "utf8")) as Stored;

async function newProject(req: APIRequestContext, name: string) {
  const res = await req.post("/api/projects", { data: { name } });
  expect(res.ok()).toBeTruthy();
  return (await res.json()).project.id as string;
}
async function addPage(req: APIRequestContext, projectId: string, url: string, extra: Record<string, unknown> = {}) {
  const res = await req.post("/api/reviews", { data: { project_id: projectId, url, viewport: 1440, ...extra } });
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()).review as Review;
}
async function folder(req: APIRequestContext, projectId: string, name: string) {
  const res = await req.post(`/api/projects/${projectId}/folders`, { data: { name } });
  expect(res.status()).toBe(200);
  return (await res.json()).folder.id as string;
}
const autoOn = async (req: APIRequestContext, projectId: string) => expect((await req.patch(`/api/projects/${projectId}`, { data: { auto_pages: true } })).status()).toBe(200);
/** What Auto pages does when someone browses to `path` in the project: the page of the address, filed by it. */
async function autoPage(req: APIRequestContext, projectId: string, p: string) {
  await autoOn(req, projectId);
  const res = await req.post(`/api/projects/${projectId}/pages/ensure`, { data: { url: SITE + p, start: SITE + "/", title: "Round | Fixture House", site_name: "Fixture House" } });
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()).review as Review;
}
const anchor = { selector: "h1", fx: 0.5, fy: 0.5, px: 300, py: 120 };
async function comment(req: APIRequestContext, reviewId: string, body: string, parent_id?: string, attachments?: unknown[]) {
  const res = await req.post(`/api/reviews/${reviewId}/comments`, { data: { body, viewport_width: 1440, anchor: parent_id ? null : anchor, parent_id: parent_id ?? null, attachments } });
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()).comment as Comment;
}
async function shape(req: APIRequestContext, reviewId: string, id: string) {
  const now = new Date().toISOString();
  const res = await req.put(`/api/reviews/${reviewId}/shapes`, { data: { id, review_id: reviewId, viewport_width: 1440, type: "rect", data: { x: 10, y: 10, w: 50, h: 40 }, style: { stroke: "#e2342b", width: 2, opacity: 1 }, z: 1, created_at: now, updated_at: now } });
  expect(res.status(), await res.text()).toBe(200);
}
async function copyEdit(req: APIRequestContext, reviewId: string, selector: string, after: string) {
  const res = await req.put(`/api/reviews/${reviewId}/text-edits`, { data: { selector, label: `the block “${selector}”`, before_html: "Original words", after_html: after, viewport_width: 1440 } });
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()).edit as { id: string };
}
async function attachment(req: APIRequestContext, reviewId: string) {
  const up = await req.post(`/api/reviews/${reviewId}/attachments`, { headers: { "content-type": "image/png" }, data: PNG });
  expect(up.status()).toBe(200);
  return (await up.json()) as { id: string; url: string };
}
const plan = async (req: APIRequestContext, source: string, to: string) => {
  const res = await req.get(`/api/reviews/${source}/transfer?to=${to}`);
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()) as Plan;
};
const transfer = (req: APIRequestContext, source: string, to: string, mode: "copy" | "move") => req.post(`/api/reviews/${source}/transfer`, { data: { to, mode } });
async function transferred(req: APIRequestContext, source: string, to: string, mode: "copy" | "move") {
  const res = await transfer(req, source, to, mode);
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()) as Result;
}
/** Every row of a page and the page itself, as stored — what a copy must leave exactly as it was. */
function rowsOf(store: Stored, reviewId: string) {
  const on = <T extends { review_id: string; id: string }>(rows: Record<string, T>) => Object.values(rows).filter((r) => r.review_id === reviewId).sort((a, b) => a.id.localeCompare(b.id));
  const keys = Object.values(store.pageKeys).filter((k) => k.review_id === reviewId).map((k) => ({ ...k, created_at: undefined }));
  return { review: store.reviews[reviewId], comments: on(store.comments), shapes: on(store.shapes), edits: on(store.textEdits), keys };
}
/**
 * A project's pages, folders, keys and markup, as stored — what "Remove
 * copies" must restore. Clocks are left out, and so are previews: opening a
 * page in the workspace captures one.
 */
function projectOf(store: Stored, projectId: string) {
  // a folder that was never set and one set back to none are the same
  const pages = Object.values(store.reviews)
    .filter((r) => r.project_id === projectId)
    .map((r) => ({ ...r, folder_id: r.folder_id ?? null, auto_folder_id: r.auto_folder_id ?? null, updated_at: undefined, thumbnail_url: undefined, thumbnail_at: undefined }));
  const ids = new Set(pages.map((r) => r.id));
  const on = <T extends { review_id: string }>(rows: Record<string, T>) => Object.values(rows).filter((r) => ids.has(r.review_id));
  return {
    pages: pages.sort((a, b) => a.id.localeCompare(b.id)),
    folders: Object.values(store.folders).filter((f) => f.project_id === projectId).map((f) => ({ ...f, updated_at: undefined })),
    keys: Object.values(store.pageKeys).filter((k) => k.project_id === projectId).map((k) => ({ ...k, created_at: undefined })),
    comments: on(store.comments),
    shapes: on(store.shapes),
    edits: on(store.textEdits),
  };
}
/** The copy's comments as people see them: same words, people, times and pins, a reply under its thread. */
const asSeen = (store: Stored, reviewId: string) =>
  Object.values(store.comments)
    .filter((c) => c.review_id === reviewId)
    .map((c) => ({ body: c.body, author: c.author_name, at: c.created_at, resolved: c.resolved, anchor: c.anchor, reply_to: c.parent_id ? store.comments[c.parent_id]?.body : null, attachments: c.attachments.length }))
    .sort((a, b) => a.at.localeCompare(b.at) || a.body.localeCompare(b.body));

async function openWorkspace(page: Page, reviewId: string, heading: string) {
  await page.goto(`/r/${reviewId}`);
  await expect(page.frameLocator(IFRAME).locator("h1")).toHaveText(heading);
  await expect(page.locator('header [role="switch"][aria-label="Auto pages"]:visible, header [data-testid="auto-pages-state"]').first()).toBeVisible();
}

/** Project A ("Shopping Pages") with /diamonds and everything on it; project B ("Gem House (Staging)") with only its landing page. */
async function ownersSetup(page: Page, tag: string) {
  const req = page.request;
  const a = await newProject(req, `Shopping Pages ${tag} ${RUN}`);
  const b = await newProject(req, `Gem House (Staging) ${tag} ${RUN}`);
  const listings = await folder(req, a, "Listings");
  const source = await addPage(req, a, DIAMONDS, { title: "Diamond Listing Page", folder_id: listings });
  const home = await addPage(req, b, `${SITE}/`, { title: "Home" });
  const file = await attachment(req, source.id);
  const c1 = await comment(req, source.id, "Price is cut off", undefined, [{ id: file.id, name: "cut.png", url: file.url, w: 1, h: 1 }]);
  const r1 = await comment(req, source.id, "Same on tablet", c1.id);
  const c2 = await comment(req, source.id, "Grade badge overlaps");
  await shape(req, source.id, `shp-${tag}-${RUN}`);
  const edit = await copyEdit(req, source.id, "p.lead", "Every stone, graded");
  return { a, b, listings, source, home, file, c1, r1, c2, edit, aName: `Shopping Pages ${tag} ${RUN}`, bName: `Gem House (Staging) ${tag} ${RUN}` };
}

test("the owner's case, copy: B (only its landing page) gets its own /diamonds — filed by its address, as Auto pages files it — with copies of everything; A is untouched; B's landing page gets none; Auto pages finds them at /diamonds; “Remove copies” restores B exactly", async ({ page }) => {
  await signIn(page, `Mira ${RUN}`);
  const s = await ownersSetup(page, "copy");
  // Auto pages is off in B: the copy is filed by its address all the same
  const before = await readStore();
  const sourceBefore = rowsOf(before, s.source.id);
  const bBefore = projectOf(before, s.b);

  await page.goto(`/p/${s.a}/f/${s.listings}`);
  const card = page.locator(`[data-testid="page-tile"][data-review-id="${s.source.id}"]`);
  await card.getByRole("button", { name: "Options for Diamond Listing Page" }).click();
  await page.getByRole("menuitem", { name: "Copy or move to…" }).click();
  let dialog = page.getByRole("dialog", { name: "Copy or move “Diamond Listing Page” to…" });
  await expect(dialog.getByTestId("transfer-projects").locator(`[data-project-id="${s.a}"]`)).toContainText("this project");
  // nothing is picked for you
  await expect(dialog.locator("input:checked")).toHaveCount(0);
  await dialog.getByRole("radio", { name: s.bName }).click();
  await dialog.getByRole("button", { name: "Next" }).click();
  dialog = page.getByRole("dialog", { name: `Copy to ${s.bName}` });
  // B has no Diamonds section yet: /diamonds alone goes to the root, as Auto pages files /about
  await expect(dialog.getByTestId("transfer-where")).toHaveText(`A new page “Diamond Listing Page” will be created at the top level of ${s.bName}.`);
  // Copy is the default, and says what it does
  await expect(dialog.getByRole("radio", { name: "Copy" })).toBeChecked();
  await expect(dialog.getByTestId("transfer-copy")).toContainText(`The original stays exactly as it is in ${s.aName}; the copy gets its own comments from now on.`);
  await expect(dialog.getByTestId("transfer-counts")).toHaveText("Copies 3 comments (1 reply), 1 drawing and 1 copy change.");
  await expect(dialog.getByTestId("transfer-undo-note")).toContainText(`“Brought in” at the bottom of ${s.bName}`);
  await dialog.getByRole("button", { name: `Copy 3 comments to ${s.bName}` }).click();

  // the notice: what happened, Undo, Open — still there after 15 seconds
  const done = page.getByTestId("transfer-done");
  await expect(done).toContainText(`Copied 3 comments, 1 drawing and 1 copy change to a new page “Diamond Listing Page” in ${s.bName}.`);
  await expect(done.getByRole("button", { name: "Undo" })).toBeVisible();
  await expect(done.getByRole("link", { name: "Open" })).toBeVisible();
  await page.waitForTimeout(15_000);
  await expect(done).toBeVisible();
  await expect(card).toBeVisible();

  const after = await readStore();
  const copy = Object.values(after.reviews).find((r) => r.project_id === s.b && r.url === DIAMONDS)!;
  expect(copy).toMatchObject({ title: "Diamond Listing Page", auto_placed: true, kind: "page" });
  expect(copy.folder_id ?? null).toBeNull();
  expect(rowsOf(after, s.source.id)).toEqual(sourceBefore);
  expect(asSeen(after, copy.id)).toEqual(asSeen(before, s.source.id));
  const copied = Object.values(after.comments).filter((c) => c.review_id === copy.id);
  expect(copied.filter((c) => [s.c1.id, s.r1.id, s.c2.id].includes(c.id))).toHaveLength(0);
  expect(Object.values(after.shapes).filter((x) => x.review_id === copy.id)).toHaveLength(1);
  expect(Object.values(after.textEdits).filter((x) => x.review_id === copy.id).map((e) => e.selector)).toEqual(["p.lead"]);
  expect(Object.values(after.comments).filter((c) => c.review_id === s.home.id)).toHaveLength(0);
  expect(Object.values(after.pageKeys).find((k) => k.project_id === s.b && k.page_key.endsWith("/diamonds"))?.review_id).toBe(copy.id);
  expect(after.pageEvents.some((e) => e.project_id === s.b && e.action === "page.copy")).toBe(true);
  // the copy is logged with every new id; nothing was logged against A's rows
  const log = Object.values(after.merges).find((m) => m.mode === "copy" && m.copied?.comments.some((c) => c.from === s.c1.id))!;
  expect(log.copied!.comments.map((c) => c.id).sort()).toEqual(copied.map((c) => c.id).sort());
  // the attachment opens on the copy
  const copiedRoot = copied.find((c) => c.body === "Price is cut off")!;
  const img = await page.request.get(`/api/attachments/${copiedRoot.id}/${s.file.id}`);
  expect(img.status()).toBe(200);
  expect(img.headers()["content-type"]).toContain("image/png");

  // browsing B with Auto pages: its landing page shows none of them, /diamonds shows them all — and the way back
  await autoOn(page.request, s.b);
  await openWorkspace(page, s.home.id, "Fine jewellery, made to last");
  await expect(page.locator("aside").getByText("Price is cut off")).toHaveCount(0);
  await page.getByRole("button", { name: "Address" }).click();
  await page.getByRole("textbox", { name: "Go to address" }).fill(DIAMONDS);
  await page.keyboard.press("Enter");
  await expect(page.frameLocator(IFRAME).locator("h1")).toHaveText("All diamonds");
  await expect(page.locator("aside").getByText("Price is cut off")).toBeVisible();
  await expect(page.locator("aside").getByText("Grade badge overlaps")).toBeVisible();
  await expect(page.getByTestId("arrival")).toHaveText(`3 comments, 1 drawing and 1 copy change were copied here from “Diamond Listing Page” (${s.aName}) · Remove copies`);
  // back on the landing page: still none
  await page.goBack();
  await expect(page.frameLocator(IFRAME).locator("h1")).toHaveText("Fine jewellery, made to last");
  await expect(page.locator("aside").getByText("Price is cut off")).toHaveCount(0);

  // “Brought in (1)” on B: Remove copies — B exactly as before, the page made for them gone too
  await page.goto(`/p/${s.b}`);
  await page.getByRole("button", { name: "Brought in (1)" }).click();
  const list = page.getByRole("dialog", { name: "Brought in" });
  await expect(list.getByTestId("brought-in-row")).toContainText(`3 comments, 1 drawing and 1 copy change were copied onto “Diamond Listing Page” from “Diamond Listing Page” (${s.aName}), just now by Mira ${RUN}.`);
  await list.getByRole("button", { name: "Remove copies" }).click();
  await expect(list.getByText("Removed the copies, and the page “Diamond Listing Page” they were on.")).toBeVisible();
  const removed = await readStore();
  expect(projectOf(removed, s.b)).toEqual(bBefore);
  expect(rowsOf(removed, s.source.id)).toEqual(sourceBefore);

  // copied again, the page is an auto page of B: when Auto pages makes the Diamonds folder, the copy moves into it
  const again = await transferred(page.request, s.source.id, s.b, "copy");
  const round = await autoPage(page.request, s.b, "/diamonds/round");
  const filed = await readStore();
  const diamondsFolder = filed.reviews[round.id].folder_id!;
  expect(filed.folders[diamondsFolder]).toMatchObject({ name: "Diamonds", auto_key: "/diamonds" });
  expect(filed.reviews[again.page.id].folder_id).toBe(diamondsFolder);
});

test("the owner's case, move: the page itself goes to B, filed by its address; “Moved away” in A moves it back into its old folder; the line on its comments undoes it too", async ({ page }) => {
  await signIn(page, `Mira ${RUN}`);
  const s = await ownersSetup(page, "move");
  const round = await autoPage(page.request, s.b, "/diamonds/round");
  const diamondsFolder = (await readStore()).reviews[round.id].folder_id!;
  const before = await readStore();
  const markup = rowsOf(before, s.source.id);

  await page.goto(`/p/${s.a}/f/${s.listings}`);
  await page.locator(`[data-testid="page-tile"][data-review-id="${s.source.id}"]`).getByRole("button", { name: "Options for Diamond Listing Page" }).click();
  await page.getByRole("menuitem", { name: "Copy or move to…" }).click();
  let dialog = page.getByRole("dialog", { name: "Copy or move “Diamond Listing Page” to…" });
  await dialog.getByRole("radio", { name: s.bName }).click();
  await dialog.getByRole("button", { name: "Next" }).click();
  await page.getByRole("dialog").getByRole("radio", { name: "Move" }).click();
  dialog = page.getByRole("dialog", { name: `Move to ${s.bName}` });
  await expect(dialog.getByTestId("transfer-where")).toHaveText(`“Diamond Listing Page” moves to ${s.bName} › Diamonds, with everything on it.`);
  await dialog.getByRole("button", { name: `Move the page to ${s.bName}` }).click();
  await expect(page.getByTestId("transfer-done")).toContainText(`Moved “Diamond Listing Page” to ${s.bName}.`);
  await expect(page.locator(`[data-testid="page-tile"][data-review-id="${s.source.id}"]`)).toHaveCount(0);

  const moved = await readStore();
  // the same row, every piece of markup on it, in B's Diamonds folder; its address opens it in B
  expect(moved.reviews[s.source.id]).toMatchObject({ project_id: s.b, folder_id: diamondsFolder, auto_placed: true });
  expect({ ...rowsOf(moved, s.source.id), review: null, keys: null }).toEqual({ ...markup, review: null, keys: null });
  expect(Object.values(moved.pageKeys).find((k) => k.project_id === s.b && k.page_key.endsWith("/diamonds"))?.review_id).toBe(s.source.id);

  // findable from both ends: Moved away (1) in A, Brought in (1) in B, the line on the page's comments
  await page.goto(`/p/${s.b}`);
  await expect(page.getByRole("button", { name: "Brought in (1)" })).toBeVisible();
  await openWorkspace(page, s.source.id, "All diamonds");
  await expect(page.getByTestId("arrival")).toHaveText(`This page was moved here from ${s.aName} · Undo`);
  await page.goto(`/p/${s.a}`);
  await page.getByRole("button", { name: "Moved away (1)" }).click();
  const list = page.getByRole("dialog", { name: "Moved away" });
  await expect(list.getByTestId("moved-page")).toContainText(`Moved just now by Mira ${RUN} to ${s.bName}, with everything on it.`);
  await list.getByRole("button", { name: "Undo move" }).click();
  await expect(list.getByText("“Diamond Listing Page” is back in this project.")).toBeVisible();
  const back = await readStore();
  expect(back.reviews[s.source.id]).toMatchObject({ project_id: s.a, folder_id: s.listings });
  expect(rowsOf(back, s.source.id)).toEqual({ ...markup, review: back.reviews[s.source.id] });
  expect(Object.values(back.pageKeys).filter((k) => k.review_id === s.source.id).map((k) => k.project_id)).toEqual([s.a]);
  expect(Object.values(back.reviews).filter((r) => r.project_id === s.b && r.url === DIAMONDS)).toHaveLength(0);

  // and once more, undone from the line on the page's comments
  const again = await transferred(page.request, s.source.id, s.b, "move");
  await openWorkspace(page, s.source.id, "All diamonds");
  await page.getByTestId("arrival").getByRole("button", { name: "Undo" }).click();
  await expect(page.getByTestId("arrival")).toHaveText(`“Diamond Listing Page” is back in its project.`);
  await expect.poll(async () => (await readStore()).reviews[s.source.id].project_id).toBe(s.a);
  expect((await readStore()).merges[again.merge.id].undone_at).toBeTruthy();
});

test("B already has /diamonds: copy and move both land on it, its own copy edit wins and the other is listed; the line on its comments removes the copies", async ({ page }) => {
  await signIn(page, `Mira ${RUN}`);
  const s = await ownersSetup(page, "there");
  const there = await addPage(page.request, s.b, DIAMONDS, { title: "Diamonds" });
  const own = await copyEdit(page.request, there.id, "p.lead", "B's own words");
  const ownThread = await comment(page.request, there.id, "B's own thread");
  const before = await readStore();

  const p = await plan(page.request, s.source.id, s.b);
  expect(p).toMatchObject({ target: { id: there.id, title: "Diamonds" }, placed: null, modes: ["copy", "move"], counts: { comments: 3, replies: 1, drawings: 1, copy: 0 }, conflicts: [{ id: s.edit.id, label: "the block “p.lead”" }] });
  await page.goto(`/p/${s.a}/f/${s.listings}`);
  await page.locator(`[data-testid="page-tile"][data-review-id="${s.source.id}"]`).getByRole("button", { name: "Options for Diamond Listing Page" }).click();
  await page.getByRole("menuitem", { name: "Copy or move to…" }).click();
  await page.getByRole("dialog").getByRole("radio", { name: s.bName }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Next" }).click();
  const dialog = page.getByRole("dialog", { name: `Copy to ${s.bName}` });
  await expect(dialog.getByTestId("transfer-where")).toHaveText(`The markup goes onto “Diamonds” (/diamonds) in ${s.bName}.`);
  await expect(dialog.getByTestId("transfer-conflicts")).toContainText("1 copy change isn't copied, because “Diamonds” already changes the same text:");
  await expect(dialog.getByTestId("transfer-conflicts")).toContainText("the block “p.lead”");
  await dialog.getByRole("button", { name: "Copy 3 comments to “Diamonds”" }).click();
  await expect(page.getByTestId("transfer-done")).toContainText(`Copied 3 comments and 1 drawing to “Diamonds” in ${s.bName}.`);
  let store = await readStore();
  expect(store.textEdits[own.id]).toMatchObject({ review_id: there.id, after_html: "B's own words" });
  expect(Object.values(store.comments).filter((c) => c.review_id === there.id)).toHaveLength(4);
  expect(rowsOf(store, s.source.id)).toEqual(rowsOf(before, s.source.id));

  // the line on Diamonds' comments: Remove copies — the page stays (it was B's own), with its own thread and edit
  await openWorkspace(page, there.id, "All diamonds");
  await page.getByTestId("arrival").getByRole("button", { name: "Remove copies" }).click();
  await expect(page.getByTestId("arrival")).toHaveText("Removed the copies from “Diamonds”.");
  await expect.poll(async () => Object.values((await readStore()).comments).filter((c) => c.review_id === there.id).map((c) => c.id)).toEqual([ownThread.id]);
  store = await readStore();
  expect(projectOf(store, s.b)).toEqual(projectOf(before, s.b));

  // move: a merge onto it — A's page goes to Moved away in A, B lists it under Brought in; undo puts it all back
  const moved = await transferred(page.request, s.source.id, s.b, "move");
  expect(moved).toMatchObject({ kind: "merge", page: { id: there.id } });
  store = await readStore();
  expect(store.reviews[s.source.id]).toMatchObject({ merged_into: there.id });
  expect(store.comments[s.c1.id].review_id).toBe(there.id);
  expect(store.textEdits[s.edit.id].review_id).toBe(s.source.id);
  const bIn = (await (await page.request.get(`/api/projects/${s.b}/merges?dir=in`)).json()).arrivals as { id: string; kind: string; can_undo: boolean }[];
  expect(bIn).toEqual([expect.objectContaining({ id: moved.merge.id, kind: "merge", can_undo: true })]);
  expect((await (await page.request.post(`/api/merges/${moved.merge.id}/undo`)).json()).merge.undone_at).toBeTruthy();
  expect(rowsOf(await readStore(), s.source.id)).toEqual({ ...rowsOf(before, s.source.id), review: (await readStore()).reviews[s.source.id] });
});

test("a project goes by address, never onto its landing page; a specific page — another address, another project — only when picked, after the warning; another website never", async ({ page }) => {
  await signIn(page, `Mira ${RUN}`);
  const s = await ownersSetup(page, "addr");
  // (a) B, the project: it has only its landing page, so the copy makes /diamonds — never "/"
  const p = await plan(page.request, s.source.id, s.b);
  expect(p).toMatchObject({ target: null, picked: false, warning: null, placed: [], modes: ["copy", "move"] });
  // (b) B's landing page, picked: copy and move both possible, after the warning (409 without confirm)
  const picked = await page.request.get(`/api/reviews/${s.source.id}/transfer?page=${s.home.id}`);
  const warning = "Comments made on /diamonds will show on “Home” (/) — pins may land on the wrong elements.";
  expect(await picked.json()).toMatchObject({ target: { id: s.home.id, path: "/" }, picked: true, warning, modes: ["copy", "move"] });
  const unconfirmed = await page.request.post(`/api/reviews/${s.source.id}/transfer`, { data: { page: s.home.id, mode: "copy" } });
  expect(unconfirmed.status()).toBe(409);
  expect(await unconfirmed.json()).toMatchObject({ needs_confirm: true, error: warning });
  expect(Object.values((await readStore()).comments).filter((c) => c.review_id === s.home.id)).toHaveLength(0);

  // in the dialog: the project first and recommended; the page only from the picker, nothing picked for you
  await page.goto(`/p/${s.a}/f/${s.listings}`);
  await page.locator(`[data-testid="page-tile"][data-review-id="${s.source.id}"]`).getByRole("button", { name: "Options for Diamond Listing Page" }).click();
  await page.getByRole("menuitem", { name: "Copy or move to…" }).click();
  let dialog = page.getByRole("dialog", { name: "Copy or move “Diamond Listing Page” to…" });
  await expect(dialog.getByText("A project · recommended")).toBeVisible();
  await dialog.getByTestId("transfer-pick-page").click();
  await expect(dialog.locator("input:checked")).toHaveCount(0);
  const targets = dialog.getByTestId("merge-targets");
  await targets.getByRole("button", { name: s.bName }).click();
  await targets.locator(`[data-review-id="${s.home.id}"]`).click();
  await dialog.getByRole("button", { name: "Next" }).click();
  dialog = page.getByRole("dialog", { name: "Copy to “Home”" });
  await expect(dialog.getByTestId("transfer-where")).toHaveText(`The markup goes onto “Home” (/) in ${s.bName}.`);
  await expect(dialog.getByTestId("transfer-warning")).toHaveText(warning);
  await dialog.getByRole("button", { name: "Copy anyway: comments made on /diamonds will show on “Home” (/) — pins may land on the wrong elements" }).click();
  await expect(page.getByTestId("transfer-done")).toContainText(`Copied 3 comments, 1 drawing and 1 copy change to “Home” in ${s.bName}.`);
  const onHome = Object.values((await readStore()).comments).filter((c) => c.review_id === s.home.id);
  expect(onHome.map((c) => c.body).sort()).toEqual(["Grade badge overlaps", "Price is cut off", "Same on tablet"]);
  // the address isn't claimed for "/" — /diamonds still makes its own page there
  expect((await plan(page.request, s.source.id, s.b)).target).toBeNull();
  await page.getByTestId("transfer-done").getByRole("button", { name: "Undo" }).click();
  await expect.poll(async () => Object.values((await readStore()).comments).filter((c) => c.review_id === s.home.id).length).toBe(0);

  // a move onto a picked page in another project at another address works too, and undoes
  const moved = await page.request.post(`/api/reviews/${s.source.id}/transfer`, { data: { page: s.home.id, mode: "move", confirm: true } });
  expect(moved.status(), await moved.text()).toBe(200);
  const m = (await moved.json()) as Result;
  expect(m.kind).toBe("merge");
  expect((await readStore()).comments[s.c1.id].review_id).toBe(s.home.id);
  expect((await page.request.post(`/api/merges/${m.merge.id}/undo`)).status()).toBe(200);
  expect((await readStore()).comments[s.c1.id].review_id).toBe(s.source.id);

  // within A, with no other page at /diamonds: the project offers nothing — “Choose another page instead…” goes to the pages
  await page.goto(`/p/${s.a}/f/${s.listings}`);
  await page.locator(`[data-testid="page-tile"][data-review-id="${s.source.id}"]`).getByRole("button", { name: "Options for Diamond Listing Page" }).click();
  await page.getByRole("menuitem", { name: "Copy or move to…" }).click();
  // its own project is a dead end here: greyed out, saying why; a specific page is the way
  const own = page.getByRole("dialog").getByTestId("transfer-projects").locator(`[data-project-id="${s.a}"]`);
  await expect(own.getByRole("radio")).toBeDisabled();
  await expect(own).toContainText("No other page has this address here.");
  await page.getByTestId("transfer-pick-page").click();
  await expect(page.getByRole("dialog", { name: "Copy or move “Diamond Listing Page” to…" }).getByTestId("transfer-pages")).toBeVisible();

  // another website: refused as a project and as a page
  const live = await newProject(page.request, `Gem House (Live) ${RUN}`);
  const liveHome = await addPage(page.request, live, `${OTHER}/`, { title: "Live home" });
  const dests = (await (await page.request.get(`/api/reviews/${s.source.id}/transfer`)).json()).projects as { id: string; refusal: string | null }[];
  expect(dests.find((d) => d.id === live)?.refusal).toBe(`“Gem House (Live) ${RUN}” is for another website (${new URL(OTHER).host}), so markup from ${new URL(SITE).host} can't go there — each website keeps its own comments.`);
  expect((await transfer(page.request, s.source.id, live, "copy")).status()).toBe(400);
  const asPage = await page.request.post(`/api/reviews/${s.source.id}/transfer`, { data: { page: liveHome.id, mode: "copy", confirm: true } });
  expect(asPage.status()).toBe(400);
  expect((await asPage.json()).error).toBe(`These pages are on different websites (${new URL(SITE).host} and ${new URL(OTHER).host}), so markup can't be copied or moved between them — each website keeps its own comments.`);
});

test("Remove copies is refused once someone replied to a copied thread (or edited a copy) — nothing is deleted then", async ({ page }) => {
  await signIn(page, `Mira ${RUN}`);
  const s = await ownersSetup(page, "reply");
  const done = await transferred(page.request, s.source.id, s.b, "copy");
  const store = await readStore();
  const root = Object.values(store.comments).find((c) => c.review_id === done.page.id && c.body === "Price is cut off")!;
  const reply = await comment(page.request, done.page.id, "Fixed on staging?", root.id);
  const res = await page.request.post(`/api/merges/${done.merge.id}/undo`);
  expect(res.status()).toBe(409);
  expect((await res.json()).error).toBe("1 copied thread was replied to since — remove them by hand if you're sure.");
  const after = await readStore();
  expect(Object.values(after.comments).filter((c) => c.review_id === done.page.id)).toHaveLength(4);
  expect(after.comments[reply.id]).toBeTruthy();
  // the reply gone again, an edited copy is refused the same way
  expect((await page.request.delete(`/api/comments/${reply.id}`)).status()).toBe(200);
  expect((await page.request.patch(`/api/comments/${root.id}`, { data: { action: "resolve", resolved: true } })).status()).toBe(200);
  const edited = await page.request.post(`/api/merges/${done.merge.id}/undo`);
  expect(edited.status()).toBe(409);
  expect((await edited.json()).error).toBe("1 copied comment was edited, resolved or reacted to since — remove them by hand if you're sure.");
  // in Brought in it says so too, and the copies stay
  await page.goto(`/p/${s.b}`);
  await page.getByRole("button", { name: "Brought in (1)" }).click();
  await page.getByRole("dialog", { name: "Brought in" }).getByRole("button", { name: "Remove copies" }).click();
  await expect(page.getByRole("dialog", { name: "Brought in" }).getByText("1 copied comment was edited, resolved or reacted to since — remove them by hand if you're sure.")).toBeVisible();
  expect(Object.values((await readStore()).comments).filter((c) => c.review_id === done.page.id)).toHaveLength(3);
});

test("a copy's attachments keep opening after the original page is deleted; viewers see no line and can't undo", async ({ page, browser }) => {
  await signIn(page, `Mira ${RUN}`);
  const s = await ownersSetup(page, "att");
  // an inline image too, as older comments carry them
  const inline = await comment(page.request, s.source.id, "Inline image", undefined, [{ id: "inl1", name: "inline.png", url: `data:image/png;base64,${PNG.toString("base64")}` }]);
  // the original has a preview: the page the copy makes gets a file of its own
  const shot = await page.request.post(`/api/reviews/${s.source.id}/thumbnail`);
  expect(shot.status(), await shot.text()).toBe(200);
  const done = await transferred(page.request, s.source.id, s.b, "copy");
  const preview = (await readStore()).reviews[done.page.id].thumbnail_url as string;
  expect(preview).toContain(`/api/thumbnail/${done.page.id}`);
  expect((await page.request.delete(`/api/reviews/${s.source.id}`)).status()).toBe(200);
  const store = await readStore();
  expect(store.reviews[s.source.id]).toBeUndefined();
  expect(store.comments[inline.id]).toBeUndefined();
  const copies = Object.values(store.comments).filter((c) => c.review_id === done.page.id);
  for (const [body, att] of [["Price is cut off", s.file.id], ["Inline image", "inl1"]]) {
    const c = copies.find((x) => x.body === body)!;
    const res = await page.request.get(`/api/attachments/${c.id}/${att}`);
    expect(res.status(), body).toBe(200);
    expect(res.headers()["content-type"]).toContain("image/png");
  }
  const thumb = await page.request.get(preview);
  expect(thumb.status()).toBe(200);
  expect(thumb.headers()["content-type"]).toContain("image/jpeg");
  // a viewer of B: no line, no undo
  const ctx = await browser.newContext();
  const vp = await ctx.newPage();
  const viewer = await signIn(vp, `Vida ${RUN}`);
  expect((await page.request.post(`/api/projects/${s.b}/members`, { data: { email: viewer.email, role: "view" } })).ok()).toBeTruthy();
  expect((await (await vp.request.get(`/api/reviews/${done.page.id}/arrivals`)).json()).arrivals).toEqual([]);
  expect((await vp.request.post(`/api/merges/${done.merge.id}/undo`)).status()).toBe(403);
  await ctx.close();
});

test("Free plan: a copy that makes a page needs room (402, nothing made); one onto the page that is there doesn't", async ({ page }) => {
  await signIn(page, `Fern ${RUN}`);
  const a = await newProject(page.request, `Free A ${RUN}`);
  const b = await newProject(page.request, `Free B ${RUN}`);
  // both projects made before the switch to Free (which owns one): B is a Free project with room for 3 pages
  await page.request.get("/api/billing/fake-checkout?plan=free");
  const source = await addPage(page.request, a, DIAMONDS, { title: "Diamond Listing Page" });
  await comment(page.request, source.id, "On the listing");
  for (const p of ["/", "/shop", "/about"]) await addPage(page.request, b, SITE + p);
  const before = projectOf(await readStore(), b);
  const full = await transfer(page.request, source.id, b, "copy");
  expect(full.status()).toBe(402);
  expect(await full.json()).toMatchObject({ upgrade: true });
  expect((await transfer(page.request, source.id, b, "move")).status()).toBe(402);
  expect(projectOf(await readStore(), b)).toEqual(before);
  // with /diamonds already in B (a page deleted for room), the copy lands on it and needs none
  const shop = Object.values((await readStore()).reviews).find((r) => r.project_id === b && r.url === `${SITE}/shop`)!;
  expect((await page.request.delete(`/api/reviews/${shop.id}`)).status()).toBe(200);
  const there = await addPage(page.request, b, DIAMONDS);
  const done = await transferred(page.request, source.id, b, "copy");
  expect(done).toMatchObject({ kind: "copy", page: { id: there.id }, page_created: false });
});

test("filing undone: B's own section page /shop, moved into a new “Shop” folder by the copy (or move) of /shop/rings/gold-ring, goes back to the root on undo, and the folders go", async ({ page }) => {
  await signIn(page, `Mira ${RUN}`);
  const a = await newProject(page.request, `Section A ${RUN}`);
  const b = await newProject(page.request, `Section B ${RUN}`);
  const gold = await addPage(page.request, a, `${SITE}/shop/rings/gold-ring`, { title: "Gold Ring" });
  await comment(page.request, gold.id, "Engraving is cut off");
  // B: Auto pages filed /shop at its root (no Shop folder yet)
  const shop = await autoPage(page.request, b, "/shop");
  expect((await readStore()).reviews[shop.id].folder_id ?? null).toBeNull();
  const bBefore = projectOf(await readStore(), b);
  for (const mode of ["copy", "move"] as const) {
    const done = await transferred(page.request, gold.id, b, mode);
    const filed = await readStore();
    const shopFolder = filed.reviews[shop.id].folder_id!;
    expect(filed.folders[shopFolder]).toMatchObject({ name: "Shop", auto_key: "/shop" });
    expect(filed.folders[filed.reviews[done.page.id].folder_id!]).toMatchObject({ name: "Rings", auto_key: "/shop/rings" });
    const undo = await page.request.post(`/api/merges/${done.merge.id}/undo`);
    expect(undo.status(), await undo.text()).toBe(200);
    const after = await readStore();
    expect(projectOf(after, b), mode).toEqual(bBefore);
    expect(after.pageEvents.some((e) => e.action === "page.file" && e.details.undo === done.merge.id)).toBe(true);
  }
});

test("two people copying the same page to the same project at once: one page for the address — the other copy lands on it or is refused, never a second page", async ({ page }) => {
  await signIn(page, `Mira ${RUN}`);
  const s = await ownersSetup(page, "race");
  const answers = await Promise.all([transfer(page.request, s.source.id, s.b, "copy"), transfer(page.request, s.source.id, s.b, "copy"), transfer(page.request, s.source.id, s.b, "copy")]);
  const store = await readStore();
  const pages = Object.values(store.reviews).filter((r) => r.project_id === s.b && r.url === DIAMONDS);
  expect(pages).toHaveLength(1);
  let made = 0;
  for (const res of answers) {
    if (res.status() === 200) {
      const r = (await res.json()) as Result;
      expect(r.page.id).toBe(pages[0].id);
      if (r.page_created) made++;
    } else {
      expect(res.status()).toBe(409);
      expect((await res.json()).error).toBe(`Someone added a page for this address to “${s.bName}” at the same moment — try again: the markup will go onto that page.`);
    }
  }
  expect(made).toBe(1);
  // every copy that went through is on that one page, and each removes its own
  const copies = Object.values(store.merges).filter((m) => m.mode === "copy" && m.copied?.comments.some((c) => c.from === s.c1.id));
  expect(Object.values(store.comments).filter((c) => c.review_id === pages[0].id)).toHaveLength(3 * copies.length);
});

test("undo move leaves what people added in B since on a page at that address in B; an old link opened by someone only in A lands on A, which says the page moved", async ({ page, browser }) => {
  await signIn(page, `Mira ${RUN}`);
  const s = await ownersSetup(page, "since");
  const markup = rowsOf(await readStore(), s.source.id);
  const done = await transferred(page.request, s.source.id, s.b, "move");

  // someone in A only: the old link takes them to A, with the note
  const ctx = await browser.newContext();
  const other = await ctx.newPage();
  const ann = await signIn(other, `Ann ${RUN}`);
  expect((await page.request.post(`/api/projects/${s.a}/members`, { data: { email: ann.email, role: "edit" } })).ok()).toBeTruthy();
  await other.goto(`/r/${s.source.id}`);
  await expect(other).toHaveURL(new RegExp(`/p/${s.a}$`));
  await expect(other.getByText("This page was moved to another project.")).toBeVisible();
  await ctx.close();

  // work done in B on the moved page: a new thread with a reply, a drawing, and a reply to one of A's threads
  const bThread = await comment(page.request, s.source.id, "Made in Gem House");
  const bReply = await comment(page.request, s.source.id, "Agreed", bThread.id);
  const oldReply = await comment(page.request, s.source.id, "Still cut off on staging", s.c1.id);
  await shape(page.request, s.source.id, `shp-made-in-b-${RUN}`);

  await page.goto(`/p/${s.a}`);
  await page.getByRole("button", { name: "Moved away (1)" }).click();
  const list = page.getByRole("dialog", { name: "Moved away" });
  await list.getByRole("button", { name: "Undo move" }).click();
  await expect(list.getByText("“Diamond Listing Page” is back in this project. 2 comments and 1 drawing added in the other project since the move stayed there, on a page at the same address.")).toBeVisible();

  const back = await readStore();
  expect(back.reviews[s.source.id]).toMatchObject({ project_id: s.a, folder_id: s.listings });
  // A's page has exactly what it had, plus the reply to its own thread
  const now = rowsOf(back, s.source.id);
  expect(now.comments.map((c) => c.id).sort()).toEqual([...markup.comments.map((c) => c.id), oldReply.id].sort());
  expect(now.shapes.map((x) => x.id)).toEqual(markup.shapes.map((x) => x.id));
  expect(now.edits.map((x) => x.id)).toEqual(markup.edits.map((x) => x.id));
  // B keeps its own work on a page at /diamonds, which its address opens
  const stay = Object.values(back.reviews).find((r) => r.project_id === s.b && r.url === DIAMONDS)!;
  expect(Object.values(back.comments).filter((c) => c.review_id === stay.id).map((c) => c.id).sort()).toEqual([bThread.id, bReply.id].sort());
  expect(back.shapes[`shp-made-in-b-${RUN}`].review_id).toBe(stay.id);
  expect(Object.values(back.pageKeys).find((k) => k.project_id === s.b && k.page_key.endsWith("/diamonds"))?.review_id).toBe(stay.id);
  expect((back.merges[done.merge.id] as unknown as { undone: { stayed: { page: string } } }).undone.stayed.page).toBe(stay.id);
});

test("copied tabs get previews of their own", async ({ page }) => {
  await signIn(page, `Mira ${RUN}`);
  const s = await ownersSetup(page, "tabs");
  const tab = await page.request.post("/api/reviews", { data: { project_id: s.a, url: DIAMONDS, mode: "frozen", title: "Filters open", html: `<!doctype html><html><head><title>Filters open</title></head><body><main><h1>All diamonds</h1>${"<p>The filters are open.</p>".repeat(6)}</main></body></html>`, parent_review_id: s.source.id } });
  expect(tab.status(), await tab.text()).toBe(200);
  const tabId = (await tab.json()).review.id as string;
  const shot = await page.request.post(`/api/reviews/${tabId}/thumbnail`);
  expect(shot.status(), await shot.text()).toBe(200);
  const done = await transferred(page.request, s.source.id, s.b, "copy");
  const store = await readStore();
  const copiedTab = Object.values(store.reviews).find((r) => r.parent_review_id === done.page.id)!;
  expect(copiedTab).toMatchObject({ kind: "state", project_id: s.b, title: "Filters open" });
  const preview = copiedTab.thumbnail_url as string;
  expect(preview).toContain(`/api/thumbnail/${copiedTab.id}`);
  expect((await page.request.get(preview)).status()).toBe(200);
});
