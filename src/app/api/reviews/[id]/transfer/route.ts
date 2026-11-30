import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { guarded, reviewAccess } from "@/lib/auth/server";
import { destinations, planTransfer, transfer } from "@/lib/pages/transfer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * "Copy or move to…" (lib/pages/transfer.ts). GET: the projects the page can
 * go to; with ?to=<project>, what would happen there — the page with the same
 * address the markup goes onto, or where a new one is filed — with counts;
 * with ?page=<page>, the same for a page picked (and the warning when its
 * address differs). Edit access to the page's project.
 */
export const GET = guarded(async (req: NextRequest, ctx: RouteContext<"/api/reviews/[id]/transfer">) => {
  const { id } = await ctx.params;
  const { user, review } = await reviewAccess(id, "edit");
  const to = req.nextUrl.searchParams.get("to");
  const page = req.nextUrl.searchParams.get("page");
  const d = await db();
  if (page) return Response.json(await planTransfer(d, user, review, { page }));
  if (!to) return Response.json({ projects: await destinations(d, user, review) });
  return Response.json(await planTransfer(d, user, review, { project: to }));
});

/**
 * POST { to | page, mode: "copy" | "move", include_dev?, confirm? } — copy
 * the markup to the page with this address in project `to` (made when
 * there's none) or onto `page`, or move it there. A picked page at another
 * address needs `confirm: true` (409 `needs_confirm` until then). Answers
 * what happened, with the page_merges row that undoes it.
 */
export const POST = guarded(async (req: NextRequest, ctx: RouteContext<"/api/reviews/[id]/transfer">) => {
  const { id } = await ctx.params;
  const { user, review } = await reviewAccess(id, "edit");
  const body = (await req.json().catch(() => ({}))) as { to?: unknown; page?: unknown; mode?: unknown; include_dev?: unknown; confirm?: unknown };
  const dest = typeof body.page === "string" && body.page ? { page: body.page } : typeof body.to === "string" && body.to ? { project: body.to } : null;
  if (!dest) return Response.json({ error: "Say which project or page it goes to." }, { status: 400 });
  if (body.mode !== "copy" && body.mode !== "move") return Response.json({ error: "Say whether to copy or move it." }, { status: 400 });
  return Response.json(await transfer(await db(), user, review, dest, body.mode, { includeDev: body.include_dev === true, confirm: body.confirm === true }));
});
