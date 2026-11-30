import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { guarded, requireUser } from "@/lib/auth/server";
import { undoTransfer } from "@/lib/pages/transfer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Undo a merge, a copy or a move (lib/pages/transfer.ts#undoTransfer).
 * "Undo merge": the merged page is a page again, with exactly what moved
 * still on the target, plus replies added since to its threads; what else
 * was added to the target stays there. Edit access to both projects.
 * "Remove copies": exactly the copies, while nobody has worked on them.
 * "Undo move": the page goes back to its project and folder.
 */
export const POST = guarded(async (_req: NextRequest, ctx: RouteContext<"/api/merges/[id]/undo">) => {
  const { id } = await ctx.params;
  const user = await requireUser();
  const merge = await undoTransfer(await db(), user, id);
  return Response.json({ merge });
});
