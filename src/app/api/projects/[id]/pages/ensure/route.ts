import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { HttpError, guarded, projectAccess, syncProfile } from "@/lib/auth/server";
import { readJson } from "@/lib/body";
import { ensurePageFor } from "@/lib/pages/ensure";
import { sameHost } from "@/lib/pages/key";
import { publicReview } from "@/lib/review";
import { normalizeUrl } from "@/lib/util";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST { url, start, title?, site_name?, og_title?, h1?, viewport? } — Auto
 * pages: the page of this address, added when it doesn't exist yet (edit
 * role). A new page is filed in folders that follow its address and named
 * after the site: its document `title` without the site's name
 * (`site_name`, og:site_name), else `og_title`, `h1` or the address.
 * `start` is the address the reviewer started on (the page opened in the
 * workspace): Auto pages only ever adds pages on that website (D1), and the
 * server holds the line — an address on another host, or a request that
 * doesn't say where it started, is refused (400). Folders are keyed by the
 * address without its host, so a page of another site must never get in. Answers `{ review, existing, folders }`, `folders` being where a new
 * page went, top level first. 409 while the project's switch is off or the
 * database lacks migration 012.
 */
export const POST = guarded(async (req: NextRequest, ctx: RouteContext<"/api/projects/[id]/pages/ensure">) => {
  const { id } = await ctx.params;
  const { user, role } = await projectAccess(id, "edit");
  const body = (await readJson<{ url?: string; title?: string; site_name?: string; og_title?: string; h1?: string; viewport?: number; start?: string }>(req)) ?? {};
  const text = (v: unknown) => (typeof v === "string" ? v.slice(0, 1000) : null);
  const url = normalizeUrl(body.url || "");
  if (!url) return Response.json({ error: "Enter a valid web address, e.g. example.com" }, { status: 400 });
  if (typeof body.start !== "string" || !body.start) return Response.json({ error: "Say which address the review started on (start)." }, { status: 400 });
  if (!sameHost(url, normalizeUrl(body.start) ?? body.start)) return Response.json({ error: "Auto pages only adds pages on the website you started on." }, { status: 400 });
  const d = await db();
  if (!(await d.pagesSupport()).auto) throw new HttpError(409, "Auto pages is not set up yet — run migration 012 first.");
  if (!(await d.getProject(id))?.auto_pages) throw new HttpError(409, "Auto pages is switched off for this project.");
  const profile = await syncProfile(user);
  const out = await ensurePageFor(d, {
    projectId: id,
    url,
    auto: true,
    title: { docTitle: text(body.title), ogSiteName: text(body.site_name), ogTitle: text(body.og_title), h1: text(body.h1) },
    viewport: typeof body.viewport === "number" ? body.viewport : undefined,
    user,
    profile,
  });
  return Response.json({ review: publicReview(out.review, role, user.id), existing: out.existing, folders: out.folders.map((f) => ({ id: f.id, name: f.name })) });
});
