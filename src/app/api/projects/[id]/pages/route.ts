import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { guarded, projectAccess } from "@/lib/auth/server";
import { pageIndex } from "@/lib/pages/listing";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The project's page index (any member): every page with the key of its
 * address, its folder path, mode and kind, saved states with their page,
 * claimed addresses and aliases, the project's Auto pages switch and what
 * the database supports. What the workspace resolves addresses against.
 */
export const GET = guarded(async (_req: NextRequest, ctx: RouteContext<"/api/projects/[id]/pages">) => {
  const { id } = await ctx.params;
  const { user, role } = await projectAccess(id);
  return Response.json(await pageIndex(await db(), id, user.id, role));
});
