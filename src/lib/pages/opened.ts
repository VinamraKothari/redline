"use client";

/**
 * "This page is already in the project — opened it.": adding an address the
 * project already has opens that page instead of making a second one, and
 * the workspace says so once it is open. The add-page box and "Review this
 * page" navigate first, so the note travels in sessionStorage, keyed by the
 * page it is about (a stale note for another page is simply never shown).
 */
const KEY = "redline:opened-existing";
export const OPENED_EXISTING = "This page is already in the project — opened it.";

export function noteOpenedExisting(reviewId: string) {
  try {
    sessionStorage.setItem(KEY, reviewId);
  } catch {
    /* storage blocked: the page still opens, just without the note */
  }
}

/** True once for the page the note is about; the note is gone afterwards. */
export function takeOpenedExisting(reviewId: string): boolean {
  try {
    if (sessionStorage.getItem(KEY) !== reviewId) return false;
    sessionStorage.removeItem(KEY);
    return true;
  } catch {
    return false;
  }
}
