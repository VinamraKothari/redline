import type { DbAdapter } from "@/lib/db/adapter";
import type { Review } from "@/lib/types";

/** How many merges a link follows (A into B, B into C, …) before it gives up. */
const HOPS = 10;

/**
 * Where an archived (merged) page's comments are now: the page it was merged
 * into, or the page that one was merged into later, and so on. Null when the
 * page isn't archived, or when the page it went to was deleted since.
 */
export async function whereMerged(d: DbAdapter, review: Pick<Review, "archived_at" | "merged_into">): Promise<Review | null> {
  let next = review.archived_at ? (review.merged_into ?? null) : null;
  for (let hop = 0; next && hop < HOPS; hop++) {
    const r = await d.getReview(next);
    if (!r) return null;
    if (!r.archived_at) return r;
    next = r.merged_into ?? null;
  }
  return null;
}

/**
 * Where someone who opens a merged page should go: the page its comments
 * went to, when they are in that page's project — otherwise only that it
 * went somewhere they can't follow (another project) or nowhere (deleted
 * since). The page's id and name are never told to someone who can't open it.
 */
export type MergedDestination = { to: "page"; id: string; title: string } | { to: "elsewhere" } | { to: "gone" };

export async function mergedDestination(d: DbAdapter, review: Pick<Review, "archived_at" | "merged_into">, userId: string): Promise<MergedDestination> {
  const target = await whereMerged(d, review);
  if (!target) return { to: "gone" };
  if (!target.project_id || !(await d.memberRole(target.project_id, userId))) return { to: "elsewhere" };
  return { to: "page", id: target.id, title: target.title };
}

/** The project page's one-time notes for a link to a merged or moved page that can't be followed (`/p/<id>?merged=…`). */
export const MERGED_ELSEWHERE = "This page was merged into a page in another project you don't have access to.";
export const MERGED_GONE = "This page was merged into a page that was deleted since — it's listed under Moved away at the bottom.";
export const MOVED_ELSEWHERE = "This page was moved to another project.";
