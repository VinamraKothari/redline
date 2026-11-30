import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { HttpError, guarded, projectAccess, syncProfile } from "@/lib/auth/server";
import { assertCanAddPage, assertCanFreeze } from "@/lib/billing/entitlements";
import type { DbAdapter } from "@/lib/db/adapter";
import { pageKey } from "@/lib/pages/key";
import { isLegacyState } from "@/lib/pages/kind";
import { folderRefusal } from "@/lib/folders";
import { ensurePageFor } from "@/lib/pages/ensure";
import { publicReview } from "@/lib/review";
import type { Review } from "@/lib/types";
import { hostOf, newKey, newSlug, normalizeUrl } from "@/lib/util";
import { readJson } from "@/lib/body";

export const runtime = "nodejs";

/**
 * Create a review (a page) inside a project (edit role).
 *  - live:   a URL, loaded through the proxy. Each address exists once per
 *            project (lib/pages/ensure.ts): when the project already has a
 *            page for it — the same address up to "?", a trailing slash,
 *            `www.` or http/https — that page comes back untouched with
 *            `existing: true`, and `folder_id` and `title` are ignored.
 *  - upload: an HTML file
 *  - frozen: a captured state of another page — its rendered DOM at that
 *            moment (drawer open, menu locked, …) as a snapshot, so everyone
 *            opening the page sees exactly that state; `url` is the origin page.
 *            With `parent_review_id` it is a saved state, a tab of that page
 *            (⇧P): `kind = 'state'`, in the page's folder; the page must be a
 *            page of the same project (not a tab, not merged away). A tab needs
 *            the Frozen versions feature but doesn't take up a page of the plan.
 * Answers `{ review, existing }`.
 */
export const POST = guarded(async (req: NextRequest) => {
  const body =
    (await readJson<{
      project_id?: string;
      url?: string;
      viewport?: number;
      mode?: "live" | "upload" | "frozen";
      html?: string;
      title?: string;
      /** a folder of the project to create the page in */
      folder_id?: string | null;
      /** frozen: save it as a tab (saved state) of this page */
      parent_review_id?: string | null;
    }>(req)) ?? {};
  if (!body.project_id) return Response.json({ error: "Pick a project first." }, { status: 400 });
  const { user, role } = await projectAccess(body.project_id, "edit");
  const live = body.mode !== "upload" && body.mode !== "frozen";
  const d = await db();
  const parent = body.parent_review_id ? await stateParent(d, body.project_id, body.parent_review_id, body.mode) : null;
  // an address the project already has costs nothing: ensure checks the plan only when it adds a page;
  // a tab is part of its page — it needs frozen versions, not room for a page
  if (parent) await assertCanFreeze(body.project_id, user.id);
  else if (!live) await assertCanAddPage(body.project_id, body.mode === "upload" ? "upload" : "frozen", user.id);
  const profile = await syncProfile(user);
  if (body.folder_id && !parent) {
    const refusal = await folderRefusal(d, body.project_id, body.folder_id);
    if (refusal) return Response.json({ error: refusal }, { status: 400 });
  }

  if (live) {
    const url = normalizeUrl(body.url || "");
    if (!url) return Response.json({ error: "Enter a valid web address, e.g. example.com" }, { status: 400 });
    const out = await ensurePageFor(d, { projectId: body.project_id, url, auto: false, folderId: body.folder_id ?? null, title: body.title, viewport: body.viewport, user, profile });
    return Response.json({ review: publicReview(out.review, role, user.id), existing: out.existing });
  }

  let url: string | null = null;
  if (body.mode === "upload") {
    if (!body.html || body.html.length > 4 * 1024 * 1024) {
      return Response.json({ error: "Upload an HTML file up to 4 MB." }, { status: 400 });
    }
    url = "upload://" + (body.title || "page.html");
  } else {
    if (!body.html || body.html.length < 100 || body.html.length > 12 * 1024 * 1024) {
      return Response.json({ error: "Nothing to capture (or the page is too large, 12 MB limit)." }, { status: 400 });
    }
    url = normalizeUrl(body.url || "");
    if (!url) return Response.json({ error: "The captured page needs its original address." }, { status: 400 });
  }

  const now = new Date().toISOString();
  const review: Review = {
    id: newSlug(),
    project_id: body.project_id,
    url,
    title: body.title || (body.mode === "upload" ? "Uploaded page" : hostOf(url)),
    mode: body.mode === "upload" ? "upload" : "frozen",
    snapshot_path: null,
    default_viewport: body.viewport || 1440,
    created_by: profile.name,
    created_by_id: user.id,
    owner_key: newKey(),
    thumbnail_url: null,
    thumbnail_at: null,
    created_at: now,
    updated_at: now,
  };
  // only set when asked for: an absent key keeps inserts working on a database without migration 008
  if (parent) {
    // a tab sits with its page (and keeps that folder if it is ever made a separate page)
    if (parent.folder_id) review.folder_id = parent.folder_id;
    review.kind = "state";
    review.parent_review_id = parent.id;
  } else if (body.folder_id) review.folder_id = body.folder_id;
  // A page says what it is once migration 012 is there — a capture saved as a page of its own too — so
  // that only rows from before tabs are ever taken for saved states and made tabs (lib/pages/kind.ts).
  if (!parent && (await d.pagesSupport()).states) review.kind = "page";

  if (body.mode === "upload" && body.html) {
    review.snapshot_path = `${review.id}/upload.html`;
    await d.putSnapshot(review.snapshot_path, body.html);
  } else if (body.mode === "frozen" && body.html) {
    review.snapshot_path = `${review.id}/frozen-${Date.now()}.html`;
    await d.putSnapshot(review.snapshot_path, body.html);
  }
  await d.createReview(review);
  if (parent) await d.appendPageEvent({ project_id: body.project_id, review_id: review.id, action: "state.create", actor_id: user.id, details: { parent: parent.id, parent_title: parent.title }, at: now });
  await d.updateProject(body.project_id, {});
  return Response.json({ review: publicReview(review, role, user.id), existing: false });
});

/** The page a new tab belongs to: a page of this project — not a tab, not merged away, of a website. */
async function stateParent(d: DbAdapter, projectId: string, parentId: string, mode: string | undefined): Promise<Review> {
  if (mode !== "frozen") throw new HttpError(400, "A saved state is a frozen picture of the page — send mode: frozen.");
  if (!(await d.pagesSupport()).states) throw new HttpError(409, "Tabs are not set up yet — run migration 012 first.");
  const parent = await d.getReview(parentId);
  if (!parent || parent.project_id !== projectId || parent.archived_at) throw new HttpError(400, "That page isn't in this project.");
  if (parent.kind === "state" || isLegacyState(parent)) throw new HttpError(400, "A tab can only belong to a page, not to another saved state.");
  if (!pageKey(parent.url)) throw new HttpError(400, "A tab can only belong to a page of a website, not to an uploaded file.");
  return parent;
}
