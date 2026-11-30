import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { guarded, projectAccess } from "@/lib/auth/server";
import { mergedPages } from "@/lib/pages/merge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** "Merged pages": the project's pages that were merged into another, with what moved, what stayed and what the caller may do. */
export const GET = guarded(async (_req: NextRequest, ctx: RouteContext<"/api/projects/[id]/merges">) => {
  const { id } = await ctx.params;
  const { user, role } = await projectAccess(id);
  return Response.json({ pages: await mergedPages(await db(), user, id, role) });
});
