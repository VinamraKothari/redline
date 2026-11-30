"use client";

import { useState } from "react";
import Link from "next/link";
import { Check, ChevronDown, FolderKanban, LogOut, Plus } from "lucide-react";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger } from "@/components/ui/primitives";
import { api } from "@/lib/api";
import { useStore } from "@/lib/store";
import { forgetSiteSession } from "@/lib/site-session";
import { hostOf } from "@/lib/util";
import { isState } from "@/lib/pages/kind";
import type { PageIndexRow } from "@/lib/pages/listing";
import { knownPage, onStartSite, openPage, openPageTab, tabsPageOf } from "@/lib/pages/session";

/**
 * The review title doubles as a menu of the other pages in the same project,
 * so switching between the pages you're reviewing together is one click.
 * It lists the project's page index (saved states belong to their page and
 * merged pages are gone, so neither is listed). With Auto pages on, a page
 * of the website being browsed opens right here in the frame, like
 * following a link; anything else opens as its own review. It also lets go
 * of the cookies the proxy keeps for the reviewed site when no login set
 * them (a login shows its own pill in the top bar).
 */
export function PageSwitcher() {
  const review = useStore((s) => s.review);
  const session = useStore((s) => s.siteSession);
  const index = useStore((s) => s.pageIndex);
  const autoPages = useStore((s) => s.autoPages);
  const [loading, setLoading] = useState(false);

  async function load() {
    if (!review?.project_id || index || loading) return;
    setLoading(true);
    try {
      const ix = await api.pages.index(review.project_id);
      if (!useStore.getState().pageIndex) useStore.getState().set({ pageIndex: ix });
    } catch {
      /* the menu still shows the current page */
    } finally {
      setLoading(false);
    }
  }

  if (!review) return null;
  // a saved state is a tab of its page (StateTabs): on a tab, the switcher names and ticks its page
  const rows = index?.pages.filter((r) => !isState(r)) ?? null;
  const currentId = tabsPageOf(review) ?? review.id;
  const onTab = currentId !== review.id;
  const title = (onTab && (knownPage(currentId)?.title ?? index?.pages.find((r) => r.id === currentId)?.title)) || review.title;
  /** a page Auto pages opens in this frame: on the website being browsed, not an upload */
  const inFrame = (r: PageIndexRow) => autoPages && r.matchable && r.mode !== "upload" && onStartSite(r.url);
  const second = (r: PageIndexRow) => (r.url.startsWith("upload://") ? "Uploaded file" : [r.folder_path.join(" › "), hostOf(r.url)].filter(Boolean).join(" · "));
  return (
    <Menu onOpenChange={(o) => o && load()}>
      <MenuTrigger asChild>
        <button
          type="button"
          // never squeezed to nothing by the chips beside it on a phone; the full name is in the tooltip
          className="flex h-8 min-w-[64px] items-center gap-1 rounded-md px-1.5 text-left hover:bg-hover"
          title={`${title} — pages in this project`}
          aria-label="Pages in this project"
        >
          <span className="truncate text-[13px] font-semibold text-ink">{title}</span>
          <ChevronDown size={13} className="shrink-0 text-ink-3" />
        </button>
      </MenuTrigger>
      <MenuContent align="start" className="max-h-[min(520px,calc(100vh-80px))] w-[300px] overflow-y-auto">
        <MenuLabel>
          <span className="inline-flex items-center gap-1.5">
            <FolderKanban size={12} /> {index?.project.name || "Pages in this project"}
          </span>
        </MenuLabel>
        {rows ? (
          rows.map((r) => {
            const body = (
              <>
                <span className="w-3 shrink-0 text-blue">{r.id === currentId ? <Check size={12} /> : null}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12.5px] text-ink">{r.title}</span>
                  <span className="block truncate text-[11px] text-ink-3">{second(r)}</span>
                </span>
              </>
            );
            return inFrame(r) ? (
              <MenuItem key={r.id} onSelect={() => (r.id === currentId ? onTab && openPageTab(r.id) : openPage(r))} className="flex items-center gap-2">
                {body}
              </MenuItem>
            ) : (
              <MenuItem key={r.id} asChild>
                <Link href={`/r/${r.id}`} className="flex items-center gap-2">
                  {body}
                </Link>
              </MenuItem>
            );
          })
        ) : (
          <div className="px-2 py-1.5 text-[12px] text-ink-3">{loading ? "Loading…" : review.title}</div>
        )}
        <MenuSeparator />
        <MenuItem asChild>
          <Link href={`/p/${review.project_id}`} className="flex items-center gap-2">
            <Plus size={13} /> Add a page / manage project
          </Link>
        </MenuItem>
        {session?.kept && !session.signedIn && (
          <>
            <MenuSeparator />
            <MenuLabel>Session on {session.site}</MenuLabel>
            <div className="px-2 pb-1.5 text-[11.5px] leading-snug text-ink-3">The site set cookies; Redline keeps them for your account only.</div>
            <MenuItem onSelect={forgetSiteSession}>
              <LogOut size={13} className="text-ink-2" /> Forget session on {session.site}
            </MenuItem>
          </>
        )}
      </MenuContent>
    </Menu>
  );
}
