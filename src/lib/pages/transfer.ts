import { MergeConflict, type DbAdapter, type Filing } from "@/lib/db/adapter";
import { HttpError, PaywallError, type SessionUser } from "@/lib/auth/server";
import { assertCanAddPage, assertCanFreeze, assertCanRestorePage } from "@/lib/billing/entitlements";
import { buildTree, folderPath } from "@/lib/folders";
import type { PageMerge, Review, Role } from "@/lib/types";
import { hostOf, newKey, newSlug } from "@/lib/util";
import { autoPlacement, canonicalPage, fileAutoPage, findPage } from "./ensure";
import { pageIdentity, pageKey } from "./key";
import { isMatchablePage } from "./kind";
import { MERGE_NOT_SET_UP, guard, mergeFit, mergeInto, undoMerge } from "./merge";
import { mergePlan } from "./merge-plan";

/**
 * "Copy or move to…" (docs/auto-pages.md, "Copy or move"): a page's markup
 * goes to the page with the SAME ADDRESS in the project picked — the one that
 * is there, or a new one filed by its address exactly as Auto pages would
 * file it. Copy leaves the original exactly as it is; move takes everything
 * (onto the page that is there: a merge; to a project without one: the page
 * itself goes). Every copy and move is logged in page_merges and undone
 * from the notice after it, from "Brought in" / "Moved away" on the project
 * pages, or from the line on the page's comments panel.
 *
 * Owner's rule: a copy never touches the source, a move is always undoable,
 * and nothing is lost. "Remove copies" is the one place markup is deleted on
 * Redline's own account, and it only deletes the copies one copy made, while
 * nobody has worked on them.
 */

export const COPY_NOT_SET_UP = "Copying and moving pages between projects is not set up yet — run migration 013 first.";

export type TransferMode = "copy" | "move";

const isUpload = (r: Pick<Review, "url">) => r.url.startsWith("upload://");

/** The part of an address that differs within one website: `/diamonds`, `/app#/orders`; the name for an upload. */
function pathOf(r: Pick<Review, "url" | "title">): string {
  if (isUpload(r)) return `“${r.title}”`;
  const id = pageIdentity(r.url);
  return id ? id.path + (id.route ? `#${id.route}` : "") : r.url;
}

/** host + path, as people read an address; "an uploaded file" for uploads */
function addressOf(r: Pick<Review, "url">): string {
  if (isUpload(r)) return "an uploaded file";
  const id = pageIdentity(r.url);
  return id ? id.host + (id.path === "/" ? "" : id.path) + (id.route ? `#${id.route}` : "") : hostOf(r.url);
}

/**
 * D1 for projects: a project whose pages are all on other websites is for
 * another website. An empty project, or one with a page on the same host,
 * takes the page.
 */
function websiteRefusal(source: Review, projectName: string, pages: readonly Review[]): string | null {
  if (isUpload(source)) return null;
  const host = pageIdentity(source.url)?.host;
  const hosts = [...new Set(pages.filter((r) => !isUpload(r) && !r.archived_at).map((r) => pageIdentity(r.url)?.host).filter((h): h is string => Boolean(h)))];
  if (!host || !hosts.length || hosts.includes(host)) return null;
  return `“${projectName}” is for another website (${hosts[0]}), so markup from ${host} can't go there — each website keeps its own comments.`;
}

/** The page at the source's address in a project — not the source itself. Null for uploads, and when there is none. */
async function pageAtAddress(d: DbAdapter, projectId: string, source: Review): Promise<Review | null> {
  const key = isUpload(source) ? null : pageKey(source.url);
  if (!key) return null;
  if (projectId === source.project_id) {
    // within the project: the other pages sharing the address (the duplicates a merge is for)
    const others = (await d.listReviews(projectId)).filter((r) => r.id !== source.id && isMatchablePage(r) && pageKey(r.url) === key);
    return canonicalPage(others);
  }
  const found = await findPage(d, projectId, key, (await d.pagesSupport()).auto);
  return found && found.id !== source.id ? found : null;
}

async function editableProject(d: DbAdapter, projectId: string, userId: string): Promise<{ name: string; role: Role }> {
  const role = await d.memberRole(projectId, userId);
  const project = role ? await d.getProject(projectId) : null;
  if (!role || !project) throw new HttpError(404, "That project doesn't exist or you don't have access to it.");
  if (role === "view") throw new HttpError(403, `You have view-only access to “${project.name}”, so you can't put pages there.`);
  return { name: project.name, role };
}

/** Step 1: where the page can go — its own project first, then every other project the caller can edit. */
export interface Destination {
  id: string;
  name: string;
  here: boolean;
  /** why it can't go there, in words (another website; its own project without another page at the address) */
  refusal: string | null;
  /** the same, in a couple of words for the row's chip */
  note: string | null;
}

export async function destinations(d: DbAdapter, user: SessionUser, source: Review): Promise<Destination[]> {
  const all = (await d.listProjectsFor(user.id)).filter((p) => p.role !== "view" || p.id === source.project_id);
  const out = await Promise.all(
    all.map(async (p): Promise<Destination> => {
      if (p.id === source.project_id) {
        // its own project only means merging into another page at the same address: without one, a dead end
        const other = await pageAtAddress(d, p.id, source);
        return other
          ? { id: p.id, name: p.name, here: true, refusal: null, note: null }
          : { id: p.id, name: p.name, here: true, refusal: "No other page in this project has this address — pick another project, or a specific page below.", note: "no other page has this address here" };
      }
      const refusal = websiteRefusal(source, p.name, await d.listReviews(p.id));
      return { id: p.id, name: p.name, here: false, refusal, note: refusal ? "other website" : null };
    }),
  );
  return out.sort((a, b) => Number(b.here) - Number(a.here));
}

/**
 * Where the markup goes (step 1): a project — the page with the same address
 * there, recommended — or a page someone picked, in this project or another
 * (the owner's correction: also one at another address, after a warning).
 */
export type TransferTo = { project: string } | { page: string };

/** Step 2: what happens when the page goes there — said before anything changes. */
export interface TransferPlan {
  source: { id: string; title: string; address: string; project_id: string; project_name: string };
  to: { project_id: string; project_name: string; here: boolean };
  /** the page the markup goes onto: the one at this address there, or the page picked */
  target: { id: string; title: string; address: string; path: string; folder_path: string[] } | null;
  /** the target was picked as a page, not found by address */
  picked: boolean;
  /** a picked page at another address: what that means, which copying or moving needs `confirm` for */
  warning: string | null;
  /** no page at this address there: the folders a new page (copy) or the page itself (move) is filed in, top level first */
  placed: string[] | null;
  /** what can be done: copy and move to another project; within the project only a merge (move) onto the same address */
  modes: TransferMode[];
  /** within the project, with no other page at this address: why there's nothing to do here */
  note: string | null;
  /** what goes, without developer comments */
  counts: { comments: number; replies: number; drawings: number; copy: number; states: number };
  dev: { threads: number; replies: number };
  /** copy edits that stay behind: the page there already changes the same text */
  conflicts: { id: string; label: string }[];
  /** saved states a copy can't take along (the plan of that project has no saved states) */
  states_note: string | null;
}

/** May copies of saved states be made in the project? They're frozen versions, a feature of the plan. */
async function statesAllowed(projectId: string, userId: string): Promise<string | null> {
  try {
    await assertCanFreeze(projectId, userId);
    return null;
  } catch (e) {
    if (e instanceof PaywallError) return e.message;
    throw e;
  }
}

/** A page picked as the destination, as the caller may see it: 404 outside their projects, 403 for view-only. */
async function pickedPage(d: DbAdapter, user: SessionUser, source: Review, pageId: string): Promise<Review> {
  if (pageId === source.id) throw new HttpError(400, "Pick another page than this one.");
  const page = await d.getReview(pageId);
  const role = page?.project_id ? await d.memberRole(page.project_id, user.id) : null;
  if (!page || !role) throw new HttpError(404, "That page doesn't exist or you don't have access to it.");
  return page;
}

export async function planTransfer(d: DbAdapter, user: SessionUser, source: Review, dest: TransferTo): Promise<TransferPlan> {
  const support = await d.pagesSupport();
  if (!support.merge) throw new HttpError(409, MERGE_NOT_SET_UP);
  const picked = "page" in dest ? await pickedPage(d, user, source, dest.page) : null;
  const toProject = picked ? picked.project_id! : (dest as { project: string }).project;
  const here = toProject === source.project_id;
  if ((!here || picked) && !support.copy) throw new HttpError(409, COPY_NOT_SET_UP);
  if (source.archived_at) throw new HttpError(400, `“${source.title}” was merged into another page already.`);
  if (source.kind === "state") throw new HttpError(400, `“${source.title}” is a saved state (a tab of a page) — make it a separate page first.`);
  const to = await editableProject(d, toProject, user.id);
  const [fromProject, pages, folders, comments, shapes, edits, siblings] = await Promise.all([
    d.getProject(source.project_id!),
    d.listReviews(toProject),
    d.listFolders(toProject),
    d.listComments(source.id),
    d.listShapes(source.id),
    d.listTextEdits(source.id),
    here ? Promise.resolve(null) : d.listReviews(source.project_id!),
  ]);
  if (!here && !picked) {
    const refusal = websiteRefusal(source, to.name, pages);
    if (refusal) throw new HttpError(400, refusal);
  }
  const target = picked ?? (await pageAtAddress(d, toProject, source));
  // another website is refused for a picked page as for a project (D1); another address only warns
  const fit = target ? mergeFit(source, target, "transfer") : null;
  if (fit?.refusal) throw new HttpError(400, fit.refusal);
  const plan = mergePlan({ comments, shapes, textEdits: edits }, target ? await d.listTextEdits(target.id) : [], false);
  const states = (siblings ?? pages).filter((r) => r.parent_review_id === source.id && r.kind === "state" && !r.archived_at).length;
  const tree = buildTree(folders);
  const id = isUpload(source) ? null : pageIdentity(source.url);
  return {
    source: { id: source.id, title: source.title, address: addressOf(source), project_id: source.project_id!, project_name: fromProject?.name ?? "" },
    to: { project_id: toProject, project_name: to.name, here },
    target: target && { id: target.id, title: target.title, address: addressOf(target), path: pathOf(target), folder_path: folderPath(tree, target.folder_id ?? null).map((f) => f.name) },
    picked: Boolean(picked),
    warning: fit?.warning ?? null,
    placed: target || here ? null : id ? autoPlacement(folders, id) : [],
    // in its own project a page found by address is a duplicate: merged, not copied
    modes: picked ? ["copy", "move"] : here ? (target ? ["move"] : []) : ["copy", "move"],
    note: here && !target ? `“${source.title}” is the only page for ${addressOf(source)} in “${to.name}”. To put its markup on another page, choose that page.` : null,
    counts: { comments: plan.comments.length, replies: plan.replies, drawings: plan.shapes.length, copy: plan.textEdits.length, states },
    dev: plan.dev,
    conflicts: plan.conflicts.map((e) => ({ id: e.id, label: e.label || "a text block" })),
    states_note: (!here || picked) && states ? await statesAllowed(toProject, user.id) : null,
  };
}

/** What happened, for the notice after it (Undo, Open). */
export interface TransferResult {
  merge: PageMerge;
  /** "copy": copies made; "merge": everything moved onto the page there; "move": the page itself went */
  kind: "copy" | "merge" | "move";
  /** the page that has the markup now */
  page: { id: string; title: string; project_id: string; project_name: string };
  page_created: boolean;
  counts: { comments: number; drawings: number; copy: number; states: number };
}

/**
 * Filing for a page that then didn't come (the copy or move was refused),
 * taken back as `redline_unfile` takes it back on undo: a section page moved
 * into one of its folders goes back while that folder holds nothing else, and
 * the folders made for it go while they're empty.
 */
async function unfile(d: DbAdapter, projectId: string, filing: Filing, actorId: string) {
  const made = new Set(filing.folders);
  const order = [...[...filing.folders].reverse(), ...new Set(filing.refiled.map((x) => x.to).filter((f) => !made.has(f)))];
  for (const fid of order) {
    const [folders, pages] = await Promise.all([d.listFolders(projectId), d.listReviews(projectId, { archived: true })]);
    if (!folders.some((f) => f.id === fid)) continue;
    const back = filing.refiled.filter((x) => x.to === fid && pages.some((r) => r.id === x.id && r.folder_id === fid && (r.auto_folder_id ?? null) === fid));
    const ids = new Set(back.map((x) => x.id));
    if (folders.some((f) => f.parent_id === fid) || pages.some((r) => r.folder_id === fid && !ids.has(r.id))) continue;
    const there = (id: string | null) => (id && folders.some((f) => f.id === id) ? id : null);
    for (const x of back) {
      await d.updateReview(x.id, { folder_id: there(x.from), auto_folder_id: there(x.auto_from), auto_placed: x.auto_placed });
      await d.appendPageEvent({ project_id: projectId, review_id: x.id, action: "page.file", actor_id: actorId, details: { from: fid, to: x.from, undo: "refused" }, at: new Date().toISOString() });
    }
    if (made.has(fid)) await d.deleteFolder(fid, buildTree(folders));
  }
}

/** Someone put a page at this address in the project a moment ago: said so, with what trying again does. */
async function claimed<T>(projectName: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof MergeConflict && e.reason === "busy") throw new HttpError(409, `Someone added a page for this address to “${projectName}” at the same moment — try again: the markup will go onto that page.`);
    throw e;
  }
}

/**
 * Copies or moves `source` to `toProject` (the caller has edit access to the
 * source's project — the route checks — and needs it in `toProject`).
 * A copy that makes a new page needs room in that project's plan (402);
 * a move between projects too, as moving a page always did.
 */
export async function transfer(d: DbAdapter, user: SessionUser, source: Review, dest: TransferTo, mode: TransferMode, opts: { includeDev: boolean; confirm: boolean }): Promise<TransferResult> {
  const { includeDev } = opts;
  const plan = await planTransfer(d, user, source, dest);
  const toProject = plan.to.project_id;
  if (!plan.modes.includes(mode)) throw new HttpError(400, plan.note ?? "That can't be done here.");
  if (plan.warning && !opts.confirm) throw new HttpError(409, plan.warning, { needs_confirm: true });
  const result = (merge: PageMerge, kind: TransferResult["kind"], page: Review, created: boolean): TransferResult => {
    const copied = merge.copied;
    const counts = copied
      ? { comments: copied.comments.length, drawings: copied.shapes.length, copy: copied.text_edits.length, states: copied.states.length }
      : merge.moved.relocate
        ? { comments: plan.counts.comments + (includeDev ? plan.dev.threads + plan.dev.replies : 0), drawings: plan.counts.drawings, copy: plan.counts.copy + plan.conflicts.length, states: plan.counts.states }
        : { comments: merge.moved.comments.length, drawings: merge.moved.shapes.length, copy: merge.moved.text_edits.length, states: merge.moved.states.length };
    return { merge, kind, page: { id: page.id, title: page.title, project_id: plan.to.project_id, project_name: plan.to.project_name }, page_created: created, counts };
  };

  // onto the page with this address that is there, or the page picked: a copy, or a merge
  if (plan.target) {
    const target = (await d.getReview(plan.target.id))!;
    if (mode === "move") return result(await mergeInto(d, user, source, target.id, { includeDev, confirm: opts.confirm }), "merge", target, false);
    const merge = await guard(() =>
      d.copyMarkup({ id: newSlug(), source: source.id, target: target.id, newPage: null, actorId: user.id, includeDev, includeStates: !plan.states_note, sourceKey: pageKey(source.url), targetKey: pageKey(target.url), filing: { folders: [], refiled: [] } }),
    );
    await tabPreviews(d, merge);
    return result(merge, "copy", target, false);
  }

  // no page at this address there: a new one with the copies, or the page itself, filed by its address
  await assertCanAddPage(toProject, source.mode, user.id);
  const id = isUpload(source) ? null : pageIdentity(source.url);
  // the address is claimed for it there — not for a saved state from before tabs, which only shares its page's address
  const key = id && isMatchablePage(source) ? id.key : null;
  const filed = id ? await fileAutoPage(d, toProject, id, user.id) : { folderId: null, created: [] as string[], refiled: [] };
  const filing: Filing = { folders: filed.created, refiled: filed.refiled };
  try {
    if (mode === "move") {
      const merge = await guard(() =>
        claimed(plan.to.project_name, () => d.relocatePage({ id: newSlug(), page: source.id, toProject, folderId: filed.folderId, auto: Boolean(id), actorId: user.id, pageKey: key, filing })),
      );
      return result(merge, "move", source, false);
    }
    const now = new Date().toISOString();
    const pageId = newSlug();
    // The copy shows the same snapshot file: stored files are never deleted — not with a page, not when a
    // merged page is purged (nothing in the app removes a storage object) — so the original going can't break it.
    // The preview gets a file of its own: previews are rewritten in place under their page's id.
    const preview = await ownPreview(d, source, pageId);
    const page: Review = {
      id: pageId,
      project_id: toProject,
      folder_id: filed.folderId,
      url: source.url,
      title: source.title,
      mode: source.mode,
      snapshot_path: source.snapshot_path,
      default_viewport: source.default_viewport,
      created_by: user.name,
      created_by_id: user.id,
      owner_key: newKey(),
      thumbnail_url: preview,
      thumbnail_at: preview ? source.thumbnail_at : null,
      created_at: now,
      updated_at: now,
      kind: "page",
      parent_review_id: null,
      auto_created: false,
      auto_folder_id: id ? filed.folderId : null,
      auto_placed: Boolean(id),
      archived_at: null,
      merged_into: null,
    };
    const merge = await guard(() =>
      claimed(plan.to.project_name, () => d.copyMarkup({ id: newSlug(), source: source.id, target: page.id, newPage: page, actorId: user.id, includeDev, includeStates: !plan.states_note, sourceKey: key, targetKey: key, filing })),
    );
    await tabPreviews(d, merge);
    return result(merge, "copy", page, true);
  } catch (e) {
    await unfile(d, toProject, filing, user.id).catch(() => {});
    throw e;
  }
}

/** Copied saved states (tabs) start without a preview; each gets a copy of its original's file, as a copied page does. */
async function tabPreviews(d: DbAdapter, merge: PageMerge) {
  for (const st of merge.copied?.states ?? []) {
    const from = await d.getReview(st.from);
    const preview = from ? await ownPreview(d, from, st.id) : null;
    if (preview) await d.updateReview(st.id, { thumbnail_url: preview, thumbnail_at: from!.thumbnail_at });
  }
}

/**
 * A preview for a page copied from `source`: a copy of its preview file under
 * the new page's id, since a preview is rewritten in place whenever its page
 * is captured again (and the local store serves it only to members of the
 * page's own project). Without one — or when the file can't be read — the new
 * page starts without a preview and gets one when it is first opened.
 */
async function ownPreview(d: DbAdapter, source: Review, pageId: string): Promise<string | null> {
  if (!source.thumbnail_url) return null;
  try {
    const file = await d.getThumbnail(source.id);
    return file ? await d.putThumbnail(pageId, file.bytes, file.contentType) : null;
  } catch {
    return null;
  }
}

const isRelocation = (m: PageMerge) => m.mode !== "copy" && m.source_id === m.target_id && Boolean(m.moved?.relocate);

/** The caller's edit access to a project, as a reason when there is none. */
async function editNote(d: DbAdapter, projectId: string, userId: string, what: string): Promise<string | null> {
  const role = await d.memberRole(projectId, userId);
  if (role === "edit" || role === "admin") return null;
  const project = role ? await d.getProject(projectId) : null;
  return `You need edit access to ${project ? `“${project.name}”` : "the project it came from"} to ${what}.`;
}

/**
 * Undo, whatever it was: "Remove copies" for a copy (edit access to the
 * project the copies are in), "Undo move" for a page moved to another
 * project (edit access to both; it needs room back home, 402 otherwise),
 * "Undo merge" for the rest (lib/pages/merge.ts).
 */
export async function undoTransfer(d: DbAdapter, user: SessionUser, mergeId: string): Promise<PageMerge> {
  const m = await d.getMerge(mergeId);
  if (!m || (m.mode !== "copy" && !isRelocation(m))) return undoMerge(d, user, mergeId);
  const there = await d.memberRole(m.target_project, user.id);
  if (!there) throw new HttpError(404, "That doesn't exist or you don't have access to it.");
  if (there === "view") throw new HttpError(403, "You have view-only access to this project.");
  if (m.undone_at) throw new HttpError(409, m.mode === "copy" ? "These copies were removed already." : "This move was undone already.");
  if (m.mode === "copy") {
    // the copies went along with a later merge of their page: they are undone in reverse order, like merges
    const on = await d.getReview(m.target_id);
    if (on?.archived_at) throw new HttpError(409, `“${on.title}” was merged into another page since — undo that merge first, then remove the copies.`);
    return guard(() => d.uncopyMarkup(m.id, user.id));
  }
  const back = await editNote(d, m.source_project, user.id, "move it back");
  if (back) throw new HttpError(403, back);
  const page = await d.getReview(m.source_id);
  if (page && page.project_id === m.target_project) await assertCanRestorePage(m.source_project, page.title, user.id);
  return guard(() => d.unrelocatePage(m.id, user.id));
}

/** One row of "Brought in": something that came into this project, and how to undo it. */
export interface Arrival {
  /** the page_merges id */
  id: string;
  kind: "copy" | "merge" | "move";
  at: string;
  by: string | null;
  /** the page it is on here */
  page: { id: string; title: string; address: string };
  /** where it came from; the project's name only for its members */
  from: { title: string; project_name: string | null; same_project: boolean };
  counts: { comments: number; drawings: number; copy: number; states: number };
  page_created: boolean;
  can_undo: boolean;
  /** why it can't be undone by the caller, in words */
  undo_note: string | null;
}

/** Brought-in rows that still mean something: their page is here and live. */
function arrivalsOf(merges: readonly PageMerge[], projectId: string, live: ReadonlyMap<string, Review>): PageMerge[] {
  return merges.filter((m) => live.has(m.target_id) && (m.mode === "copy" || isRelocation(m) || m.source_project !== projectId));
}

/** How many pages went from this project (merged ones, and pages moved to another project) and came in. */
export async function transferCounts(d: DbAdapter, projectId: string, live: readonly Review[]): Promise<{ moved_away: number; brought_in: number }> {
  const support = await d.pagesSupport();
  if (!support.merge) return { moved_away: 0, brought_in: 0 };
  const [merged, out, inbound] = await Promise.all([d.countMergedPages(projectId), support.copy ? d.listMerges(projectId) : Promise.resolve([]), support.copy ? d.listMergesInto(projectId) : Promise.resolve([])]);
  const relocated = await Promise.all(out.filter(isRelocation).map(async (m) => (await d.getReview(m.source_id))?.project_id === m.target_project));
  return { moved_away: merged + relocated.filter(Boolean).length, brought_in: arrivalsOf(inbound, projectId, new Map(live.map((r) => [r.id, r]))).length };
}

async function describe(d: DbAdapter, user: SessionUser, m: PageMerge, page: Review, role: Role): Promise<Arrival> {
  const kind: Arrival["kind"] = m.mode === "copy" ? "copy" : isRelocation(m) ? "move" : "merge";
  const [source, fromRole, by] = await Promise.all([d.getReview(m.source_id), d.memberRole(m.source_project, user.id), m.actor_id ? d.getProfile(m.actor_id) : Promise.resolve(null)]);
  const fromProject = fromRole ? await d.getProject(m.source_project) : null;
  const counts = m.copied
    ? { comments: m.copied.comments.length, drawings: m.copied.shapes.length, copy: m.copied.text_edits.length, states: m.copied.states.length }
    : kind === "move"
      ? { comments: 0, drawings: 0, copy: 0, states: m.moved.tabs?.length ?? 0 }
      : { comments: m.moved.comments.length, drawings: m.moved.shapes.length, copy: m.moved.text_edits.length, states: m.moved.states.length };
  // a move back needs the project it came from; a merge's undo too (lib/pages/merge.ts)
  const note = role === "view" ? null : kind === "copy" ? null : await editNote(d, m.source_project, user.id, kind === "move" ? "move it back" : "undo this");
  return {
    id: m.id,
    kind,
    at: m.created_at,
    by: by?.name ?? null,
    page: { id: page.id, title: page.title, address: addressOf(page) },
    from: { title: kind === "move" ? page.title : (source?.title ?? "a page deleted since"), project_name: fromProject?.name ?? null, same_project: m.source_project === m.target_project },
    counts,
    page_created: Boolean(m.copied?.page_created),
    can_undo: role !== "view" && !note,
    undo_note: note,
  };
}

/** "Brought in": what came into this project and wasn't undone, newest first. */
export async function broughtIn(d: DbAdapter, user: SessionUser, projectId: string, role: Role): Promise<Arrival[]> {
  if (!(await d.pagesSupport()).copy) return [];
  const [merges, live] = await Promise.all([d.listMergesInto(projectId), d.listReviews(projectId)]);
  const pages = new Map(live.map((r) => [r.id, r]));
  return Promise.all(arrivalsOf(merges, projectId, pages).map((m) => describe(d, user, m, pages.get(m.target_id)!, role)));
}

/** The arrivals on one page, for the quiet line on its comments panel (editors only). */
export async function arrivalsOn(d: DbAdapter, user: SessionUser, page: Review, role: Role): Promise<Arrival[]> {
  if (role === "view" || !page.project_id || !(await d.pagesSupport()).copy) return [];
  const merges = (await d.listMergesInto(page.project_id)).filter((m) => m.target_id === page.id);
  return Promise.all(merges.map((m) => describe(d, user, m, page, role)));
}

/** "Moved away": pages of this project moved to another project, still there (merged pages are listed by mergedPages). */
export interface MovedAway {
  id: string;
  page: { id: string; title: string; address: string; thumbnail_url: string | null };
  at: string;
  by: string | null;
  /** where it is now; the name only for members of that project */
  to: { project_id: string; project_name: string | null };
  can_undo: boolean;
  undo_note: string | null;
}

export async function movedAway(d: DbAdapter, user: SessionUser, projectId: string, role: Role): Promise<MovedAway[]> {
  if (!(await d.pagesSupport()).copy) return [];
  const out = (await d.listMerges(projectId)).filter(isRelocation);
  const rows = await Promise.all(
    out.map(async (m): Promise<MovedAway | null> => {
      const page = await d.getReview(m.source_id);
      if (!page || page.project_id !== m.target_project) return null;
      const [toRole, by] = await Promise.all([d.memberRole(m.target_project, user.id), m.actor_id ? d.getProfile(m.actor_id) : Promise.resolve(null)]);
      const project = toRole ? await d.getProject(m.target_project) : null;
      const note = role === "view" ? null : toRole === "edit" || toRole === "admin" ? null : "You need edit access to the project it was moved to, to move it back.";
      return {
        id: m.id,
        page: { id: page.id, title: page.title, address: addressOf(page), thumbnail_url: page.thumbnail_url },
        at: m.created_at,
        by: by?.name ?? null,
        to: { project_id: m.target_project, project_name: project?.name ?? null },
        can_undo: role !== "view" && !note,
        undo_note: note,
      };
    }),
  );
  return rows.filter((r): r is MovedAway => Boolean(r));
}
