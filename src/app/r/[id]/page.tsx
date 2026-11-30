import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { db } from "@/lib/db";
import { currentUser, projectRole } from "@/lib/auth/server";
import { NoAccess } from "@/components/auth/NoAccess";
import { publicReview } from "@/lib/review";
import { sameHost } from "@/lib/pages/key";
import { mergedDestination, whereMerged } from "@/lib/pages/merged";
import { MergeFollow } from "@/components/workspace/MergeFollow";
import type { Review } from "@/lib/types";
import { Workspace } from "@/components/workspace/Workspace";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: PageProps<"/r/[id]">): Promise<Metadata> {
  const { id } = await params;
  const review = await (await db()).getReview(id);
  return { title: review ? `${review.title} — Redline` : "Redline", robots: { index: false, follow: false } };
}

export default async function ReviewPage({ params, searchParams }: PageProps<"/r/[id]">) {
  const { id } = await params;
  const sp = await searchParams;
  const user = await currentUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(`/r/${id}`)}`);
  const d = await db();
  const review = await d.getReview(id);
  if (!review || !review.project_id) notFound();
  const role = await projectRole(review.project_id, user);
  if (!role) {
    // an old link to a page moved to a project the caller isn't in: the project it was in says where it went
    const from = await movedFrom(review.id, user.id);
    if (from) redirect(`/p/${from}?merged=moved`);
    return <NoAccess kind="review" email={user.email} />;
  }
  // a merged page's old links open the page its comments went to, with the same ?c= (or ?copy=)
  if (review.archived_at) redirect(await mergedLink(review, sp, user.id));
  const viewOnly = role === "view" || sp.mode === "view";
  const focusComment = typeof sp.c === "string" ? sp.c : null;
  const [project, features] = await Promise.all([d.getProject(review.project_id), d.pagesSupport()]);
  // `?u=`: the address on this page's website the reviewer was browsing with Auto pages (a reload brings it back)
  const openAt = typeof sp.u === "string" && review.mode === "live" && sameHost(sp.u, review.url) ? sp.u : null;
  return (
    <>
      <Workspace
        initial={publicReview(review, role, user.id)}
        viewOnly={viewOnly}
        focusComment={focusComment}
        openAt={openAt}
        autoPages={Boolean(features.auto && project?.auto_pages)}
      />
      <MergeFollow mergedFrom={typeof sp.merged === "string" ? await mergedFrom(sp.merged, id, user.id) : null} />
    </>
  );
}

/** The project a page was moved away from that the caller is in (the latest such move), or null. */
async function movedFrom(id: string, userId: string): Promise<string | null> {
  const d = await db();
  for (const m of await d.listMovesOf(id)) if (await d.memberRole(m.source_project, userId)) return m.source_project;
  return null;
}

/** The name of the page `sourceId` when it was merged into this one and the caller may know it ("“Rings (old)” was merged into this page"). */
async function mergedFrom(sourceId: string, id: string, userId: string): Promise<string | null> {
  const d = await db();
  const source = await d.getReview(sourceId);
  if (!source?.archived_at || !source.project_id || (await whereMerged(d, source))?.id !== id) return null;
  return (await d.memberRole(source.project_id, userId)) ? source.title : "Another page";
}

/**
 * Where a link to a merged page goes: the page it was merged into (following
 * later merges), with the same ?c= and the rest plus `merged=<this page>` for
 * the one-time note there — or, when the caller can't open that page (another
 * project) or it was deleted since, this page's project, which says so.
 */
async function mergedLink(review: Review, sp: Record<string, string | string[] | undefined>, userId: string): Promise<string> {
  const dest = await mergedDestination(await db(), review, userId);
  if (dest.to !== "page") return `/p/${review.project_id}?merged=${dest.to}`;
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) for (const x of Array.isArray(v) ? v : v === undefined ? [] : [v]) if (k !== "merged") q.append(k, x);
  q.set("merged", review.id);
  return `/r/${dest.id}?${q.toString()}`;
}
