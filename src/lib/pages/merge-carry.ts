"use client";

import type { DraftPin } from "@/lib/store";
import type { Attachment } from "@/lib/types";

/**
 * When the page open in a workspace is merged into another (lib/pages/merge.ts),
 * the workspace moves to that page — but never while someone is in the middle
 * of writing. What they had typed travels with them: each open comment box
 * says here what it holds, and when they go, it is kept in sessionStorage
 * (keyed by both pages) and put back into the same box on the other page — the
 * new comment's box at its pin, or the reply box of its thread (threads keep
 * their ids when they move).
 */

/** One unsent comment: `box` is "draft" (a new thread) or the id of the thread a reply was for. */
export interface Unsent {
  box: string;
  text: string;
  title: string;
  attachments: Attachment[];
  /** a new thread's pin */
  pin?: DraftPin | null;
}

/** What the 410 of a merged page, or its "merged" broadcast, tells the workspace (`redline:merged-away`). */
export interface MergedAway {
  review_id: string;
  project_id?: string | null;
  merged?: "page" | "elsewhere" | "gone";
  merged_into?: string | null;
  merged_title?: string | null;
  /** a write was refused: its box has the text back a moment later, so never leave on our own */
  write?: boolean;
}
export const MERGED_AWAY_EVENT = "redline:merged-away";

const open = new Map<string, () => Omit<Unsent, "pin"> | null>();

/** A comment box says what it holds (null when empty) for as long as it is open; returns the way to stop. */
export function registerUnsent(id: string, read: () => Omit<Unsent, "pin"> | null): () => void {
  open.set(id, read);
  return () => {
    open.delete(id);
  };
}

/** Every open box with something in it. */
export function unsent(): Omit<Unsent, "pin">[] {
  return [...open.values()].map((read) => read()).filter((u): u is Omit<Unsent, "pin"> => Boolean(u));
}

const PREFIX = "redline:carried:";

/** Keeps what was typed on `source` for the workspace of `target` to put back. */
export function stashUnsent(target: string, source: string, items: Unsent[]) {
  if (!items.length) return;
  const save = (list: Unsent[]) => sessionStorage.setItem(`${PREFIX}${target}:${source}`, JSON.stringify(list));
  try {
    save(items);
  } catch {
    try {
      // too big for the storage (inline images): the words at least
      save(items.map((u) => ({ ...u, attachments: u.attachments.filter((a) => !a.url.startsWith("data:")) })));
    } catch {
      /* storage blocked: nothing to carry */
    }
  }
}

/** Boxes waiting for their text on this page, with the storage entry each came from; filled by `loadStashed`. */
const waiting = new Map<string, { item: Unsent; key: string }>();

/**
 * Everything stashed for `target` (from any page merged into it). It stays in
 * storage until a box has really taken it (`carriedTaken`), so a reload — say,
 * the site failed to load — brings it back again.
 */
export function loadStashed(target: string): Unsent[] {
  const out: Unsent[] = [];
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (!key.startsWith(`${PREFIX}${target}:`)) continue;
      for (const item of JSON.parse(sessionStorage.getItem(key) ?? "[]") as Unsent[]) {
        out.push(item);
        waiting.set(item.box, { item, key });
      }
    }
  } catch {
    /* storage blocked: nothing was carried */
  }
  return out;
}

/** What a box opening on this page starts with, if something was carried to it. */
export function carriedTo(box: string | undefined): Unsent | undefined {
  return box ? waiting.get(box)?.item : undefined;
}

/** Is that still waiting for its box? */
export const stillWaiting = (box: string) => waiting.has(box);

/** The box has taken it: it no longer waits, and its stored copy goes. */
export function carriedTaken(box: string) {
  const w = waiting.get(box);
  if (!w) return;
  waiting.delete(box);
  try {
    const rest = (JSON.parse(sessionStorage.getItem(w.key) ?? "[]") as Unsent[]).filter((u) => u.box !== box);
    if (rest.length) sessionStorage.setItem(w.key, JSON.stringify(rest));
    else sessionStorage.removeItem(w.key);
  } catch {
    /* storage blocked: there was no stored copy */
  }
}
