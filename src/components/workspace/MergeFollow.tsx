"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/primitives";
import { api } from "@/lib/api";
import { isPending, useStore } from "@/lib/store";
import { MERGED_AWAY_EVENT, loadStashed, stashUnsent, stillWaiting, unsent, type MergedAway, type Unsent } from "@/lib/pages/merge-carry";
import { MERGED_ELSEWHERE, MERGED_GONE } from "@/lib/pages/merged";

/**
 * The workspace's side of merging pages (docs/auto-pages.md, "Merge"):
 *
 * - This page was merged into another while open (a request answered 410,
 *   or the realtime "merged" broadcast made one): with nothing being written,
 *   it goes there at once; while a comment box holds text, a recording runs
 *   or an upload is on its way — or a write was just refused, whose box gets
 *   its text back — a bar says so and waits for "Go there", and what was
 *   typed goes along (lib/pages/merge-carry.ts).
 * - Arriving from a merged page (`?merged=<page>`): a one-time note says
 *   which page was merged into this one, and what was being written is back
 *   in its box — a new comment at its pin, a reply in its thread.
 */
/** How long carried text may wait for its box before it is offered to copy. */
const LATE_MS = 4000;

export function MergeFollow({ mergedFrom }: { mergedFrom: string | null }) {
  const [away, setAway] = useState<MergedAway | null>(null);
  // The page on screen. With Auto pages it changes in place as the site is browsed (lib/pages/session.ts),
  // so what is merged away — and what is carried here — is about that page, not the one the route opened.
  const onScreen = useStore((s) => (s.review && !isPending(s.review) ? s.review.id : null));
  // the "merged into this page" note is for the page the link opened, once
  const noted = useRef(false);

  useEffect(() => {
    if (!onScreen) return;
    const back = loadStashed(onScreen);
    const st = useStore.getState();
    const draft = back.find((u) => u.box === "draft" && u.pin);
    const reply = back.find((u) => u.box && u.box !== "draft");
    // The pin was started on the merged page: it belongs to this page now, bound to it like any draft, so it
    // is saved here even if the site moves on before it is sent.
    if (draft?.pin && st.review && !isPending(st.review)) st.set({ draft: { ...draft.pin, page: st.review, dirty: true }, activeThread: null });
    else if (reply) st.set({ activeThread: reply.box });
    const from = noted.current ? null : mergedFrom;
    noted.current = true;
    const kept = back.length ? " What you were writing is back in its box." : "";
    if (from || kept) st.toast(from ? `“${from}” was merged into this page.${kept}` : kept.trim(), "info", { label: "OK", onClick: () => {} });
    // the note is for this visit, not for a reload
    const url = new URL(window.location.href);
    if (url.searchParams.has("merged")) {
      url.searchParams.delete("merged");
      window.history.replaceState(window.history.state, "", url);
    }
    // Text whose box hasn't opened by now (the site didn't load, the thread is hidden) is handed over
    // with a Copy button; it stays stored until a box takes it, so a reload offers it again.
    const late = window.setTimeout(() => {
      for (const u of back) {
        if (!stillWaiting(u.box) || !u.text.trim()) continue;
        const words = u.text.trim();
        useStore.getState().toast(`Not sent yet: “${words.length > 140 ? `${words.slice(0, 139)}…` : words}”`, "info", { label: "Copy", onClick: () => void navigator.clipboard?.writeText(u.text).catch(() => {}) });
      }
    }, LATE_MS);
    return () => window.clearTimeout(late);
  }, [onScreen, mergedFrom]);

  // A draft bound to a page the site has moved away from: when a fresh page index no longer has that page,
  // it may have been merged — asking for it answers 410, which re-points the draft (below) before it is sent.
  const index = useStore((s) => s.pageIndex);
  const asked = useRef(new Set<string>());
  useEffect(() => {
    const page = useStore.getState().draft?.page;
    if (!index || !page || isPending(page) || page.id === onScreen || asked.current.has(page.id)) return;
    if (index.pages.some((p) => p.id === page.id)) return;
    asked.current.add(page.id);
    api.loadReview(page.id).catch(() => {
      /* 410: handled by the merged-away event; anything else: the send will say */
    });
  }, [index, onScreen]);

  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<MergedAway>).detail;
      const st = useStore.getState();
      // A draft started on a page the site has since moved away from, and that page was merged: the draft
      // is saved to the page its comments went to instead.
      if (st.draft?.page && d.review_id === st.draft.page.id && d.review_id !== onScreen && d.merged === "page" && d.merged_into) {
        const into = d.merged_into;
        api
          .loadReview(into)
          .then(({ review }) => {
            const cur = useStore.getState().draft;
            if (cur?.page?.id === d.review_id) useStore.getState().set({ draft: { ...cur, page: review } });
            useStore.getState().toast(`“${cur?.page?.title ?? "That page"}” was merged into “${review.title}” — your comment goes there.`, "info");
          })
          .catch(() => {});
        return;
      }
      if (!onScreen || d.review_id !== onScreen) return;
      if (d.write || unsent().length || st.recording || st.uploading) setAway(d);
      else goWhereMerged(d, onScreen);
    };
    window.addEventListener(MERGED_AWAY_EVENT, on);
    return () => window.removeEventListener(MERGED_AWAY_EVENT, on);
  }, [onScreen]);

  // the site moved on to another page meanwhile: the bar was about that one
  if (!away || away.review_id !== onScreen) return null;
  const toPage = away.merged === "page" && away.merged_into;
  const held = unsent();
  // boxes of new comments and replies go along; an edit of an existing comment doesn't
  const writing = held.some((u) => u.box);
  const editing = held.some((u) => !u.box);
  return (
    <div
      role="status"
      data-testid="merged-away"
      className="fixed left-1/2 top-14 z-[160] flex w-max max-w-[calc(100vw-32px)] -translate-x-1/2 flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg bg-panel py-2 pl-3 pr-2 text-[12.5px] leading-snug text-ink shadow-pop hairline"
    >
      <span className="min-w-0">
        {toPage ? `This page was merged into “${away.merged_title ?? "another page"}”.` : away.merged === "elsewhere" ? MERGED_ELSEWHERE : MERGED_GONE.replace(/ —.*$/, ".")}
        {writing && (toPage ? " What you're writing goes along." : " Copy what you're writing before you leave.")}
        {editing && " Save or copy your edit first."}
      </span>
      <Button size="sm" variant="primary" onClick={() => goWhereMerged(away, away.review_id)}>
        {toPage ? "Go there" : "Go to the project"} <ArrowRight size={13} />
      </Button>
    </div>
  );
}

/** Off to where the comments of page `reviewId` are now, with whatever is being written there. */
function goWhereMerged(d: MergedAway, reviewId: string) {
  if (d.merged === "page" && d.merged_into) {
    const pin = useStore.getState().draft;
    const items: Unsent[] = unsent()
      .filter((u) => u.box)
      .map((u) => (u.box === "draft" ? { ...u, pin } : u));
    stashUnsent(d.merged_into, reviewId, items);
    const url = new URL(window.location.href);
    url.pathname = `/r/${d.merged_into}`;
    url.searchParams.set("merged", reviewId);
    window.location.replace(url);
  } else window.location.replace(`/p/${d.project_id}?merged=${d.merged === "elsewhere" ? "elsewhere" : "gone"}`);
}
