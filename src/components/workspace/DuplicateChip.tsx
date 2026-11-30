"use client";

import Link from "next/link";
import { Merge } from "lucide-react";
import { Tip } from "@/components/ui/primitives";
import { mergeHref } from "@/components/home/MergeDialog";
import { pageKey } from "@/lib/pages/key";
import { isPending, useStore } from "@/lib/store";

/**
 * Two or more pages of the project share the address on screen (made before
 * Auto pages, or moved in from another project): a quiet chip says so, and
 * — for editors — opens the merge dialog for this page on the project page,
 * with the other pages at this address at the top (docs/auto-pages.md, "Merge").
 * Merged pages (under Moved away) are no longer in the page index, so the chip goes once they are one.
 */
export function DuplicateChip() {
  const review = useStore((s) => s.review);
  const editor = useStore((s) => !s.viewOnly && s.review?.role !== "view");
  const count = useStore((s) => {
    const r = s.review;
    const ix = s.pageIndex;
    const key = r ? pageKey(r.url) : null;
    if (!r || isPending(r) || !ix?.features.merge || !key) return 0;
    const here = ix.pages.filter((p) => p.matchable && p.key === key);
    return here.some((p) => p.id === r.id) ? here.length : 0;
  });
  if (!review?.project_id || count < 2 || !editor) return null;
  return (
    <Tip label={`${count} pages of this project have this address. Merge them so its comments are in one place — you can undo it.`} side="bottom">
      <Link
        href={mergeHref(review.project_id, review.id)}
        data-testid="duplicate-chip"
        aria-label={`${count} pages share this address · Merge…`}
        className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-ink-2 hover:bg-active hover:text-ink"
      >
        <Merge size={11} />
        <span className="max-sm:hidden">{count} pages share this address · Merge…</span>
        {/* phones: the icon and the count; the tip and the label say the rest */}
        <span className="sm:hidden">{count}</span>
      </Link>
    </Tip>
  );
}
