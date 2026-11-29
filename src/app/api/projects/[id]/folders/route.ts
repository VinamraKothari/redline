import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { guarded, projectAccess } from "@/lib/auth/server";
import { buildTree, folderName, folderRefusal, nextPosition } from "@/lib/folders";
import type { Folder } from "@/lib/types";
import { newSlug } from "@/lib/util";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Create a folder (edit role) at the end of its parent's folders: `parent_id`
 * names a folder of this project to create it in; missing or null = the top
 * level of the project.
 */
export const POST = guarded(async (req: NextRequest, ctx: RouteContext<"/api/projects/[id]/folders">) => {
  const { id } = await ctx.params;
  const { user } = await projectAccess(id, "edit");
  const body = (await req.json().catch(() => ({}))) as { name?: unknown; parent_id?: unknown };
  const name = folderName(body.name);
  if (!name) return Response.json({ error: "Give the folder a name." }, { status: 400 });
  if (body.parent_id !== undefined && body.parent_id !== null && typeof body.parent_id !== "string") return Response.json({ error: "bad parent" }, { status: 400 });
  const parent = (body.parent_id as string | null | undefined) || null;
  const d = await db();
  if (parent) {
    const refusal = await folderRefusal(d, id, parent);
    if (refusal) return Response.json({ error: refusal }, { status: 400 });
  }
  const tree = buildTree(await d.listFolders(id));
  const now = new Date().toISOString();
  const folder: Folder = {
    id: newSlug(),
    project_id: id,
    parent_id: parent,
    name,
    position: nextPosition(tree, parent),
    created_by: user.id,
    created_at: now,
    updated_at: now,
  };
  const created = await d.createFolder(folder);
  await d.updateProject(id, {});
  // before migration 011 the stored row has no parent_id; the answer still says where the folder is
  return Response.json({ folder: { ...created, parent_id: created.parent_id ?? null } });
});
