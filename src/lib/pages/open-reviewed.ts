"use client";

import type { useRouter } from "next/navigation";
import { useStore } from "@/lib/store";
import { OPENED_EXISTING, noteOpenedExisting } from "./opened";

/**
 * After "Review this page" in the workspace: open the page it answered with.
 * When that is an existing page, say so there; when it is the very page
 * being reviewed (the address only differed by an index.html or a "?"),
 * nothing is navigated — the reviewed page is loaded again instead.
 */
export function openReviewed(router: ReturnType<typeof useRouter>, reviewId: string, existing: boolean, currentId: string) {
  if (reviewId === currentId) {
    useStore.getState().toast(OPENED_EXISTING, "success");
    window.dispatchEvent(new CustomEvent("redline:reload"));
    return;
  }
  if (existing) noteOpenedExisting(reviewId);
  router.push(`/r/${reviewId}`);
}
