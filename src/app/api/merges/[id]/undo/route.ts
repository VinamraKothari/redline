import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { guarded, requireUser } from "@/lib/auth/server";
import { undoMerge } from "@/lib/pages/merge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * "Undo merge": the merged page is a page again, with exactly what moved
 * still on the target, plus replies added since to its threads; what else
 * was added to the target stays there. Edit access to both projects.
 */
export const POST = guarded(async (_req: NextRequest, ctx: RouteContext<"/api/merges/[id]/undo">) => {
  const { id } = await ctx.params;
  const user = await requireUser();
  const merge = await undoMerge(await db(), user, id);
  return Response.json({ merge });
});
