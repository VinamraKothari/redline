import { promises as fs } from "node:fs";
import path from "node:path";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { FIXTURE, pointIn, settle, signIn } from "./helpers";

/**
 * Merging pages (docs/auto-pages.md, "Copy or move"; owner's decisions D1, D5, D8):
 * everything on a page moves onto another, the merged page waits in "Moved
 * away" with Undo, and nothing is lost on the way — the tests compare row
 * ids, not just counts. Against the local store, which implements what
 * migration 012's `redline_merge_pages` / `redline_unmerge_pages` do in SQL
 * (those are exercised on a scratch Postgres separately).
 */

// helpers.ts derives a user id from the first twelve hex-ish characters of the name; the stamp keeps reruns apart
const RUN = Date.now().toString(16).split("").reverse().join("").slice(0, 6);
const SITE = new URL(FIXTURE).origin;
/** the same fixture server under another host name: another website (staging vs live) */
const OTHER = SITE.replace("localhost", "127.0.0.1");
const GOLD = `${SITE}/shop/rings/gold-ring`;
const SILVER = `${SITE}/shop/rings/silver-ring`;
const STORE = path.join(process.cwd(), ".data", "redline.json");

type Review = { id: string; url: string; title: string; folder_id?: string | null; kind?: string | null; parent_review_id?: string | null; archived_at?: string | null; merged_into?: string | null; project_id?: string };
type Comment = { id: string; review_id: string; parent_id: string | null; body: string; attachments?: { id: string; url: string }[] };
type Preview = { same_address: boolean; warning: string | null; moves: { comments: number; replies: number; drawings: number; copy: number; states: number }; dev: { threads: number; replies: number }; conflicts: { id: string; label: string }[] };
type Merged = { id: string; title: string; merge: { id: string } | null; target: { id: string; title: string } | null; target_missing: string | null; left: { comments: number; copy: number }; can_undo: boolean; can_delete: boolean; undo_note: string | null };
type Stored = {
  reviews: Record<string, Review>;
  comments: Record<string, Comment & Record<string, unknown>>;
  shapes: Record<string, { id: string; review_id: string }>;
  textEdits: Record<string, { id: string; review_id: string; selector: string }>;
  reads: Record<string, Record<string, string>>;
  pageKeys: Record<string, { review_id: string; kind: string }>;
  pageEvents: { project_id: string; review_id: string; action: string; details: Record<string, unknown> }[];
  members: Record<string, { project_id: string; user_id: string; role: string; created_at: string }>;
  projects: Record<string, { id: string; name: string; created_by: string; created_at: string; updated_at: string }>;
};

const readStore = async () => JSON.parse(await fs.readFile(STORE, "utf8")) as Stored;
/** Changes the local store directly, under the app's own lock file (see src/lib/db/local.ts). */
async function inStore(change: (store: Stored) => void) {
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
    const store = await readStore();
    change(store);
    await fs.writeFile(STORE, JSON.stringify(store, null, 1), "utf8");
  } finally {
    await fs.unlink(lock).catch(() => {});
  }
}

async function addPage(req: APIRequestContext, projectId: string, url: string, extra: Record<string, unknown> = {}) {
  const res = await req.post("/api/reviews", { data: { project_id: projectId, url, viewport: 1440, ...extra } });
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()).review as Review;
}
/** A second page at an address the project already has: made elsewhere and moved in (the only way a project gets two). */
async function duplicate(req: APIRequestContext, projectId: string, url: string, title: string) {
  const scratch = await newProject(req, `Scratch ${RUN}`);
  const r = await addPage(req, scratch, url, { title });
  const moved = await req.patch(`/api/reviews/${r.id}`, { data: { project_id: projectId } });
  expect(moved.status()).toBe(200);
  expect((await moved.json()).duplicate_of).toBeTruthy();
  return r;
}
async function newProject(req: APIRequestContext, name: string) {
  const res = await req.post("/api/projects", { data: { name } });
  expect(res.ok()).toBeTruthy();
  return (await res.json()).project.id as string;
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
async function capture(req: APIRequestContext, projectId: string, url: string, title: string) {
  const res = await req.post("/api/reviews", { data: { project_id: projectId, mode: "frozen", url, title, html: `<html><body><h1>${title}</h1>${"<p>menu open</p>".repeat(10)}</body></html>` } });
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()).review as Review;
}
const preview = async (req: APIRequestContext, source: string, into: string) => req.get(`/api/reviews/${source}/merge?into=${into}`);
const merge = (req: APIRequestContext, source: string, into: string, extra: Record<string, unknown> = {}) => req.post(`/api/reviews/${source}/merge`, { data: { into, ...extra } });
async function merged(req: APIRequestContext, source: string, into: string, extra: Record<string, unknown> = {}) {
  const res = await merge(req, source, into, extra);
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()).merge as { id: string; moved: { comments: string[]; conflicts: string[]; states: { id: string }[] } };
}
async function undo(req: APIRequestContext, mergeId: string) {
  const res = await req.post(`/api/merges/${mergeId}/undo`);
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()).merge as { undone: { comments: string[]; shapes: string[]; text_edits: string[]; states: string[] } };
}
const projectPages = async (req: APIRequestContext, id: string) => ((await (await req.get(`/api/projects/${id}`)).json()) as { reviews: Review[] }).reviews.map((r) => r.id);
const mergedList = async (req: APIRequestContext, id: string) => ((await (await req.get(`/api/projects/${id}/merges`)).json()) as { pages: Merged[] }).pages;
/** Where every row of a page is, by id — what a merge must move and an undo must put back. */
function placeOf(store: Stored, ids: { comments?: string[]; shapes?: string[]; edits?: string[] }) {
  return {
    comments: Object.fromEntries((ids.comments ?? []).map((id) => [id, store.comments[id]?.review_id])),
    shapes: Object.fromEntries((ids.shapes ?? []).map((id) => [id, store.shapes[id]?.review_id])),
    edits: Object.fromEntries((ids.edits ?? []).map((id) => [id, store.textEdits[id]?.review_id])),
  };
}
async function invite(req: APIRequestContext, projectId: string, email: string, role: "view" | "edit" | "admin") {
  expect((await req.post(`/api/projects/${projectId}/members`, { data: { email, role } })).ok()).toBeTruthy();
}

test("merge: every comment, reply, drawing and copy edit moves by id; the conflicting copy edit stays and is listed; read marks merge; the tab follows; undo puts back exactly that and leaves later markup on the target", async ({ page }) => {
  await signIn(page, `Mira ${RUN}`);
  const p = await newProject(page.request, `Merge house ${RUN}`);
  const target = await addPage(page.request, p, GOLD, { title: "Rings" });
  const source = await duplicate(page.request, p, GOLD, "Rings (old)");

  // the source's markup — threads with replies, an image, drawings, two copy edits (one of a block the target changed too), read marks, a saved state
  const up = await page.request.post(`/api/reviews/${source.id}/attachments`, { headers: { "content-type": "image/png" }, data: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64") });
  const file = (await up.json()) as { id: string; url: string };
  const c1 = await comment(page.request, source.id, "Price is cut off", undefined, [{ id: file.id, name: "cut.png", url: file.url, w: 1, h: 1 }]);
  const r1 = await comment(page.request, source.id, "Same on tablet", c1.id);
  const c2 = await comment(page.request, source.id, "Wrong font");
  await shape(page.request, source.id, `shp-a-${RUN}`);
  await shape(page.request, source.id, `shp-b-${RUN}`);
  const eConflict = await copyEdit(page.request, source.id, "main > h1", "Rings, old copy");
  const eMoves = await copyEdit(page.request, source.id, "p.lead", "Lead, old copy");
  const tEdit = await copyEdit(page.request, target.id, "main > h1", "Rings, new copy");
  const tc = await comment(page.request, target.id, "Target's own thread");
  await page.request.put(`/api/reviews/${source.id}/reads`, { data: { reads: { [c1.id]: "2026-11-29T10:00:00.000Z", [c2.id]: "!2026-11-29T11:00:00.000Z" } } });
  await page.request.put(`/api/reviews/${target.id}/reads`, { data: { reads: { [tc.id]: "2026-11-29T09:00:00.000Z" } } });
  const state = await capture(page.request, p, GOLD, "Menu open");
  expect((await page.request.patch(`/api/reviews/${state.id}`, { data: { parent_review_id: source.id } })).status()).toBe(200);
  // a developer comment from "Compare with Figma", with a reply: it stays unless asked
  const dev = { id: `dev-${RUN}`, reply: `devr-${RUN}` };
  await inStore((s) => {
    const base = { ...s.comments[c2.id], author_id: null, author_name: "Figma compare", resolved: false, reactions: {}, attachments: [], created_at: new Date().toISOString() };
    s.comments[dev.id] = { ...base, id: dev.id, review_id: source.id, parent_id: null, body: "Colour differs", anchor: { ...anchor, dev: { rule: "color", severity: "high" } } } as Stored["comments"][string];
    s.comments[dev.reply] = { ...s.comments[r1.id], id: dev.reply, parent_id: dev.id, body: "Known" };
  });

  const ids = { comments: [c1.id, r1.id, c2.id, dev.id, dev.reply, tc.id], shapes: [`shp-a-${RUN}`, `shp-b-${RUN}`], edits: [eConflict.id, eMoves.id, tEdit.id] };
  const before = placeOf(await readStore(), ids);

  // the summary says exactly what moves
  const pre = await preview(page.request, source.id, target.id);
  expect(pre.status(), await pre.text()).toBe(200);
  const sum = (await pre.json()) as Preview;
  expect(sum).toMatchObject({ same_address: true, warning: null, moves: { comments: 3, replies: 1, drawings: 2, copy: 1, states: 1 }, dev: { threads: 1, replies: 1 } });
  expect(sum.conflicts).toEqual([{ id: eConflict.id, label: "the block “main > h1”" }]);

  const m = await merged(page.request, source.id, target.id);
  expect(m.moved.conflicts).toEqual([eConflict.id]);
  const after = placeOf(await readStore(), ids);
  expect(after.comments).toEqual({ [c1.id]: target.id, [r1.id]: target.id, [c2.id]: target.id, [dev.id]: source.id, [dev.reply]: source.id, [tc.id]: target.id });
  expect(after.shapes).toEqual({ [`shp-a-${RUN}`]: target.id, [`shp-b-${RUN}`]: target.id });
  expect(after.edits).toEqual({ [eConflict.id]: source.id, [eMoves.id]: target.id, [tEdit.id]: target.id });
  let store = await readStore();
  expect(store.reviews[state.id].parent_review_id).toBe(target.id);
  expect(store.reviews[source.id]).toMatchObject({ merged_into: target.id });
  expect(store.reviews[source.id].archived_at).toBeTruthy();
  expect(store.pageEvents.filter((e) => e.review_id === source.id && e.action === "page.merge")).toHaveLength(1);

  // the target has it all, the same ids and bodies, with the image still where it was
  const t = (await (await page.request.get(`/api/reviews/${target.id}`)).json()) as { comments: Comment[] };
  expect(t.comments.find((c) => c.id === c1.id)).toMatchObject({ body: "Price is cut off", attachments: [{ id: file.id, url: file.url }] });
  expect((await page.request.get(file.url)).status()).toBe(200);
  const reads = (await (await page.request.get(`/api/reviews/${target.id}/reads`)).json()).reads as Record<string, string>;
  expect(reads).toEqual({ [tc.id]: "2026-11-29T09:00:00.000Z", [c1.id]: "2026-11-29T10:00:00.000Z", [c2.id]: "!2026-11-29T11:00:00.000Z" });
  // Jira CSV of the target: the moved thread with a working attachment link
  const csv = await (await page.request.get(`/api/reviews/${target.id}/export?format=jira`)).text();
  expect(csv).toContain("Price is cut off");
  expect(csv).toContain(file.url);

  // the merged page answers 410 with where it went, and is out of every list and count
  const gone = await page.request.get(`/api/reviews/${source.id}/comments`);
  expect(gone.status()).toBe(410);
  expect(await gone.json()).toMatchObject({ merged_into: target.id, review_id: source.id });
  expect((await page.request.post(`/api/reviews/${source.id}/comments`, { data: { body: "late", viewport_width: 1440, anchor } })).status()).toBe(410);
  expect(await projectPages(page.request, p)).not.toContain(source.id);
  const index = (await (await page.request.get(`/api/projects/${p}/pages`)).json()) as { pages: { id: string }[] };
  expect(index.pages.map((x) => x.id)).not.toContain(source.id);
  const projects = (await (await page.request.get("/api/projects")).json()).projects as { id: string; review_count: number }[];
  expect(projects.find((x) => x.id === p)?.review_count).toBe(1);
  // its address opens the target
  const again = await page.request.post("/api/reviews", { data: { project_id: p, url: GOLD, viewport: 1440 } });
  expect(await again.json()).toMatchObject({ existing: true, review: { id: target.id } });
  expect((await mergedList(page.request, p)).map((x) => [x.id, x.target?.id, x.left])).toEqual([[source.id, target.id, { comments: 2, copy: 1 }]]);

  // after the merge: a new thread on the target, a reply to a moved thread, a later read mark
  const n1 = await comment(page.request, target.id, "Added after the merge");
  const n2 = await comment(page.request, target.id, "Reply after the merge", c1.id);
  await page.request.put(`/api/reviews/${target.id}/reads`, { data: { reads: { ...reads, [c1.id]: "2026-11-30T08:00:00.000Z" } } });

  const u = await undo(page.request, m.id);
  expect(u.undone.comments.sort()).toEqual([c1.id, r1.id, c2.id, n2.id].sort());
  store = await readStore();
  // exactly as before, plus: the new thread stays on the target, the reply went with its thread
  expect(placeOf(store, ids)).toEqual(before);
  expect(store.comments[n1.id].review_id).toBe(target.id);
  expect(store.comments[n2.id].review_id).toBe(source.id);
  expect(store.reviews[state.id].parent_review_id).toBe(source.id);
  expect(store.reviews[source.id].archived_at ?? null).toBeNull();
  expect(store.reviews[source.id].merged_into ?? null).toBeNull();
  expect(store.pageEvents.filter((e) => e.review_id === source.id && e.action === "page.unmerge")).toHaveLength(1);
  const sourceReads = (await (await page.request.get(`/api/reviews/${source.id}/reads`)).json()).reads as Record<string, string>;
  expect(sourceReads).toEqual({ [c1.id]: "2026-11-30T08:00:00.000Z", [c2.id]: "!2026-11-29T11:00:00.000Z" });
  expect((await (await page.request.get(`/api/reviews/${target.id}/reads`)).json()).reads).toEqual({ [tc.id]: "2026-11-29T09:00:00.000Z" });
  expect(await projectPages(page.request, p)).toContain(source.id);
  expect(await mergedList(page.request, p)).toEqual([]);
  expect((await page.request.post(`/api/merges/${m.id}/undo`)).status()).toBe(409);

  // with developer comments ticked, they go too
  const m2 = await merged(page.request, source.id, target.id, { include_dev: true });
  expect(placeOf(await readStore(), { comments: [dev.id, dev.reply] }).comments).toEqual({ [dev.id]: target.id, [dev.reply]: target.id });
  await undo(page.request, m2.id);
});

test("merge refuses another website (staging vs live), warns about another address on the same website, and refuses itself, merged pages and saved states", async ({ page }) => {
  await signIn(page, `Mira ${RUN}`);
  const p = await newProject(page.request, `Merge rules ${RUN}`);
  const gold = await addPage(page.request, p, GOLD, { title: "Gold" });
  const silver = await addPage(page.request, p, SILVER, { title: "Silver" });
  const live = await addPage(page.request, p, OTHER + "/shop/rings/gold-ring", { title: "Gold on the other host" });
  await comment(page.request, silver.id, "On silver");

  for (const res of [await preview(page.request, live.id, gold.id), await merge(page.request, live.id, gold.id, { confirm: true })]) {
    expect(res.status()).toBe(400);
    expect((await res.json()).error).toBe(`These pages are on different websites (${new URL(OTHER).host} and ${new URL(SITE).host}), so they can't be merged — each website keeps its own comments.`);
  }
  const warn = (await (await preview(page.request, silver.id, gold.id)).json()) as Preview;
  expect(warn.same_address).toBe(false);
  expect(warn.warning).toBe("Comments made on /shop/rings/silver-ring will show on “Gold” (/shop/rings/gold-ring) — pins may land on the wrong elements.");
  const unconfirmed = await merge(page.request, silver.id, gold.id);
  expect(unconfirmed.status()).toBe(409);
  expect(await unconfirmed.json()).toMatchObject({ needs_confirm: true });
  expect(await projectPages(page.request, p)).toContain(silver.id);

  expect((await merge(page.request, gold.id, gold.id)).status()).toBe(400);
  const m = await merged(page.request, silver.id, gold.id, { confirm: true });
  // silver's address now opens gold
  expect(await (await page.request.post("/api/reviews", { data: { project_id: p, url: SILVER, viewport: 1440 } })).json()).toMatchObject({ existing: true, review: { id: gold.id } });
  // into a merged page: 400; a merged page itself: 410
  const intoArchived = await merge(page.request, gold.id, silver.id, { confirm: true });
  expect(intoArchived.status()).toBe(400);
  expect((await intoArchived.json()).error).toContain("was merged into another page");
  expect((await merge(page.request, silver.id, gold.id, { confirm: true })).status()).toBe(410);
  await undo(page.request, m.id);
  // a saved state is neither a source nor a target
  const tab = await capture(page.request, p, GOLD, "Drawer open");
  expect((await page.request.patch(`/api/reviews/${tab.id}`, { data: { parent_review_id: gold.id } })).status()).toBe(200);
  const fromTab = await merge(page.request, tab.id, gold.id, { confirm: true });
  expect(fromTab.status()).toBe(400);
  expect((await fromTab.json()).error).toContain("saved state");
  expect((await merge(page.request, silver.id, tab.id, { confirm: true })).status()).toBe(400);
  // an uploaded file only with uploaded files
  const upload = await page.request.post("/api/reviews", { data: { project_id: p, mode: "upload", html: "<html><body><h1>Mock</h1></body></html>", title: "Mock" } });
  const up = (await upload.json()).review as Review;
  expect((await (await merge(page.request, up.id, gold.id, { confirm: true })).json()).error).toBe("An uploaded file can only be merged with another uploaded file.");
});

test("cross-project merge needs edit access to both projects; the tab goes along and comes back on undo", async ({ page, browser }) => {
  await signIn(page, `Mira ${RUN}`);
  const p1 = await newProject(page.request, `Merge from ${RUN}`);
  const p2 = await newProject(page.request, `Merge into ${RUN}`);
  const p3 = await newProject(page.request, `Merge private ${RUN}`);
  const source = await addPage(page.request, p1, GOLD, { title: "Rings (staging copy)" });
  const target = await addPage(page.request, p2, GOLD, { title: "Rings" });
  const hidden = await addPage(page.request, p3, GOLD, { title: "Rings (private)" });
  const c = await comment(page.request, source.id, "Moves to the other project");
  const tab = await capture(page.request, p1, GOLD, "Menu open");
  expect((await page.request.patch(`/api/reviews/${tab.id}`, { data: { parent_review_id: source.id } })).status()).toBe(200);

  const ctx = await browser.newContext();
  const ed = await ctx.newPage();
  const eddie = await signIn(ed, `Eddie ${RUN}`);
  await invite(page.request, p1, eddie.email, "edit");
  await invite(page.request, p2, eddie.email, "view");
  // another address in another project: only a page picked on purpose, after the warning
  const silverThere = await addPage(page.request, p2, SILVER, { title: "Silver" });
  expect(((await (await preview(page.request, source.id, silverThere.id)).json()) as Preview).warning).toBe("Comments made on /shop/rings/gold-ring will show on “Silver” (/shop/rings/silver-ring) — pins may land on the wrong elements.");
  const unconfirmed = await merge(page.request, source.id, silverThere.id);
  expect(unconfirmed.status()).toBe(409);
  expect(await unconfirmed.json()).toMatchObject({ needs_confirm: true });
  // a viewer of the target's project can't put comments there; a stranger to it doesn't even see it
  const asViewer = await merge(ed.request, source.id, target.id);
  expect(asViewer.status()).toBe(403);
  expect((await asViewer.json()).error).toContain("view-only access");
  expect((await merge(ed.request, source.id, hidden.id)).status()).toBe(404);
  await invite(page.request, p2, eddie.email, "edit");
  const m = await merged(ed.request, source.id, target.id);
  const store = await readStore();
  expect(store.comments[c.id].review_id).toBe(target.id);
  expect(store.reviews[tab.id]).toMatchObject({ project_id: p2, parent_review_id: target.id });
  expect(store.pageEvents.filter((e) => e.action === "page.merge" && (e.review_id === source.id || e.review_id === target.id)).map((e) => e.project_id).sort()).toEqual([p1, p2].sort());
  // the other project's members see it now; this one's list doesn't
  expect(await projectPages(page.request, p1)).not.toContain(source.id);
  expect((await mergedList(page.request, p1))[0]).toMatchObject({ id: source.id, target: { id: target.id, project_name: `Merge into ${RUN}`, same_project: false } });
  // undo needs edit access to both too
  await invite(page.request, p2, eddie.email, "view");
  expect((await ed.request.post(`/api/merges/${m.id}/undo`)).status()).toBe(403);
  expect((await mergedList(ed.request, p1))[0]).toMatchObject({ can_undo: false, undo_note: "You need edit access to the project it was merged into to undo this." });
  await undo(page.request, m.id);
  const back = await readStore();
  expect(back.comments[c.id].review_id).toBe(source.id);
  expect(back.reviews[tab.id]).toMatchObject({ project_id: p1, parent_review_id: source.id });
  await ctx.close();
});

test("Delete permanently from Moved away: admins (and whoever added the page) only, behind a confirmation; what was merged stays on the target", async ({ page, browser }) => {
  await signIn(page, `Mira ${RUN}`);
  const p = await newProject(page.request, `Merge purge ${RUN}`);
  const target = await addPage(page.request, p, GOLD, { title: "Rings" });
  const source = await duplicate(page.request, p, GOLD, "Rings (old)");
  const moved = await comment(page.request, source.id, "Moves");
  await copyEdit(page.request, target.id, "main > h1", "New");
  const stays = await copyEdit(page.request, source.id, "main > h1", "Old");
  const ctx = await browser.newContext();
  const ed = await ctx.newPage();
  const eddie = await signIn(ed, `Ezra ${RUN}`);
  await invite(page.request, p, eddie.email, "edit");
  await merged(ed.request, source.id, target.id);

  expect((await mergedList(ed.request, p))[0]).toMatchObject({ can_undo: true, can_delete: false });
  const refused = await ed.request.delete(`/api/reviews/${source.id}`);
  expect(refused.status()).toBe(403);
  expect((await mergedList(page.request, p))[0]).toMatchObject({ can_delete: true, left: { comments: 0, copy: 1 } });

  // the dialog: Moved away (1) → Delete permanently… → the confirmation says what goes and what stays
  await page.goto(`/p/${p}`);
  await page.getByRole("button", { name: "Moved away (1)" }).click();
  const dialog = page.getByRole("dialog", { name: "Moved away" });
  await dialog.getByRole("button", { name: "Delete permanently…" }).click();
  await expect(dialog.getByTestId("purge-confirm")).toContainText("Delete “Rings (old)” for good? What stayed on it — 1 copy change — is deleted with it. What was merged into “Rings” stays there. This can't be undone.");
  await dialog.getByRole("button", { name: "Delete permanently", exact: true }).click();
  await expect(dialog.getByText("“Rings (old)” was deleted.")).toBeVisible();
  await expect(dialog.getByText("Nothing moved away is left to undo.")).toBeVisible();
  const store = await readStore();
  expect(store.reviews[source.id]).toBeUndefined();
  expect(store.textEdits[stays.id]).toBeUndefined();
  expect(store.comments[moved.id].review_id).toBe(target.id);
  expect(store.pageEvents.find((e) => e.review_id === source.id && e.action === "page.purge")?.details).toMatchObject({ text_edits: 1, merged_into: target.id });
  await ctx.close();
});

test("merged pages never count toward the plan limit; bringing one back needs room like any page", async ({ page }) => {
  await signIn(page, `Fern ${RUN}`);
  await page.request.get("/api/billing/fake-checkout?plan=free");
  const p = await newProject(page.request, `Merge free ${RUN}`);
  const gold = await addPage(page.request, p, GOLD);
  const silver = await addPage(page.request, p, SILVER, { title: "Silver Ring" });
  const shop = await addPage(page.request, p, `${SITE}/shop`);
  expect((await page.request.post("/api/reviews", { data: { project_id: p, url: `${SITE}/education/diamonds`, viewport: 1440 } })).status()).toBe(402);
  const m = await merged(page.request, silver.id, gold.id, { confirm: true });
  // the merged page takes no room: a third page fits again
  await addPage(page.request, p, `${SITE}/education/diamonds`);
  const count = async () => ((await (await page.request.get("/api/projects")).json()).projects as { id: string; review_count: number }[]).find((x) => x.id === p)?.review_count;
  expect(await count()).toBe(3);
  // undo would make it four: the upgrade dialog's 402, and the page waits in Moved away, untouched
  const full = await page.request.post(`/api/merges/${m.id}/undo`);
  expect(full.status()).toBe(402);
  expect(await full.json()).toMatchObject({ upgrade: true, error: "The Free plan includes 3 pages per project. Delete or merge a page, or upgrade to Pro, to bring “Silver Ring” back." });
  expect((await mergedList(page.request, p)).map((x) => x.id)).toEqual([silver.id]);
  expect((await readStore()).reviews[silver.id].merged_into).toBe(gold.id);
  // with room again (a page deleted), it comes back
  expect((await page.request.delete(`/api/reviews/${shop.id}`)).status()).toBe(200);
  await undo(page.request, m.id);
  expect(await count()).toBe(3);
});

test("“Delete everything inside” a folder never deletes a merged page filed in it: it stays in Moved away, moved up with the folder's other leftovers", async ({ page }) => {
  await signIn(page, `Mira ${RUN}`);
  const p = await newProject(page.request, `Merge folder ${RUN}`);
  const shop = (await (await page.request.post(`/api/projects/${p}/folders`, { data: { name: "Shop" } })).json()).folder as { id: string };
  const old = (await (await page.request.post(`/api/projects/${p}/folders`, { data: { name: "Old", parent_id: shop.id } })).json()).folder as { id: string };
  const target = await addPage(page.request, p, GOLD, { title: "Rings" });
  const source = await duplicate(page.request, p, GOLD, "Rings (old)");
  expect((await page.request.patch(`/api/reviews/${source.id}`, { data: { folder_id: old.id } })).status()).toBe(200);
  const doomed = await addPage(page.request, p, `${SITE}/shop`, { folder_id: old.id });
  const c = await comment(page.request, source.id, "Survives the folder");
  const m = await merged(page.request, source.id, target.id);
  // the folder's summary counts only what is listed: the merged page is not "inside"
  const summary = (await (await page.request.get(`/api/projects/${p}/folders/${old.id}`)).json()) as { counts: { pages: number } };
  expect(summary.counts.pages).toBe(1);
  const del = await page.request.delete(`/api/projects/${p}/folders/${old.id}?contents=delete`);
  expect(await del.json()).toMatchObject({ ok: true, pages: 1, folders: 1 });
  const store = await readStore();
  expect(store.reviews[doomed.id]).toBeUndefined();
  // still there, archived, now in "Shop" (where the folder's contents go), with its merge undoable
  expect(store.reviews[source.id]).toMatchObject({ folder_id: shop.id, merged_into: target.id });
  expect((await mergedList(page.request, p)).map((x) => [x.id, x.can_undo])).toEqual([[source.id, true]]);
  await undo(page.request, m.id);
  expect((await readStore()).comments[c.id].review_id).toBe(source.id);
});

test("two people merging A into B and B into A at once: one merge happens, the other is refused, nothing is stranded", async ({ page }) => {
  await signIn(page, `Mira ${RUN}`);
  const p = await newProject(page.request, `Merge race ${RUN}`);
  const a = await addPage(page.request, p, GOLD, { title: "A" });
  const b = await duplicate(page.request, p, GOLD, "B");
  const ca = await comment(page.request, a.id, "On A");
  const cb = await comment(page.request, b.id, "On B");
  const [x, y] = await Promise.all([merge(page.request, a.id, b.id), merge(page.request, b.id, a.id)]);
  expect([x.status(), y.status()].filter((s) => s === 200)).toHaveLength(1);
  expect([x.status(), y.status()].find((s) => s !== 200)).toBeGreaterThanOrEqual(400);
  const store = await readStore();
  const archived = [a, b].filter((r) => store.reviews[r.id].archived_at);
  expect(archived).toHaveLength(1);
  const kept = archived[0].id === a.id ? b.id : a.id;
  expect([store.comments[ca.id].review_id, store.comments[cb.id].review_id]).toEqual([kept, kept]);
});

test("UI: “Copy or move to…” in this project merges into the page at the same address — the notice undoes; old links follow; Moved away undoes; a specific page only on purpose, with the warning at another address", async ({ page }) => {
  await signIn(page, `Mira ${RUN}`);
  const p = await newProject(page.request, `Merge UI ${RUN}`);
  const target = await addPage(page.request, p, GOLD, { title: "Rings" });
  const silverId = (await addPage(page.request, p, SILVER, { title: "Silver" })).id;
  await addPage(page.request, p, OTHER + "/shop", { title: "Shop on the other host" });
  const source = await duplicate(page.request, p, GOLD, "Rings (old)");
  const c1 = await comment(page.request, source.id, "Thread one");
  await comment(page.request, source.id, "A reply", c1.id);
  await comment(page.request, source.id, "Thread two");
  await shape(page.request, source.id, `ui-shape-${RUN}`);

  await page.goto(`/p/${p}`);
  const card = page.locator(`[data-testid="page-tile"][data-review-id="${source.id}"]`);
  await card.getByRole("button", { name: "Options for Rings (old)" }).click();
  await expect(page.getByRole("menuitem", { name: "Merge into another page…" })).toHaveCount(0);
  await expect(page.getByRole("menuitem", { name: "Move to project…" })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Copy or move to…" }).click();
  let dialog = page.getByRole("dialog", { name: "Copy or move “Rings (old)” to…" });
  await dialog.getByRole("radio", { name: `Merge UI ${RUN}` }).click();
  await dialog.getByRole("button", { name: "Next" }).click();
  dialog = page.getByRole("dialog", { name: "Merge “Rings (old)”" });
  await expect(dialog.getByTestId("transfer-where")).toHaveText("“Rings” has the same address in this project. Everything on “Rings (old)” moves onto it, and “Rings (old)” goes to Moved away.");
  await expect(dialog.getByTestId("transfer-counts")).toHaveText("Moves 3 comments (1 reply) and 1 drawing.");
  // no copy within a project: one page per address
  await expect(dialog.getByRole("radio")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Merge into “Rings”" }).click();
  await expect(page.getByTestId("transfer-done")).toContainText(`Moved everything on “Rings (old)” onto “Rings” in Merge UI ${RUN}.`);
  await expect(card).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Moved away (1)" })).toBeVisible();

  // the notice's Undo brings it back
  await page.getByTestId("transfer-done").getByRole("button", { name: "Undo" }).click();
  await expect(card).toBeVisible();
  await expect(page.getByRole("button", { name: /Moved away/ })).toHaveCount(0);
  expect((await readStore()).comments[c1.id].review_id).toBe(source.id);

  // a specific page instead, on purpose: “Choose another page instead…” goes back to step 1 with the pages open — nothing picked
  await card.getByRole("button", { name: "Options for Rings (old)" }).click();
  await page.getByRole("menuitem", { name: "Copy or move to…" }).click();
  dialog = page.getByRole("dialog", { name: "Copy or move “Rings (old)” to…" });
  await dialog.getByRole("radio", { name: `Merge UI ${RUN}` }).click();
  await dialog.getByRole("button", { name: "Next" }).click();
  await page.getByTestId("transfer-choose-other").click();
  dialog = page.getByRole("dialog", { name: "Copy or move “Rings (old)” to…" });
  const targets = dialog.getByTestId("transfer-pages").getByTestId("merge-targets");
  await expect(targets.getByText("Same address", { exact: true })).toBeVisible();
  await expect(dialog.locator("input:checked")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Next" })).toBeDisabled();
  await expect(targets.locator(`[data-review-id="${source.id}"]`)).toContainText("this page");
  await expect(targets.locator('[data-review-id]').filter({ hasText: "Shop on the other host" })).toContainText("other website");
  await expect(targets.locator('[data-review-id]').filter({ hasText: "Shop on the other host" }).locator("input")).toBeDisabled();
  await expect(targets.getByText("Other projects")).toBeVisible();
  await targets.locator(`[data-review-id="${silverId}"]`).first().click();
  await dialog.getByRole("button", { name: "Next" }).click();
  dialog = page.getByRole("dialog", { name: "Copy to “Silver”" });
  await expect(dialog.getByTestId("transfer-warning")).toHaveText("Comments made on /shop/rings/gold-ring will show on “Silver” (/shop/rings/silver-ring) — pins may land on the wrong elements.");
  // a different address in the same project, picked on purpose: the copy goes onto it, and the notice removes the copies
  await dialog.getByRole("button", { name: "Copy anyway: comments made on /shop/rings/gold-ring will show on “Silver” (/shop/rings/silver-ring) — pins may land on the wrong elements" }).click();
  await expect(page.getByTestId("transfer-done")).toContainText(`Copied 3 comments and 1 drawing to “Silver” in Merge UI ${RUN}.`);
  let store = await readStore();
  expect(Object.values(store.comments).filter((c) => c.review_id === silverId).map((c) => c.body).sort()).toEqual(["A reply", "Thread one", "Thread two"]);
  expect(store.comments[c1.id].review_id).toBe(source.id);
  await page.getByTestId("transfer-done").getByRole("button", { name: "Undo" }).click();
  await expect.poll(async () => Object.values((await readStore()).comments).filter((c) => c.review_id === silverId).length).toBe(0);
  // and moved there instead: never picked for you, the warning again, “Move anyway”; the notice undoes it
  await card.getByRole("button", { name: "Options for Rings (old)" }).click();
  await page.getByRole("menuitem", { name: "Copy or move to…" }).click();
  dialog = page.getByRole("dialog", { name: "Copy or move “Rings (old)” to…" });
  await dialog.getByTestId("transfer-pick-page").click();
  await expect(dialog.locator("input:checked")).toHaveCount(0);
  await targets.locator(`[data-review-id="${silverId}"]`).first().click();
  await dialog.getByRole("button", { name: "Next" }).click();
  await page.getByRole("dialog").getByRole("radio", { name: "Move" }).click();
  dialog = page.getByRole("dialog", { name: "Move to “Silver”" });
  await expect(dialog.getByTestId("transfer-warning")).toHaveText("Comments made on /shop/rings/gold-ring will show on “Silver” (/shop/rings/silver-ring) — pins may land on the wrong elements.");
  await dialog.getByRole("button", { name: "Move anyway: comments made on /shop/rings/gold-ring will show on “Silver” (/shop/rings/silver-ring) — pins may land on the wrong elements" }).click();
  await expect(page.getByTestId("transfer-done")).toContainText(`Moved everything on “Rings (old)” onto “Silver” in Merge UI ${RUN}.`);
  store = await readStore();
  expect(store.comments[c1.id].review_id).toBe(silverId);
  expect(store.reviews[source.id].merged_into).toBe(silverId);
  await page.getByTestId("transfer-done").getByRole("button", { name: "Undo" }).click();
  await expect(card).toBeVisible();
  expect((await readStore()).comments[c1.id].review_id).toBe(source.id);

  // the page at the same address, picked as a page: no warning; move merges onto it
  await card.getByRole("button", { name: "Options for Rings (old)" }).click();
  await page.getByRole("menuitem", { name: "Copy or move to…" }).click();
  dialog = page.getByRole("dialog", { name: "Copy or move “Rings (old)” to…" });
  await dialog.getByTestId("transfer-pick-page").click();
  await targets.locator(`[data-review-id="${target.id}"]`).first().click();
  await dialog.getByRole("button", { name: "Next" }).click();
  dialog = page.getByRole("dialog", { name: "Copy to “Rings”" });
  await expect(dialog.getByTestId("transfer-warning")).toHaveCount(0);
  await dialog.getByRole("radio", { name: "Move" }).click();
  await page.getByRole("dialog", { name: "Move to “Rings”" }).getByRole("button", { name: "Move everything onto “Rings”" }).click();
  await expect(page.getByTestId("transfer-done")).toContainText(`Moved everything on “Rings (old)” onto “Rings” in Merge UI ${RUN}.`);
  await page.getByTestId("transfer-done").getByRole("button", { name: "Undo" }).click();
  await expect(card).toBeVisible();

  // again, and this time an old link to the merged page (with ?c=) opens the target with that thread
  const m = await merged(page.request, source.id, target.id);
  await page.goto(`/r/${source.id}?c=${c1.id}`);
  await expect(page).toHaveURL(new RegExp(`/r/${target.id}\\?c=${c1.id}$`));
  await expect(page.locator("aside").getByText("Thread one")).toBeVisible();
  await expect(page.getByText("“Rings (old)” was merged into this page.")).toBeVisible();

  // Moved away: where it went, what moved, Undo merge
  await page.goto(`/p/${p}`);
  await page.getByRole("button", { name: "Moved away (1)" }).click();
  const list = page.getByRole("dialog", { name: "Moved away" });
  await expect(list.getByTestId("merged-page")).toContainText(/Merged just now by .+ into Rings/);
  await expect(list.getByTestId("merged-page")).toContainText("moved 3 comments and 1 drawing");
  await list.getByRole("button", { name: "Undo merge" }).click();
  await expect(list.getByText("“Rings (old)” is a page of the project again, with 3 comments and 1 drawing.")).toBeVisible();
  expect((await page.request.post(`/api/merges/${m.id}/undo`)).status()).toBe(409);
});

test("UI: “Merge pages…” on a selection picks the page to keep; ?merge= opens the dialog; the different-address warning asks to merge anyway; conflicts are listed", async ({ page }) => {
  await signIn(page, `Mira ${RUN}`);
  const p = await newProject(page.request, `Merge select ${RUN}`);
  const gold = await addPage(page.request, p, GOLD, { title: "Gold" });
  const silver = await addPage(page.request, p, SILVER, { title: "Silver" });
  await copyEdit(page.request, gold.id, "main > h1", "Gold copy");
  await copyEdit(page.request, silver.id, "main > h1", "Silver copy");
  await comment(page.request, silver.id, "On silver");

  await page.goto(`/p/${p}`);
  const preview = (id: string) => page.locator(`[data-testid="page-tile"][data-review-id="${id}"] [title="Click to select · double-click to open"]`);
  await preview(gold.id).click();
  await preview(silver.id).click({ modifiers: ["ControlOrMeta"] });
  await page.getByTestId("selection-bar").getByRole("button", { name: "Merge pages…" }).click();
  let dialog = page.getByRole("dialog", { name: "Merge 2 pages" });
  await dialog.getByTestId("merge-targets").locator(`[data-review-id="${gold.id}"]`).click();
  await dialog.getByRole("button", { name: "Next" }).click();
  dialog = page.getByRole("dialog", { name: "Merge “Silver” into “Gold”?" });
  await expect(dialog.getByTestId("merge-warning")).toHaveText("Comments made on /shop/rings/silver-ring will show on “Gold” (/shop/rings/gold-ring) — pins may land on the wrong elements.");
  await expect(dialog.getByTestId("merge-conflicts")).toContainText("1 copy change stays on “Silver”, because “Gold” already changes the same text:");
  await expect(dialog.getByTestId("merge-sentence")).toHaveText("Moves 1 comment from “Silver” into “Gold”. “Silver” goes to Moved away — you can undo this.");
  await dialog.getByRole("button", { name: "Merge anyway: comments made on /shop/rings/silver-ring will show on “Gold” (/shop/rings/gold-ring) — pins may land on the wrong elements" }).click();
  await expect(page.getByTestId("merge-done")).toContainText("Merged “Silver” into “Gold”.");
  await expect(page.locator(`[data-testid="page-tile"][data-review-id="${silver.id}"]`)).toHaveCount(0);
  const undone = page.waitForResponse((r) => /\/api\/merges\/[^/]+\/undo$/.test(r.url()) && r.request().method() === "POST");
  await page.getByTestId("merge-done").getByRole("button", { name: "Undo" }).click();
  expect((await undone).status()).toBe(200);
  await expect(page.getByTestId("merge-done")).toHaveCount(0);
  await expect(page.locator(`[data-testid="page-tile"][data-review-id="${silver.id}"]`)).toBeVisible();
  expect((await readStore()).reviews[silver.id].archived_at ?? null).toBeNull();

  // a link from elsewhere (the workspace's duplicate chip) opens the dialog for that page, once — offering only
  // this project's pages at the same address: Gold is at another address, so nothing can be picked
  await page.goto(`/p/${p}?merge=${silver.id}`);
  dialog = page.getByRole("dialog", { name: "Merge “Silver” into…" });
  await expect(dialog).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/p/${p}$`));
  await expect(dialog.getByTestId("merge-targets")).toContainText("No other page in this project has this address any more.");
  await expect(dialog.locator(`[data-review-id="${gold.id}"]`)).toHaveCount(0);
  await expect(dialog.getByText("Other projects")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Next" })).toBeDisabled();
});

test("open workspaces follow: one on the merged page goes to the target, one on the target shows the moved pins", async ({ page, browser }) => {
  await signIn(page, `Mira ${RUN}`);
  const p = await newProject(page.request, `Merge live ${RUN}`);
  const target = await addPage(page.request, p, GOLD, { title: "Rings" });
  const source = await duplicate(page.request, p, GOLD, "Rings (old)");
  await comment(page.request, source.id, "Moving thread");

  const ctx = await browser.newContext();
  const other = await ctx.newPage();
  await signIn(other, `Mira ${RUN}`);
  await page.goto(`/r/${source.id}`);
  await other.goto(`/r/${target.id}`);
  await expect(page.locator("aside").getByText("Moving thread")).toBeVisible();
  await expect(other.locator("aside").getByText("Moving thread")).toHaveCount(0);
  await merged(page.request, source.id, target.id);
  // polling workspaces (no realtime session in tests) pick it up on their next round
  await expect(page).toHaveURL(new RegExp(`/r/${target.id}$`), { timeout: 15_000 });
  await expect(page.getByText("“Rings (old)” was merged into this page.")).toBeVisible();
  await expect(other.locator("aside").getByText("Moving thread")).toBeVisible({ timeout: 15_000 });
  await ctx.close();
});

test("a workspace in the middle of a new comment doesn't leave on its own: a bar waits, and the text goes along to its pin on the target", async ({ page }) => {
  await signIn(page, `Mira ${RUN}`);
  const p = await newProject(page.request, `Merge draft ${RUN}`);
  const target = await addPage(page.request, p, GOLD, { title: "Rings" });
  const source = await duplicate(page.request, p, GOLD, "Rings (old)");
  // unique to this run: the store keeps earlier runs' comments
  const words = `Half-written: the price wraps (${Math.random().toString(36).slice(2, 8)})`;
  await page.goto(`/r/${source.id}`);
  const frame = page.frameLocator('iframe[title="Page under review"]');
  await expect(frame.locator("main > h1")).toHaveText("Gold ring");
  await settle(page);
  const pt = await pointIn(page, "main > h1", 0.3, 0.5);
  await page.mouse.click(pt.x, pt.y);
  await page.getByPlaceholder(/Leave a comment/).fill(words);
  await merged(page.request, source.id, target.id);
  // the next poll learns of it (410): a bar instead of a jump, and the box keeps its text
  const bar = page.getByTestId("merged-away");
  await expect(bar).toContainText("This page was merged into “Rings”. What you're writing goes along.", { timeout: 15_000 });
  await page.waitForTimeout(5000);
  expect(new URL(page.url()).pathname).toBe(`/r/${source.id}`);
  await expect(page.getByPlaceholder(/Leave a comment/)).toHaveValue(words);
  await bar.getByRole("button", { name: "Go there" }).click();
  await expect(page).toHaveURL(new RegExp(`/r/${target.id}$`));
  await expect(page.getByText("“Rings (old)” was merged into this page. What you were writing is back in its box.")).toBeVisible();
  await expect(page.getByPlaceholder(/Leave a comment/)).toHaveValue(words);
  await expect(page.locator("[data-pin='draft']")).toBeVisible();
  // the box has it, so its stored copy is gone
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith("redline:carried:")))).toEqual([]);
  // and it posts to the target
  await page.getByPlaceholder(/Leave a comment/).focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("aside").getByText(words)).toBeVisible();
  expect(Object.values((await readStore()).comments).find((c) => c.body === words)?.review_id).toBe(target.id);
});

test("carried text that no box takes (the site didn't load, the thread is gone) is offered to copy, and survives a reload", async ({ page }) => {
  await signIn(page, `Mira ${RUN}`);
  const p = await newProject(page.request, `Merge carry ${RUN}`);
  const target = await addPage(page.request, p, GOLD, { title: "Rings" });
  const words = `Kept through a reload (${Math.random().toString(36).slice(2, 8)})`;
  await page.goto(`/p/${p}`);
  await page.evaluate(({ key, words }) => sessionStorage.setItem(key, JSON.stringify([{ box: "a-thread-that-is-gone", text: words, title: "", attachments: [] }])), { key: `redline:carried:${target.id}:old-page`, words });
  for (const visit of ["first", "after a reload"]) {
    if (visit === "first") await page.goto(`/r/${target.id}`);
    else await page.reload();
    const toast = page.getByText(`Not sent yet: “${words}”`);
    await expect(toast, visit).toBeVisible({ timeout: 10_000 });
    await expect(toast.locator("xpath=..").getByRole("button", { name: "Copy" })).toBeVisible();
    expect(await page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith("redline:carried:")).length)).toBe(1);
  }
});

test("a reply refused because its page was just merged keeps its text, and goes along to the thread on the target", async ({ page }) => {
  await signIn(page, `Mira ${RUN}`);
  const p = await newProject(page.request, `Merge reply ${RUN}`);
  const target = await addPage(page.request, p, GOLD, { title: "Rings" });
  const source = await duplicate(page.request, p, GOLD, "Rings (old)");
  const thread = await comment(page.request, source.id, "The thread");
  await page.goto(`/r/${source.id}?c=${thread.id}`);
  const box = page.getByPlaceholder("Reply…");
  const reply = `My reply, sent too late (${Math.random().toString(36).slice(2, 8)})`;
  await box.fill(reply);
  await merged(page.request, source.id, target.id);
  // sent before the workspace heard of the merge: 410 — the text comes back, and nothing navigates
  await box.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("merged-away")).toContainText("This page was merged into “Rings”.");
  await expect(box).toHaveValue(reply);
  expect(new URL(page.url()).pathname).toBe(`/r/${source.id}`);
  await page.getByTestId("merged-away").getByRole("button", { name: "Go there" }).click();
  await expect(page).toHaveURL(new RegExp(`/r/${target.id}\\?c=${thread.id}$`));
  await expect(page.getByPlaceholder("Reply…")).toHaveValue(reply);
});

test("a workspace still showing a drawing that moved (merge, then undo) can't pull it back: 409, and it reloads", async ({ page }) => {
  await signIn(page, `Mira ${RUN}`);
  const p = await newProject(page.request, `Merge shapes ${RUN}`);
  const target = await addPage(page.request, p, GOLD, { title: "Rings" });
  const source = await duplicate(page.request, p, GOLD, "Rings (old)");
  const id = `moving-shape-${RUN}`;
  await shape(page.request, source.id, id);
  const m = await merged(page.request, source.id, target.id);
  // while merged it is the target's, and the target saves it
  await shape(page.request, target.id, id);
  await undo(page.request, m.id);
  expect((await readStore()).shapes[id].review_id).toBe(source.id);
  // a stale target workspace saves it again: refused, never re-homed
  const now = new Date().toISOString();
  const stale = await page.request.put(`/api/reviews/${target.id}/shapes`, { data: { id, review_id: target.id, viewport_width: 1440, type: "rect", data: { x: 99, y: 99, w: 5, h: 5 }, style: { stroke: "#000", width: 1, opacity: 1 }, z: 2, created_at: now, updated_at: now } });
  expect(stale.status()).toBe(409);
  expect(await stale.json()).toMatchObject({ moved: true, error: "This drawing moved to another page." });
  expect((await readStore()).shapes[id]).toMatchObject({ review_id: source.id, data: { x: 10 } });
});

test("“Merge pages…” with a page of another website among the selection: every page can be kept, and step 2 leaves the other website's page out", async ({ page }) => {
  await signIn(page, `Mira ${RUN}`);
  const p = await newProject(page.request, `Merge mixed ${RUN}`);
  const alpha = await addPage(page.request, p, GOLD, { title: "Alpha" });
  const beta = await addPage(page.request, p, SILVER, { title: "Beta" });
  const gamma = await addPage(page.request, p, OTHER + "/shop", { title: "Gamma" });
  await comment(page.request, beta.id, "On beta");
  await page.goto(`/p/${p}`);
  const preview = (id: string) => page.locator(`[data-testid="page-tile"][data-review-id="${id}"] [title="Click to select · double-click to open"]`);
  await preview(alpha.id).click();
  await preview(beta.id).click({ modifiers: ["ControlOrMeta"] });
  await preview(gamma.id).click({ modifiers: ["ControlOrMeta"] });
  await page.getByTestId("selection-bar").getByRole("button", { name: "Merge pages…" }).click();
  const targets = page.getByRole("dialog", { name: "Merge 3 pages" }).getByTestId("merge-targets");
  for (const r of [alpha, beta, gamma]) await expect(targets.locator(`[data-review-id="${r.id}"] input`)).toBeEnabled();
  await targets.locator(`[data-review-id="${alpha.id}"]`).click();
  await page.getByRole("button", { name: "Next" }).click();
  const dialog = page.getByRole("dialog", { name: "Merge “Beta” into “Alpha”?" });
  await expect(dialog.getByText(`“Gamma” can't be merged: These pages are on different websites (${new URL(OTHER).host} and ${new URL(SITE).host}), so they can't be merged — each website keeps its own comments.`)).toBeVisible();
  await expect(dialog.getByTestId("merge-sentence")).toHaveText("Moves 1 comment from “Beta” into “Alpha”. “Beta” goes to Moved away — you can undo this.");
  await dialog.getByRole("button", { name: "Merge anyway" }).click();
  await expect(page.getByTestId("merge-done")).toContainText("Merged “Beta” into “Alpha”.");
  const store = await readStore();
  expect(store.reviews[beta.id].merged_into).toBe(alpha.id);
  expect(store.reviews[gamma.id].archived_at ?? null).toBeNull();
});

test("a merged page whose comments went to a project the visitor isn't in: no id, no name — its project says where it went", async ({ page, browser }) => {
  await signIn(page, `Mira ${RUN}`);
  const p1 = await newProject(page.request, `Merge from (open) ${RUN}`);
  const p2 = await newProject(page.request, `Merge into (closed) ${RUN}`);
  const source = await addPage(page.request, p1, GOLD, { title: "Rings (staging)" });
  const target = await addPage(page.request, p2, GOLD, { title: "Secret rings" });
  const ctx = await browser.newContext();
  const vic = await ctx.newPage();
  const victor = await signIn(vic, `Vida ${RUN}`);
  await invite(page.request, p1, victor.email, "view");
  await merged(page.request, source.id, target.id);
  const res = await vic.request.get(`/api/reviews/${source.id}/comments`);
  expect(res.status()).toBe(410);
  const body = await res.text();
  expect(JSON.parse(body)).toMatchObject({ merged: "elsewhere", merged_into: null, merged_title: null, project_id: p1 });
  expect(body).not.toContain(target.id);
  expect(body).not.toContain("Secret rings");
  expect((await mergedList(vic.request, p1))[0]).toMatchObject({ id: source.id, target: null, target_missing: "elsewhere", can_undo: false });
  await vic.goto(`/r/${source.id}`);
  await expect(vic).toHaveURL(new RegExp(`/p/${p1}$`));
  await expect(vic.getByTestId("merged-note")).toHaveText("This page was merged into a page in another project you don't have access to.");
  // the owner, who is in both, follows it
  await page.goto(`/r/${source.id}`);
  await expect(page).toHaveURL(new RegExp(`/r/${target.id}$`));
  await ctx.close();
});

test("the workspace says when two pages share the address on screen, and opens the merge for this one (editors only)", async ({ page, browser }) => {
  await signIn(page, `Mira ${RUN}`);
  const p = await newProject(page.request, `Merge chip ${RUN}`);
  const target = await addPage(page.request, p, GOLD, { title: "Rings" });
  const source = await duplicate(page.request, p, GOLD, "Rings (old)");
  await addPage(page.request, p, SILVER, { title: "Silver" });
  await page.goto(`/r/${source.id}`);
  const chip = page.getByTestId("duplicate-chip");
  await expect(chip).toContainText("2 pages share this address · Merge…");
  await chip.click();
  await expect(page).toHaveURL(new RegExp(`/p/${p}$`));
  const targets = page.getByRole("dialog", { name: "Merge “Rings (old)” into…" }).getByTestId("merge-targets");
  await expect(targets.getByText("Same address", { exact: true })).toBeVisible();
  await expect(targets.locator(`[data-review-id="${target.id}"]`).first()).toBeVisible();
  // only the page at this address: not Silver (another address), not the folders, not other projects
  await expect(targets.locator("[data-review-id]")).toHaveCount(1);
  await expect(targets.getByText("Other projects")).toHaveCount(0);
  // a viewer sees no chip; nor does anyone once the two are one
  const ctx = await browser.newContext();
  const vis = await ctx.newPage();
  const viewer = await signIn(vis, `Vida ${RUN}`);
  await invite(page.request, p, viewer.email, "view");
  await vis.goto(`/r/${source.id}`);
  await expect(vis.getByRole("button", { name: "Pages in this project" })).toBeVisible();
  await expect(vis.getByTestId("duplicate-chip")).toHaveCount(0);
  await merged(page.request, source.id, target.id);
  await page.goto(`/r/${target.id}`);
  await expect(page.getByRole("button", { name: "Pages in this project" })).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(page.getByTestId("duplicate-chip")).toHaveCount(0);
  await ctx.close();
});

test("the Agent API leaves merged pages out and lists their threads on the target", async ({ page }) => {
  const TOKEN = process.env.REDLINE_AGENT_TOKEN || "";
  const PROJECT = process.env.REDLINE_AGENT_PROJECT || "";
  test.skip(!TOKEN || !PROJECT, "agent API not configured (run through scripts/e2e.sh)");
  const me = await signIn(page, `Mira ${RUN}`);
  // the agent's project has a fixed id: join it as an admin, add two pages, merge, look, and clean up after
  await inStore((s) => {
    s.projects[PROJECT] ??= { id: PROJECT, name: "Redline bugs", created_by: me.id, created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    s.members[`${PROJECT}/${me.id}`] = { project_id: PROJECT, user_id: me.id, role: "admin", created_at: new Date().toISOString() };
  });
  const auth = { authorization: `Bearer ${TOKEN}` };
  // straight into the store: the agent's project belongs to a seeded owner on the Free plan, whose three pages are taken
  const at = new Date().toISOString();
  const seeded = (id: string, url: string, title: string): Review => ({ id, url, title, project_id: PROJECT, kind: "page", ...{ folder_id: null, mode: "live", snapshot_path: null, default_viewport: 1440, created_by: "Mira", created_by_id: me.id, owner_key: "k", thumbnail_url: null, thumbnail_at: null, created_at: at, updated_at: at } });
  const target = seeded(`agmt${RUN}`, `${SITE}/merge-agent-${RUN}`, "Agent target");
  const source = seeded(`agms${RUN}`, `${SITE}/merge-agent-${RUN}/old`, "Agent source");
  await inStore((s) => {
    s.reviews[target.id] = target;
    s.reviews[source.id] = source;
  });
  try {
    const c = await comment(page.request, source.id, `Agent sees this on the target ${RUN}`);
    await copyEdit(page.request, target.id, "main > h1", "T");
    const stays = await copyEdit(page.request, source.id, "main > h1", "S");
    await merged(page.request, source.id, target.id, { confirm: true });
    const list = (await (await page.request.get("/api/agent/bugs?status=all", { headers: auth })).json()) as { threads: { id: string; page: { id?: string; review_id?: string } }[] };
    const thread = list.threads.find((t) => t.id === c.id);
    expect(JSON.stringify(thread)).toContain(target.id);
    expect(JSON.stringify(list.threads)).not.toContain(source.id);
    expect((await page.request.get(`/api/agent/bugs/${stays.id}`, { headers: auth })).status()).toBe(404);
  } finally {
    for (const r of [source, target]) await page.request.delete(`/api/reviews/${r.id}`);
    await inStore((s) => {
      delete s.members[`${PROJECT}/${me.id}`];
    });
  }
});
