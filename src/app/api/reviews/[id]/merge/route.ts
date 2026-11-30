import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { guarded, reviewAccess } from "@/lib/auth/server";
import { mergeInto, previewMerge } from "@/lib/pages/merge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET ?into=<page> — what merging this page into that one would move, and
 * whether it can (400 with the reason when it can't; `warning` when the
 * addresses differ). Edit access to both pages' projects.
 */
export const GET = guarded(async (req: NextRequest, ctx: RouteContext<"/api/reviews/[id]/merge">) => {
  const { id } = await ctx.params;
  const { user, review } = await reviewAccess(id, "edit");
  const into = req.nextUrl.searchParams.get("into");
  if (!into) return Response.json({ error: "Say which page to merge it into." }, { status: 400 });
  return Response.json(await previewMerge(await db(), user, review, into));
});

/**
 * POST { into, include_dev?, confirm? } — merge this page into `into`:
 * everything moves there and this page goes to "Merged pages", from where the
 * merge can be undone. `confirm: true` is needed when the addresses differ
 * (409 `needs_confirm` until then). See lib/pages/merge.ts.
 */
export const POST = guarded(async (req: NextRequest, ctx: RouteContext<"/api/reviews/[id]/merge">) => {
  const { id } = await ctx.params;
  const { user, review } = await reviewAccess(id, "edit");
  const body = (await req.json().catch(() => ({}))) as { into?: unknown; include_dev?: unknown; confirm?: unknown };
  if (typeof body.into !== "string" || !body.into) return Response.json({ error: "Say which page to merge it into." }, { status: 400 });
  const merge = await mergeInto(await db(), user, review, body.into, { includeDev: body.include_dev === true, confirm: body.confirm === true });
  return Response.json({ merge });
});
