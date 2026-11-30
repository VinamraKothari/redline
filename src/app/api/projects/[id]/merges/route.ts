import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { guarded, projectAccess } from "@/lib/auth/server";
import { mergedPages } from "@/lib/pages/merge";
import { broughtIn, movedAway } from "@/lib/pages/transfer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * "Moved away": the project's pages that were merged into another page
 * (`pages`) or moved to another project (`moved`), with what the caller may
 * do. With ?dir=in, "Brought in": what was copied, merged or moved into the
 * project from elsewhere (`arrivals`).
 */
export const GET = guarded(async (req: NextRequest, ctx: RouteContext<"/api/projects/[id]/merges">) => {
  const { id } = await ctx.params;
  const { user, role } = await projectAccess(id);
  const d = await db();
  if (req.nextUrl.searchParams.get("dir") === "in") return Response.json({ arrivals: await broughtIn(d, user, id, role) });
  const [pages, moved] = await Promise.all([mergedPages(d, user, id, role), movedAway(d, user, id, role)]);
  return Response.json({ pages, moved });
});
