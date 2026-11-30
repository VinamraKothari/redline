import { isDevComment } from "@/lib/figma/dev";
import type { Comment, Shape, TextEdit } from "@/lib/types";

/**
 * Which rows a merge of one page into another moves — the one rule both the
 * local store and the summary in the merge dialog go by, and that
 * `redline_merge_pages` (migration 012) implements in SQL. Pure, so it can be
 * tested and shared.
 *
 * - Comments move by thread: a root and all its replies. Developer comments
 *   ("Compare with Figma") move only when asked — a later comparison run on
 *   the target would otherwise find them stale and remove them.
 * - Drawings all move; they keep their viewport, so they show at the same
 *   widths.
 * - A copy edit moves unless the target already has an edit of the same text
 *   block (one edit per block and page): then it stays on the merged page,
 *   which keeps it, and the dialog lists it.
 */
/** A save of a drawing that has moved to another page since this workspace loaded it (answered 409). */
export const SHAPE_MOVED = "This drawing moved to another page.";

export interface MergePlan {
  /** roots and replies that move, oldest first */
  comments: string[];
  roots: string[];
  shapes: string[];
  textEdits: string[];
  /** copy edits that stay on the source because the target has the same block */
  conflicts: TextEdit[];
  /** people's threads and their replies that move */
  threads: number;
  replies: number;
  /** developer threads (and their replies) on the source; they move only with `includeDev` */
  dev: { threads: number; replies: number };
}

export function mergePlan(source: { comments: readonly Comment[]; shapes: readonly Shape[]; textEdits: readonly TextEdit[] }, targetEdits: readonly TextEdit[], includeDev: boolean): MergePlan {
  const roots = source.comments.filter((c) => c.parent_id === null);
  const devRoots = new Set(roots.filter((c) => isDevComment(c)).map((c) => c.id));
  const moving = new Set(roots.filter((c) => includeDev || !devRoots.has(c.id)).map((c) => c.id));
  const comments = [...source.comments].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)).filter((c) => moving.has(c.parent_id ?? c.id));
  const taken = new Set(targetEdits.map((e) => e.selector));
  const devReplies = source.comments.filter((c) => c.parent_id !== null && devRoots.has(c.parent_id)).length;
  const movingDev = includeDev ? devRoots.size : 0;
  return {
    comments: comments.map((c) => c.id),
    roots: comments.filter((c) => c.parent_id === null).map((c) => c.id),
    shapes: source.shapes.map((s) => s.id),
    textEdits: source.textEdits.filter((e) => !taken.has(e.selector)).map((e) => e.id),
    conflicts: source.textEdits.filter((e) => taken.has(e.selector)),
    threads: moving.size - movingDev,
    replies: comments.filter((c) => c.parent_id !== null).length - (includeDev ? devReplies : 0),
    dev: { threads: devRoots.size, replies: devReplies },
  };
}

/**
 * Read marks of two copies of a page, per thread the later one wins. A mark
 * is an ISO time, or "!" + time for "marked unread"; either way the time
 * says which decision is newer.
 */
export function laterReads(a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = { ...a };
  for (const [k, v] of Object.entries(b)) if (!(k in out) || v.replace(/^!/, "") > out[k].replace(/^!/, "")) out[k] = v;
  return out;
}

/** Only the marks of `threads`. */
export function readsOf(reads: Readonly<Record<string, string>>, threads: ReadonlySet<string>): Record<string, string> {
  return Object.fromEntries(Object.entries(reads).filter(([k]) => threads.has(k)));
}
