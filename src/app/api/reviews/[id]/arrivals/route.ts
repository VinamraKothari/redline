import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { guarded, reviewAccess } from "@/lib/auth/server";
import { arrivalsOn } from "@/lib/pages/transfer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** What was copied or moved onto this page and can be undone — for the quiet line on its comments panel. Empty for viewers. */
export const GET = guarded(async (_req: NextRequest, ctx: RouteContext<"/api/reviews/[id]/arrivals">) => {
  const { id } = await ctx.params;
  const { user, review, role } = await reviewAccess(id);
  return Response.json({ arrivals: await arrivalsOn(await db(), user, review, role) });
});
