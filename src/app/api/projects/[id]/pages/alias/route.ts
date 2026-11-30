import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { HttpError, guarded, projectAccess } from "@/lib/auth/server";
import { readJson } from "@/lib/body";
import { addAlias } from "@/lib/pages/ensure";
import { isMatchablePage } from "@/lib/pages/kind";
import { normalizeUrl } from "@/lib/util";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST { url, review_id } — `url` (where opening the page landed: a redirect,
 * a rewritten address) is another address of that page, so browsing straight
 * to it opens the same page (edit role). An address that already belongs to
 * a page keeps it. Answers `{ review_id, claimed }`: who owns the address
 * now, and whether that is the page asked for.
 */
export const POST = guarded(async (req: NextRequest, ctx: RouteContext<"/api/projects/[id]/pages/alias">) => {
  const { id } = await ctx.params;
  await projectAccess(id, "edit");
  const body = (await readJson<{ url?: string; review_id?: string }>(req)) ?? {};
  const url = normalizeUrl(body.url || "");
  if (!url || typeof body.review_id !== "string") return Response.json({ error: "Send the address and the page it belongs to." }, { status: 400 });
  const d = await db();
  if (!(await d.pagesSupport()).auto) throw new HttpError(409, "Auto pages is not set up yet — run migration 012 first.");
  const page = await d.getReview(body.review_id);
  if (!page || page.project_id !== id || !isMatchablePage(page)) return Response.json({ error: "That page isn't in this project." }, { status: 404 });
  const owner = await addAlias(d, id, url, page);
  return Response.json({ review_id: owner.id, claimed: owner.id === page.id });
});
