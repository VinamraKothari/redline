import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { guarded, reviewAccess } from "@/lib/auth/server";
import { assertCanAddPage } from "@/lib/billing/entitlements";
import { folderRefusal } from "@/lib/folders";
import type { Review } from "@/lib/types";
import { publicReview } from "@/lib/review";
import { findPage } from "@/lib/pages/ensure";
import { pageKey } from "@/lib/pages/key";
import { isMatchablePage } from "@/lib/pages/kind";
import { attachState, detachState } from "@/lib/pages/states";

export const runtime = "nodejs";

export const GET = guarded(async (_req: NextRequest, ctx: RouteContext<"/api/reviews/[id]">) => {
  const { id } = await ctx.params;
  const { user, review, role } = await reviewAccess(id);
  const d = await db();
  const [comments, shapes] = await Promise.all([d.listComments(id), d.listShapes(id)]);
  return Response.json({ review: publicReview(review, role, user.id), comments, shapes });
});

/**
 * Rename, change the default viewport, unfreeze, move to a folder or to
 * another project (edit role) — and, with `parent_review_id`, make a frozen
 * page a tab of another page of the project ("Make this a tab of…") or a tab
 * a separate page again (null, "Make it a separate page"); see
 * lib/pages/states.ts. Moving to another project takes the page's address
 * along: when the other project already has a page there, the move still
 * happens and the answer says which page in `duplicate_of`.
 */
export const PATCH = guarded(async (req: NextRequest, ctx: RouteContext<"/api/reviews/[id]">) => {
  const { id } = await ctx.params;
  const { user, review, role } = await reviewAccess(id, "edit");
  const body = (await req.json().catch(() => ({}))) as Partial<Review>;
  const d = await db();
  if (body.parent_review_id !== undefined) {
    if (body.parent_review_id !== null && typeof body.parent_review_id !== "string") return Response.json({ error: "bad page" }, { status: 400 });
    const updated = body.parent_review_id === null ? await detachState(d, review, user.id) : await attachState(d, review, body.parent_review_id, user.id);
    await d.updateProject(review.project_id!, {});
    return Response.json({ review: publicReview(updated, role, user.id) });
  }
  const patch: Partial<Review> = {};
  if (typeof body.title === "string" && body.title.trim()) patch.title = body.title.trim().slice(0, 200);
  if (typeof body.default_viewport === "number") patch.default_viewport = body.default_viewport;
  if (body.mode === "live" && review.mode === "frozen") {
    // a tab is a picture of a moment: there is no live version of it to go back to
    if (review.kind === "state") return Response.json({ error: "A saved state is always frozen — make it a separate page first." }, { status: 400 });
    patch.mode = "live";
    patch.snapshot_path = null;
  }
  let duplicateOf: string | null = null;
  // Move to another project: needs edit access there too.
  if (typeof body.project_id === "string" && body.project_id !== review.project_id) {
    const targetRole = await d.memberRole(body.project_id, user.id);
    if (!targetRole || targetRole === "view") return Response.json({ error: "You need edit access to the project you're moving this page to." }, { status: 403 });
    // …and room under that project's plan, like any other new page there.
    await assertCanAddPage(body.project_id, review.mode, user.id);
    patch.project_id = body.project_id;
    // folders belong to a project, so the page lands at the other project's root
    if (review.folder_id) patch.folder_id = null;
    if (review.project_id) await leaveProject(review, review.project_id, body.project_id, user.id);
    await d.updateProject(body.project_id, {});
  } else if (body.folder_id !== undefined && review.project_id) {
    // Move into a folder of this project (null = back to the root).
    if (body.folder_id === null) {
      if (review.folder_id) patch.folder_id = null;
    } else if (typeof body.folder_id === "string") {
      const refusal = await folderRefusal(d, review.project_id, body.folder_id);
      if (refusal) return Response.json({ error: refusal }, { status: 400 });
      patch.folder_id = body.folder_id;
    } else {
      return Response.json({ error: "bad folder" }, { status: 400 });
    }
  }
  // a person put the page somewhere (a folder, the root, another project): from now on Auto pages leaves it there
  if ((patch.folder_id !== undefined || patch.project_id) && review.auto_placed) patch.auto_placed = false;
  const updated = await d.updateReview(id, patch);
  if (patch.project_id) duplicateOf = await claimIn(patch.project_id, updated!);
  if (review.project_id) await d.updateProject(review.project_id, {});
  return Response.json({
    review: publicReview(updated!, patch.project_id ? (await d.memberRole(patch.project_id, user.id)) || role : role, user.id),
    ...(duplicateOf ? { duplicate_of: duplicateOf } : {}),
  });
});

/**
 * Before a page moves to another project: it gives up its addresses here,
 * and tabs don't stretch across projects — its own tabs, and the page itself
 * if it is a tab, become separate pages (they stay where they are, with
 * everything on them). Nothing to do before migration 012.
 */
async function leaveProject(review: Review, from: string, to: string, actorId: string): Promise<void> {
  const d = await db();
  const support = await d.pagesSupport();
  if (support.auto) await d.releasePageKeys(from, review.id);
  if (!support.states) return;
  if (review.kind === "state") await detachState(d, review, actorId, `moved to project ${to}`);
  for (const r of await d.listReviews(from)) if (r.parent_review_id === review.id) await detachState(d, r, actorId, `its page moved to project ${to}`);
}

/** After a move: the page claims its address in its new project; the page already there, if any, is answered as `duplicate_of`. */
async function claimIn(projectId: string, review: Review): Promise<string | null> {
  const d = await db();
  const key = pageKey(review.url);
  if (!key || !isMatchablePage(review)) return null;
  const owner = await findPage(d, projectId, key, (await d.pagesSupport()).auto);
  return owner && owner.id !== review.id ? owner.id : null;
}

/**
 * Delete: project admins, or whoever created the review. A merged page
 * ("Delete permanently" in Merged pages) goes the same way, with what stayed
 * on it — what was merged into the other page stays there — and is logged.
 *
 * A page's saved states (tabs) are never deleted with it unless asked:
 * `?states=keep` (the default) makes each one a separate page first, exactly
 * where it is, with everything on it; `?states=delete` deletes them too —
 * only when the caller may delete every one of them. A deleted tab is logged
 * (`state.delete`, with what was on it).
 */
export const DELETE = guarded(async (req: NextRequest, ctx: RouteContext<"/api/reviews/[id]">) => {
  const { id } = await ctx.params;
  const { user, review, role } = await reviewAccess(id, "view", { archived: true });
  const mayDelete = (r: Review) => role === "admin" || r.created_by_id === user.id;
  if (!mayDelete(review)) {
    return Response.json({ error: "Only project admins or the person who created this review can delete it." }, { status: 403 });
  }
  const states = req.nextUrl.searchParams.get("states") ?? "keep";
  if (states !== "keep" && states !== "delete") return Response.json({ error: "states must be keep or delete" }, { status: 400 });
  const d = await db();
  const tabs = review.project_id && review.kind !== "state" ? (await d.listReviews(review.project_id)).filter((r) => r.parent_review_id === review.id && r.kind === "state") : [];
  if (states === "delete" && tabs.some((t) => !mayDelete(t))) {
    return Response.json({ error: "Some of its saved states were made by someone else — only a project admin can delete those. Keep them as separate pages instead." }, { status: 403 });
  }
  for (const t of tabs) {
    if (states === "keep") await detachState(d, t, user.id, "its page was deleted");
    else await deleteTab(t, user.id);
  }
  if (review.kind === "state" && review.project_id) await deleteTab(review, user.id, true);
  else await deletePage(review, user.id);
  if (review.project_id) await d.updateProject(review.project_id, {});
  return Response.json({ ok: true, states: tabs.length });
});

/** A tab goes, with what is on it — on record, so it can be traced. */
async function deleteTab(tab: Review, actorId: string, alone = false) {
  const d = await db();
  const [comments, shapes, edits] = await Promise.all([d.listComments(tab.id), d.listShapes(tab.id), d.listTextEdits(tab.id)]);
  await d.appendPageEvent({
    project_id: tab.project_id!,
    review_id: tab.id,
    action: "state.delete",
    actor_id: actorId,
    details: { parent: tab.parent_review_id ?? null, title: tab.title, comments: comments.length, drawings: shapes.length, text_edits: edits.length, ...(alone ? {} : { with_page: true }) },
    at: new Date().toISOString(),
  });
  await d.deleteReview(tab.id);
}

async function deletePage(review: Review, actorId: string) {
  const d = await db();
  const id = review.id;
  if (review.archived_at && review.project_id) {
    const [comments, edits] = await Promise.all([d.listComments(id), d.listTextEdits(id)]);
    await d.appendPageEvent({ project_id: review.project_id, review_id: id, action: "page.purge", actor_id: actorId, details: { title: review.title, url: review.url, merged_into: review.merged_into ?? null, comments: comments.length, text_edits: edits.length }, at: new Date().toISOString() });
  }
  await d.deleteReview(id);
}
