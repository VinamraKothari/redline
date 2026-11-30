import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import type { Project } from "@/lib/types";
import { guarded, projectAccess } from "@/lib/auth/server";
import { publicReview } from "@/lib/review";
import { adoptLegacyStates, adoptedStateIds } from "@/lib/pages/states";
import { transferCounts } from "@/lib/pages/transfer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * A project with its reviews, all its folders (nested through `parent_id`), members and (for admins) pending
 * invites, plus `counts`: unresolved threads per review, so the page cards can
 * wear a badge without anyone opening them. Saved states from before tabs
 * become tabs of their page here when an editor or admin opens the project
 * (adoptLegacyStates, idempotent), and `adopted_states` lists the tabs that
 * came about that way, for the page's one-time note; `features` says what
 * migration 012 made possible, so the Auto pages switch only shows once it
 * can work. Archived (merged) pages are left out; `moved_away` counts them
 * and the pages moved to other projects, `brought_in` what came in from
 * elsewhere (lib/pages/transfer.ts).
 */
export const GET = guarded(async (_req: NextRequest, ctx: RouteContext<"/api/projects/[id]">) => {
  const { id } = await ctx.params;
  const { user, role } = await projectAccess(id);
  const d = await db();
  const project = await d.getProject(id);
  if (!project) return Response.json({ error: "not found" }, { status: 404 });
  const [listed, folders, counts, members, invites, features] = await Promise.all([
    d.listReviews(id),
    d.listFolders(id),
    d.countOpenThreads(id),
    d.listMembers(id),
    role === "admin" ? d.listInvites(id) : Promise.resolve([]),
    d.pagesSupport(),
  ]);
  // "Moved away (n)" and "Brought in (n)": the counts only; the lists are fetched when they are opened
  const moved = await transferCounts(d, id, listed);
  // viewers only look: what they open changes nothing
  const reviews = role === "view" ? listed : await adoptLegacyStates(d, id, listed, user.id);
  return Response.json({
    project: { ...project, role, auto_pages: Boolean(features.auto && project.auto_pages) },
    features,
    adopted_states: await adoptedStateIds(d, id, reviews),
    reviews: reviews.map((r) => publicReview(r, role, user.id)),
    // every folder at any depth; rows from before migration 011 have no parent_id and are top-level
    folders: folders.map((f) => ({ ...f, parent_id: f.parent_id ?? null })),
    counts,
    members,
    invites,
    moved_away: moved.moved_away,
    brought_in: moved.brought_in,
  });
});

/**
 * Rename, or switch Auto pages on or off for everyone in the project
 * (`auto_pages`, migration 012) — both admin only.
 */
export const PATCH = guarded(async (req: NextRequest, ctx: RouteContext<"/api/projects/[id]">) => {
  const { id } = await ctx.params;
  await projectAccess(id, "admin");
  const body = (await req.json().catch(() => ({}))) as { name?: unknown; auto_pages?: unknown };
  const patch: Partial<Project> = {};
  if (body.name !== undefined) {
    const name = (typeof body.name === "string" ? body.name : "").trim().slice(0, 80);
    if (!name) return Response.json({ error: "Give the project a name." }, { status: 400 });
    patch.name = name;
  }
  const d = await db();
  if (body.auto_pages !== undefined) {
    if (typeof body.auto_pages !== "boolean") return Response.json({ error: "auto_pages is true or false" }, { status: 400 });
    if (!(await d.pagesSupport()).auto) return Response.json({ error: "Auto pages is not set up yet — run migration 012 first." }, { status: 409 });
    patch.auto_pages = body.auto_pages;
  }
  if (!Object.keys(patch).length) return Response.json({ error: "Give the project a name." }, { status: 400 });
  const project = await d.updateProject(id, patch);
  return Response.json({ project });
});

/** Delete the project and everything in it (admin). */
export const DELETE = guarded(async (_req: NextRequest, ctx: RouteContext<"/api/projects/[id]">) => {
  const { id } = await ctx.params;
  await projectAccess(id, "admin");
  const d = await db();
  await d.deleteProject(id);
  return Response.json({ ok: true });
});
