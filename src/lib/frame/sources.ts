/** iframe src for a live page; `scripts=false` asks the proxy for a static render */
export function proxySrc(url: string, scripts: boolean): string {
  return `/api/proxy?url=${encodeURIComponent(url)}${scripts ? "" : "&js=0"}`;
}

/**
 * iframe src for a frozen or uploaded page. The stored copy is cached for a
 * minute (private, max-age=60) and the review's id never changes, so the
 * URL carries the snapshot it shows: freezing again (or a teammate's
 * refreeze) loads the new copy, not the cached one.
 */
export function snapshotSrc(review: { id: string; snapshot_path: string | null; updated_at: string }): string {
  return `/api/snapshot/${review.id}?v=${encodeURIComponent(review.snapshot_path || review.updated_at)}`;
}

/** What a page shows in the frame: the live site through the proxy, or its stored copy. */
export function pageSrc(review: { id: string; url: string; mode: string; snapshot_path: string | null; updated_at: string }, scripts: boolean, liveUrl?: string | null): string {
  return review.mode === "live" ? proxySrc(liveUrl || review.url, scripts) : snapshotSrc(review);
}

/** Whether a frame src is a stored copy (frozen or uploaded) rather than the live site. */
export const isSnapshotSrc = (src: string | null | undefined) => Boolean(src?.startsWith("/api/snapshot/"));
