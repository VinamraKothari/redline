import type { Review } from "../types";
import { pageKey } from "./key";

/**
 * What a review row is, as far as page identity goes: a page, a saved state
 * of a page (a tab, migration 012's `kind = 'state'` with its page in
 * `parent_review_id`), an upload, or a captured state from before tabs.
 */

/** Fields the checks below read; plain objects in tests. */
export type KindFields = Pick<Review, "url" | "mode" | "snapshot_path" | "created_at"> & Partial<Pick<Review, "kind" | "parent_review_id" | "archived_at">>;

/** How close the snapshot's timestamp and the row's must be for a capture (a freeze in place is always later). */
export const CAPTURE_WINDOW_MS = 2000;

/**
 * A page saved with ⇧P before tabs existed: a frozen row of its own whose
 * `url` is the page it was captured from. Nothing marks those rows, but
 * they are told apart by their timing: a capture writes the row and its
 * snapshot (`<id>/frozen-<ms>.html`) in the same request, while freezing a
 * page in place (⇧F) happens to an existing row, seconds or days after it
 * was created. Rows that already say what they are (`kind` set) are never
 * legacy states; neither is anything whose time can't be read.
 */
export function isLegacyState(r: KindFields): boolean {
  if (r.kind != null || r.mode !== "frozen" || !r.snapshot_path) return false;
  const m = /(?:^|\/)frozen-(\d{10,})\.html$/.exec(r.snapshot_path);
  const created = Date.parse(r.created_at);
  if (!m || Number.isNaN(created)) return false;
  return Math.abs(Number(m[1]) - created) <= CAPTURE_WINDOW_MS;
}

/** A tab of a page: shown on its page, never as a page of its own, never matched by address. */
export function isState(r: Pick<Review, "kind"> & Partial<Pick<Review, "parent_review_id">>): boolean {
  return r.kind === "state" && Boolean(r.parent_review_id);
}

/**
 * May this row be "the page at its address"? Not an upload, not archived,
 * not a saved state (a tab, an orphaned tab, or a capture from before tabs —
 * those share their page's URL and must never swallow its comments).
 */
export function isMatchablePage(r: KindFields): boolean {
  return !r.archived_at && r.kind !== "state" && !isLegacyState(r) && pageKey(r.url) !== null;
}
