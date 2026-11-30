import { MergeConflict, type DbAdapter } from "@/lib/db/adapter";
import { HttpError, type SessionUser } from "@/lib/auth/server";
import { assertCanRestorePage } from "@/lib/billing/entitlements";
import { buildTree, folderPath } from "@/lib/folders";
import type { PageMerge, Review, Role } from "@/lib/types";
import { hostOf, newSlug } from "@/lib/util";
import { pageIdentity, pageKey } from "./key";
import { mergePlan } from "./merge-plan";

/**
 * Merging pages (owner's decisions D1, D5, D8; docs/auto-pages.md "Merge"):
 * everything on one page (the source) moves onto another (the target), and
 * the source is tucked away under "Moved away" — archived, never deleted
 * on its own, and brought back with "Undo merge". The rows move in one
 * transaction in the storage (`mergePages`, migration 012's
 * `redline_merge_pages`); this module decides who may merge what, and says
 * what will move before it does.
 */

export const MERGE_NOT_SET_UP = "Merging pages is not set up yet — run migration 012 first.";

const isUpload = (r: Pick<Review, "url">) => r.url.startsWith("upload://");

/** Where a page is, as people read it: `x.com/shop/rings`, or "an uploaded file". */
function addressOf(r: Pick<Review, "url">): string {
  if (isUpload(r)) return "an uploaded file";
  const id = pageIdentity(r.url);
  return id ? id.host + (id.path === "/" ? "" : id.path) + (id.route ? `#${id.route}` : "") : hostOf(r.url);
}

/** The part of an address that differs within one website: `/diamonds`, `/app#/orders`. */
function pathOf(r: Pick<Review, "url">): string {
  const id = pageIdentity(r.url);
  return id ? id.path + (id.route ? `#${id.route}` : "") : r.url;
}

/**
 * Can `source`'s markup go onto `target` at all (a merge or a copy), and is
 * it the same address? Only about the two pages, not about who asks. Another
 * website never (D1); another address of the same website after a warning
 * (D8) — a page someone picked on purpose, in any project. Picking a project
 * instead goes by address (lib/pages/transfer.ts).
 */
export function mergeFit(source: Review, target: Review, what: "merge" | "transfer" = "merge"): { refusal: string | null; sameAddress: boolean; warning: string | null } {
  const no = (refusal: string) => ({ refusal, sameAddress: false, warning: null });
  // the refusals name what is being done: merging pages, or copying or moving a page's markup
  const verb = what === "merge" ? "merged" : "copied or moved";
  if (source.id === target.id) return no(what === "merge" ? "A page can't be merged into itself." : "A page's markup can't be copied or moved onto the page itself.");
  if (source.archived_at) return no(`“${source.title}” was already merged into another page.`);
  if (target.archived_at) return no(`“${target.title}” was merged into another page — pick that page instead.`);
  if (source.kind === "state") return no(`“${source.title}” is a saved state (a tab of a page) — make it a separate page first.`);
  if (target.kind === "state") return no(`“${target.title}” is a saved state (a tab of a page) — pick its page instead.`);
  if (isUpload(source) !== isUpload(target)) return no(what === "merge" ? "An uploaded file can only be merged with another uploaded file." : "An uploaded file's markup can only be copied or moved onto another uploaded file.");
  if (isUpload(source)) return { refusal: null, sameAddress: false, warning: `“${source.title}” and “${target.title}” are different uploaded files — some pins may not line up on “${target.title}”.` };
  const a = pageIdentity(source.url);
  const b = pageIdentity(target.url);
  if (!a || !b) return no(`Only pages of a website can be ${verb}.`);
  // D1: a different host is a different website — staging and live never mix
  if (a.host !== b.host)
    return no(what === "merge" ? `These pages are on different websites (${a.host} and ${b.host}), so they can't be merged — each website keeps its own comments.` : `These pages are on different websites (${a.host} and ${b.host}), so markup can't be copied or moved between them — each website keeps its own comments.`);
  if (a.key === b.key) return { refusal: null, sameAddress: true, warning: null };
  // D8 and the owner's correction: another address of the same website — in this project or another — only
  // when that page was picked on purpose, after this warning
  return { refusal: null, sameAddress: false, warning: `Comments made on ${pathOf(source)} will show on “${target.title}” (${pathOf(target)}) — pins may land on the wrong elements.` };
}

/** "Remove copies" refused (`replied=3,comments=0,…`): what people did to the copies since, in words. */
function changedMessage(detail: string | undefined): string {
  const n = Object.fromEntries((detail ?? "").split(",").map((kv) => kv.split("=")).map(([k, v]) => [k, Number(v) || 0]));
  const parts = [
    n.replied ? `${n.replied === 1 ? "1 copied thread was" : `${n.replied} copied threads were`} replied to` : "",
    n.comments ? `${n.comments === 1 ? "1 copied comment was" : `${n.comments} copied comments were`} edited, resolved or reacted to` : "",
    n.drawings ? `${n.drawings === 1 ? "1 copied drawing was" : `${n.drawings} copied drawings were`} changed` : "",
    n.copy ? `${n.copy === 1 ? "1 copied copy change was" : `${n.copy} copied copy changes were`} changed` : "",
    n.states ? "something was added to a copied saved state" : "",
  ].filter(Boolean);
  const what = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : (parts[0] ?? "the copies were changed");
  return `${what.charAt(0).toUpperCase()}${what.slice(1)} since — remove them by hand if you're sure.`;
}

/** What the storage found changed in between, said to the person. */
export function conflictMessage(reason: MergeConflict["reason"], detail?: string): string {
  switch (reason) {
    case "not-set-up":
      return MERGE_NOT_SET_UP;
    case "missing":
      return "One of the pages was deleted just now — reload and try again.";
    case "archived":
      return "One of the pages was merged into another just now — reload and try again.";
    case "state":
      return "One of the pages became a saved state just now — reload and try again.";
    case "same":
      return "A page can't be merged into itself.";
    case "undone":
      return "This merge was undone already.";
    case "not-archived":
      return "This page isn't merged any more — reload to see where it is.";
    case "target-archived":
      return "The page it was merged into was merged into another page since — undo that merge first.";
    case "busy":
      return "Someone was changing one of these pages at the same moment — try again.";
    case "changed":
      return changedMessage(detail);
    case "moved-on":
      return "The page was moved on to another project since — move it back from there.";
  }
}

export async function guard<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof MergeConflict) throw new HttpError(409, conflictMessage(e.reason, e.detail));
    throw e;
  }
}

/** The caller's role in a project, without claiming invites (they were claimed when they opened the source). */
async function roleIn(d: DbAdapter, projectId: string | null, userId: string): Promise<Role | null> {
  return projectId ? d.memberRole(projectId, userId) : null;
}

/** The target as the caller may see it: 404 for a page in a project they aren't in, 403 when they may only look. */
async function targetFor(d: DbAdapter, targetId: string, userId: string): Promise<{ target: Review; projectName: string }> {
  const target = await d.getReview(targetId);
  const role = target ? await roleIn(d, target.project_id, userId) : null;
  if (!target || !role) throw new HttpError(404, "That page doesn't exist or you don't have access to it.");
  const project = await d.getProject(target.project_id!);
  if (role === "view") throw new HttpError(403, `You have view-only access to “${project?.name ?? "that project"}”, so you can't merge pages into it.`);
  return { target, projectName: project?.name ?? "" };
}

export interface MergePreview {
  source: { id: string; title: string; address: string; project_id: string };
  target: { id: string; title: string; address: string; project_id: string; project_name: string; folder_path: string[] };
  same_address: boolean;
  /** different addresses on the same website (or two uploads): merging needs `confirm` */
  warning: string | null;
  /** what moves without developer comments */
  moves: { comments: number; replies: number; drawings: number; copy: number; states: number };
  /** developer comments ("Compare with Figma"), which move only when ticked */
  dev: { threads: number; replies: number };
  /** copy edits that stay on the merged page: the target already changes the same text */
  conflicts: { id: string; label: string }[];
}

/**
 * Everything the merge dialog shows before anything moves: refusals as
 * errors (400), the warning for another address, and exact counts.
 */
export async function previewMerge(d: DbAdapter, user: SessionUser, source: Review, targetId: string): Promise<MergePreview> {
  if (!(await d.pagesSupport()).merge) throw new HttpError(409, MERGE_NOT_SET_UP);
  const { target, projectName } = await targetFor(d, targetId, user.id);
  const fit = mergeFit(source, target);
  if (fit.refusal) throw new HttpError(400, fit.refusal);
  const [comments, shapes, edits, targetEdits, siblings, folders] = await Promise.all([
    d.listComments(source.id),
    d.listShapes(source.id),
    d.listTextEdits(source.id),
    d.listTextEdits(target.id),
    d.listReviews(source.project_id!),
    d.listFolders(target.project_id!),
  ]);
  const plan = mergePlan({ comments, shapes, textEdits: edits }, targetEdits, false);
  return {
    source: { id: source.id, title: source.title, address: addressOf(source), project_id: source.project_id! },
    target: { id: target.id, title: target.title, address: addressOf(target), project_id: target.project_id!, project_name: projectName, folder_path: folderPath(buildTree(folders), target.folder_id ?? null).map((f) => f.name) },
    same_address: fit.sameAddress,
    warning: fit.warning,
    moves: { comments: plan.comments.length, replies: plan.replies, drawings: plan.shapes.length, copy: plan.textEdits.length, states: siblings.filter((r) => r.parent_review_id === source.id && r.kind === "state").length },
    dev: plan.dev,
    conflicts: plan.conflicts.map((e) => ({ id: e.id, label: e.label || "a text block" })),
  };
}

/**
 * Merges `source` into `targetId`. The caller has edit access to the
 * source's project (checked by the route); the target's project needs edit
 * access too. A different address on the same website needs `confirm`
 * (409 `needs_confirm` until then). A merge never needs room in the plan:
 * the target gains no page, and the archived source doesn't count.
 */
export async function mergeInto(d: DbAdapter, user: SessionUser, source: Review, targetId: string, opts: { includeDev: boolean; confirm: boolean }): Promise<PageMerge> {
  if (!(await d.pagesSupport()).merge) throw new HttpError(409, MERGE_NOT_SET_UP);
  const { target } = await targetFor(d, targetId, user.id);
  const fit = mergeFit(source, target);
  if (fit.refusal) throw new HttpError(400, fit.refusal);
  if (!fit.sameAddress && !opts.confirm) throw new HttpError(409, fit.warning ?? "These pages have different addresses.", { needs_confirm: true });
  return guard(() => d.mergePages({ id: newSlug(), source: source.id, target: target.id, actorId: user.id, includeDev: opts.includeDev, sourceKey: pageKey(source.url), targetKey: pageKey(target.url) }));
}

/**
 * "Undo merge": edit access to the merged page's project and — while the
 * page it went to still exists — to that page's project, since its comments
 * leave there. The page coming back needs room in its project's plan, like
 * any page (402 with the upgrade dialog otherwise; it waits in Moved away).
 */
export async function undoMerge(d: DbAdapter, user: SessionUser, mergeId: string): Promise<PageMerge> {
  const m = await d.getMerge(mergeId);
  const role = m ? await roleIn(d, m.source_project, user.id) : null;
  if (!m || !role) throw new HttpError(404, "That merge doesn't exist or you don't have access to it.");
  if (role === "view") throw new HttpError(403, "You have view-only access to this project.");
  if (m.undone_at) throw new HttpError(409, conflictMessage("undone"));
  const target = await d.getReview(m.target_id);
  if (target) {
    const there = await roleIn(d, target.project_id, user.id);
    if (!there || there === "view") throw new HttpError(403, "You need edit access to the project of the page it was merged into to undo this.");
    if (target.archived_at) throw new HttpError(409, `“${target.title}” was merged into another page after this — undo that merge first.`);
  }
  const source = await d.getReview(m.source_id);
  if (source?.archived_at) await assertCanRestorePage(m.source_project, source.title, user.id);
  return guard(() => d.unmergePages(m.id, user.id));
}

/** One row of "Moved away". */
export interface MergedPage {
  id: string;
  title: string;
  address: string;
  thumbnail_url: string | null;
  archived_at: string;
  /** the merge that put it there; null only for a page archived some other way */
  merge: { id: string; at: string; by: string | null; moved: { comments: number; drawings: number; copy: number; states: number } } | null;
  /** the page it was merged into, if it still exists and the caller is in its project */
  target: { id: string; title: string; project_id: string; project_name: string; same_project: boolean } | null;
  /** without `target`: why — that page was deleted since, or is in a project the caller isn't in */
  target_missing: "deleted" | "elsewhere" | null;
  /** what stayed on the merged page: copy edits of blocks the target already changed, developer comments left behind */
  left: { comments: number; copy: number };
  can_undo: boolean;
  /** why it can't be undone right now, in words (null when it can, or when the caller may not) */
  undo_note: string | null;
  can_delete: boolean;
}

/** "Moved away (n)" of a project, newest first. */
export async function mergedPages(d: DbAdapter, user: SessionUser, projectId: string, role: Role): Promise<MergedPage[]> {
  if (!(await d.pagesSupport()).merge) return [];
  const [all, merges] = await Promise.all([d.listReviews(projectId, { archived: true }), d.listMerges(projectId)]);
  const archived = all.filter((r) => r.archived_at).sort((a, b) => b.archived_at!.localeCompare(a.archived_at!));
  const actors = new Map((await d.getProfilesByIds([...new Set(merges.map((m) => m.actor_id).filter((x): x is string => Boolean(x)))])).map((p) => [p.id, p.name]));
  return Promise.all(
    archived.map(async (r): Promise<MergedPage> => {
      // the merge that archived it (not a copy made of it earlier, nor a move of it to another project)
      const m = merges.find((x) => x.source_id === r.id && x.mode !== "copy" && x.source_id !== x.target_id) ?? null;
      const [comments, edits, target] = await Promise.all([d.listComments(r.id), d.listTextEdits(r.id), r.merged_into ? d.getReview(r.merged_into) : Promise.resolve(null)]);
      const targetRole = target ? await roleIn(d, target.project_id, user.id) : null;
      const project = target && targetRole ? await d.getProject(target.project_id!) : null;
      const canEdit = role !== "view";
      const blocked = target?.archived_at ? `“${target.title}” was merged into another page after this — undo that merge first.` : target && targetRole !== "edit" && targetRole !== "admin" ? "You need edit access to the project it was merged into to undo this." : null;
      return {
        id: r.id,
        title: r.title,
        address: addressOf(r),
        thumbnail_url: r.thumbnail_url,
        archived_at: r.archived_at!,
        merge: m && { id: m.id, at: m.created_at, by: m.actor_id ? (actors.get(m.actor_id) ?? null) : null, moved: { comments: m.moved.comments.length, drawings: m.moved.shapes.length, copy: m.moved.text_edits.length, states: m.moved.states.length } },
        target: target && targetRole && project ? { id: target.id, title: target.title, project_id: project.id, project_name: project.name, same_project: project.id === projectId } : null,
        target_missing: !target ? "deleted" : !targetRole ? "elsewhere" : null,
        left: { comments: comments.length, copy: edits.length },
        can_undo: Boolean(m) && canEdit && !blocked,
        undo_note: m && canEdit ? blocked : null,
        // the rule of deleting any page: project admins, or whoever added it
        can_delete: role === "admin" || r.created_by_id === user.id,
      };
    }),
  );
}
