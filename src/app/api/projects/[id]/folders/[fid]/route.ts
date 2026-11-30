import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { guarded, projectAccess } from "@/lib/auth/server";
import { INSIDE_ITSELF, buildTree, deletionLevels, folderInProject, folderName, folderPath, folderRefusal, moveRefusal, nextPosition, subtreeIds } from "@/lib/folders";
import type { DbAdapter } from "@/lib/db/adapter";
import { isState } from "@/lib/pages/kind";
import { detachState } from "@/lib/pages/states";
import type { Folder, Review, Role } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const notFound = () => Response.json({ error: "That folder doesn't exist in this project." }, { status: 404 });

/** What "Delete everything inside" says to someone who may not: deleting a page is for admins and the page's creator. */
const DEEP_DELETE_REFUSED = "Only project admins can delete pages other people added — move the contents up instead.";

/**
 * Why `userId` may not delete every page in the subtree, or null when they may:
 * the rule of deleting a single page (admin, or whoever created it), applied
 * to each page inside.
 */
function deepDeleteRefusal(role: Role, userId: string, pages: Review[]): string | null {
  if (role === "admin") return null;
  if (role === "view") return "You have view-only access to this project.";
  return pages.every((p) => p.created_by_id === userId) ? null : DEEP_DELETE_REFUSED;
}

/**
 * The folder, its tree, and every page in it or in its subfolders. A saved
 * state shows on its page's card, wherever its own folder_id points, so it
 * is neither counted nor deleted with a folder: "Delete everything inside"
 * moves it up like anything else it wasn't asked about.
 */
async function subtree(d: DbAdapter, projectId: string, fid: string) {
  const [folders, reviews] = await Promise.all([d.listFolders(projectId), d.listReviews(projectId)]);
  const tree = buildTree(folders);
  const folder = tree.byId.get(fid);
  if (!folder) return null;
  const inside = new Set(subtreeIds(tree, fid));
  const ids = new Set(reviews.map((r) => r.id));
  return { tree, folder, inside, pages: reviews.filter((r) => r.folder_id && inside.has(r.folder_id) && !(isState(r) && ids.has(r.parent_review_id!))) };
}

/**
 * What the delete dialog needs to know before anything goes: where the folder
 * is (`path`, top level first, the folder last), how much is inside it at any
 * depth — subfolders, pages, and comments on those pages — and whether the
 * caller may delete all of that.
 */
export const GET = guarded(async (_req: NextRequest, ctx: RouteContext<"/api/projects/[id]/folders/[fid]">) => {
  const { id, fid } = await ctx.params;
  const { user, role } = await projectAccess(id);
  const d = await db();
  const sub = await subtree(d, id, fid);
  if (!sub) return notFound();
  const comments = await d.countComments(sub.pages.map((p) => p.id));
  const refusal = deepDeleteRefusal(role, user.id, sub.pages);
  return Response.json({
    folder: sub.folder,
    path: folderPath(sub.tree, fid),
    counts: { folders: sub.inside.size - 1, pages: sub.pages.length, comments },
    canDeleteContents: !refusal,
    reason: refusal,
  });
});

/**
 * Rename, reorder or move a folder (edit role). `parent_id` puts it inside
 * another folder of this project (null = top level), after the folders
 * already there unless `position` says otherwise; never inside itself or one
 * of its own folders. A loop the storage still catches (two crossing moves,
 * stopped by the migration-011 trigger) answers 400 like the check here; a
 * database without migration 011 answers 409 (see lib/auth/server#guarded).
 */
export const PATCH = guarded(async (req: NextRequest, ctx: RouteContext<"/api/projects/[id]/folders/[fid]">) => {
  const { id, fid } = await ctx.params;
  await projectAccess(id, "edit");
  const d = await db();
  const current = await folderInProject(d, id, fid);
  if (!current) return notFound();
  const body = (await req.json().catch(() => ({}))) as { name?: unknown; position?: unknown; parent_id?: unknown };
  const patch: Partial<Folder> = {};
  if (body.name !== undefined) {
    const name = folderName(body.name);
    if (!name) return Response.json({ error: "Give the folder a name." }, { status: 400 });
    patch.name = name;
  }
  if (typeof body.position === "number" && Number.isFinite(body.position)) patch.position = Math.round(body.position);
  if (body.parent_id !== undefined) {
    if (body.parent_id !== null && typeof body.parent_id !== "string") return Response.json({ error: "bad parent" }, { status: 400 });
    const target = body.parent_id || null;
    if (target !== (current.parent_id ?? null)) {
      if (target) {
        const refusal = await folderRefusal(d, id, target);
        if (refusal) return Response.json({ error: refusal }, { status: 400 });
      }
      const tree = buildTree(await d.listFolders(id));
      if (moveRefusal(tree, fid, target)) return Response.json({ error: INSIDE_ITSELF }, { status: 400 });
      patch.parent_id = target;
      if (patch.position === undefined) patch.position = nextPosition(tree, target, fid);
    }
  }
  const folder = await d.updateFolder(fid, patch);
  await d.updateProject(id, {});
  return Response.json({ folder: folder && { ...folder, parent_id: folder.parent_id ?? null } });
});

/**
 * Delete a folder (edit role). `?contents=move` (the default) keeps what is
 * inside: its subfolders and pages move up to its parent. `?contents=delete`
 * deletes every page in it and in its subfolders, with their comments,
 * drawings and copy edits — allowed for admins, and for an editor who created
 * every one of those pages. Only the pages checked here are deleted. Answers
 * with what was removed.
 */
export const DELETE = guarded(async (req: NextRequest, ctx: RouteContext<"/api/projects/[id]/folders/[fid]">) => {
  const { id, fid } = await ctx.params;
  const { user, role } = await projectAccess(id, "edit");
  const contents = req.nextUrl.searchParams.get("contents") ?? "move";
  if (contents !== "move" && contents !== "delete") return Response.json({ error: "contents must be move or delete" }, { status: 400 });
  const d = await db();
  if (contents === "move") {
    // one read of the project's folders: the adapter works out the move from it
    const tree = buildTree(await d.listFolders(id));
    if (!tree.byId.has(fid)) return notFound();
    await d.deleteFolder(fid, tree);
    await d.updateProject(id, {});
    return Response.json({ ok: true, folders: 1, pages: 0 });
  }
  const sub = await subtree(d, id, fid);
  if (!sub) return notFound();
  const refusal = deepDeleteRefusal(role, user.id, sub.pages);
  if (refusal) return Response.json({ error: refusal }, { status: 403 });
  // A page's saved states are never deleted with it (as when the page is deleted on its own and its
  // tabs are kept): each becomes a separate page first, where it is, with everything on it.
  const going = new Set(sub.pages.map((p) => p.id));
  for (const r of await d.listReviews(id)) if (r.kind === "state" && r.parent_review_id && going.has(r.parent_review_id)) await detachState(d, r, user.id, "its page was deleted with its folder");
  // only what was just checked goes; a page or folder that turns up inside meanwhile moves up instead
  const removed = await d.deleteFolderTree({ levels: deletionLevels(sub.tree, fid), pages: sub.pages.map((p) => p.id), parent: sub.tree.parentOf.get(fid) ?? null });
  await d.updateProject(id, {});
  return Response.json({ ok: true, ...removed });
});
