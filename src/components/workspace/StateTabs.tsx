"use client";

import { useEffect, useRef, useState } from "react";
import { Camera, FileText, MoreHorizontal, Pencil, Plus, SquareArrowOutUpRight, Trash2 } from "lucide-react";
import { Button, Dialog, DialogContent, Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger, Tip } from "@/components/ui/primitives";
import { api } from "@/lib/api";
import { isDevComment } from "@/lib/figma/dev";
import type { PageIndexRow } from "@/lib/pages/listing";
import { indexRemove, indexUpdate, knownPage, notePage, openPageTab, openTab, tabsPageOf } from "@/lib/pages/session";
import { useStore } from "@/lib/store";
import { cn } from "@/lib/util";

/**
 * The tabs of a page, under the top bar: "Page" (the page itself, live or
 * frozen in place), one tab per saved state (⇧P) with its open threads,
 * and "+" (the same as ⇧P). Shown while the page has saved states, or one
 * is being saved. A tab is a review like any page, so picking one switches
 * the markup the way browsing does (lib/pages/session.ts); "Page" brings back
 * the live frame exactly as it was. On a phone the strip scrolls sideways
 * inside itself. Arrow keys move between the tabs, Enter opens one.
 */
export function StateTabs() {
  const review = useStore((s) => s.review);
  const index = useStore((s) => s.pageIndex);
  const saving = useStore((s) => s.savingState);
  const viewOnly = useStore((s) => s.viewOnly);
  const role = useStore((s) => s.home?.role);
  const meId = useStore((s) => s.me?.id ?? null);
  // the open threads of the tab on screen, as they are now (the index's counts refresh more slowly)
  const openHere = useStore((s) => s.comments.filter((c) => c.parent_id === null && !c.resolved && !isDevComment(c)).length);
  const list = useRef<HTMLDivElement>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<PageIndexRow | null>(null);

  const pageId = tabsPageOf(review);
  const page = index?.pages.find((r) => r.id === pageId) ?? null;
  const tabs = (index?.pages ?? []).filter((r) => r.kind === "state" && r.parent_review_id === pageId).sort((a, b) => a.created_at.localeCompare(b.created_at));
  if (!review || !pageId || !page || (!tabs.length && !saving)) return null;
  const canEdit = !viewOnly && role !== "view";
  const mayDelete = (t: PageIndexRow) => canEdit && (role === "admin" || (Boolean(meId) && t.created_by_id === meId));
  const badge = (r: PageIndexRow) => (r.id === review.id ? openHere : r.open);

  /** Arrow keys move between the tabs (and "+"); Enter or Space opens the focused one, as buttons do. */
  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft" && e.key !== "Home" && e.key !== "End") return;
    const items = Array.from(list.current?.querySelectorAll<HTMLElement>('[role="tab"]') ?? []);
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    e.preventDefault();
    const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : (at + (e.key === "ArrowRight" ? 1 : -1) + items.length) % items.length;
    items[next].focus();
    items[next].scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  async function rename(t: PageIndexRow, value: string) {
    setRenaming(null);
    const name = value.trim();
    if (!name || name === t.title) return;
    indexUpdate(t.id, { title: name });
    try {
      const { review: r } = await api.patchReview(t.id, { title: name });
      notePage(r);
      if (useStore.getState().review?.id === r.id) useStore.getState().set({ review: r });
    } catch (e) {
      indexUpdate(t.id, { title: t.title });
      useStore.getState().toast((e as Error).message, "error");
    }
  }

  /** "Make it a separate page": the tab is a frozen page of its own again, with everything on it (reversible with "Make this a tab of…"). */
  async function separate(t: PageIndexRow) {
    try {
      const { review: r } = await api.patchReview(t.id, { parent_review_id: null });
      indexUpdate(t.id, { kind: r.kind ?? null, parent_review_id: null });
      if (useStore.getState().review?.id === r.id) useStore.getState().set({ review: r });
      useStore.getState().toast(`“${r.title}” is a separate page now — find it in the project.`, "success");
    } catch (e) {
      useStore.getState().toast((e as Error).message, "error");
    }
  }

  return (
    <div className="relative z-[15] flex h-9 shrink-0 items-stretch border-b border-line bg-paper">
      <div
        ref={list}
        role="tablist"
        aria-label="Saved states of this page"
        onKeyDown={onKeyDown}
        // scrolls sideways inside itself on a narrow screen; the page never does
        className="flex min-w-0 flex-1 items-stretch gap-0.5 overflow-x-auto px-2 [scrollbar-width:none]"
      >
        <TabButton active={review.id === page.id} onOpen={() => review.id !== page.id && openPageTab(page.id)} label="Page" icon={<FileText size={12} />} open={badge(page)} title={`${knownPage(page.id)?.title ?? page.title} — the page itself`} />
        {tabs.map((t) => (
          <div key={t.id} className="flex shrink-0 items-stretch">
            {renaming === t.id ? (
              <input
                autoFocus
                defaultValue={t.title}
                aria-label="Tab name"
                maxLength={200}
                onBlur={(e) => void rename(t, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void rename(t, e.currentTarget.value);
                  if (e.key === "Escape") setRenaming(null);
                  e.stopPropagation();
                }}
                className="my-1 w-[160px] rounded-md bg-panel px-2 text-[12px] text-ink hairline outline-none focus:shadow-[0_0_0_2px_var(--blue)]"
              />
            ) : (
              <TabButton active={review.id === t.id} onOpen={() => review.id !== t.id && openTab(t)} label={t.title} icon={<Camera size={12} />} open={badge(t)} title={t.title} />
            )}
            {canEdit && renaming !== t.id && (
              <Menu>
                <MenuTrigger asChild>
                  <button type="button" aria-label={`Options for the tab ${t.title}`} className="my-1.5 -ml-1 flex w-5 items-center justify-center rounded text-ink-3 hover:bg-hover hover:text-ink">
                    <MoreHorizontal size={13} />
                  </button>
                </MenuTrigger>
                <MenuContent align="start">
                  <MenuItem onSelect={() => setRenaming(t.id)}>
                    <Pencil size={13} /> Rename
                  </MenuItem>
                  <MenuItem onSelect={() => void separate(t)}>
                    <SquareArrowOutUpRight size={13} /> Make it a separate page
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem danger disabled={!mayDelete(t)} onSelect={() => setDeleting(t)}>
                    <Trash2 size={13} /> {mayDelete(t) ? "Delete tab…" : "Delete tab (admins or whoever saved it)"}
                  </MenuItem>
                </MenuContent>
              </Menu>
            )}
          </div>
        ))}
        {saving && (
          <span className="my-1.5 flex shrink-0 items-center gap-1 rounded-md border border-dashed border-line-strong px-2 text-[12px] text-ink-3">
            <Camera size={12} /> New tab…
          </span>
        )}
        {canEdit && !saving && (
          <Tip label="Save this state as a tab" kbd="⇧P" side="bottom">
            <button type="button" aria-label="Save this state as a tab" onClick={() => window.dispatchEvent(new CustomEvent("redline:capture-state-button"))} className="my-1.5 flex w-7 shrink-0 items-center justify-center rounded-md text-ink-3 hover:bg-hover hover:text-ink">
              <Plus size={14} />
            </button>
          </Tip>
        )}
      </div>
      {deleting && <DeleteTabDialog tab={deleting} pageId={page.id} onClose={() => setDeleting(null)} />}
    </div>
  );
}

function TabButton({ active, onOpen, label, icon, open, title }: { active: boolean; onOpen: () => void; label: string; icon: React.ReactNode; open: number; title: string }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      tabIndex={active ? 0 : -1}
      title={title}
      onClick={onOpen}
      className={cn(
        "relative flex max-w-[200px] shrink-0 items-center gap-1.5 px-2.5 text-[12px] outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--blue)]",
        active ? "font-medium text-ink after:absolute after:inset-x-1.5 after:bottom-0 after:h-[2px] after:rounded-full after:bg-ink" : "text-ink-2 hover:text-ink",
      )}
    >
      <span className="shrink-0 text-ink-3">{icon}</span>
      <span className="truncate">{label}</span>
      {open > 0 && (
        <span className="num shrink-0 rounded-full bg-red px-1.5 text-[10px] font-semibold leading-[16px] text-white" aria-label={`${open} open`}>
          {open}
        </span>
      )}
    </button>
  );
}

/** Delete a tab — with what is on it, said in numbers first. */
function DeleteTabDialog({ tab, pageId, onClose }: { tab: PageIndexRow; pageId: string; onClose: () => void }) {
  const [counts, setCounts] = useState<{ comments: number; drawings: number; copy: number } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let off = false;
    void Promise.all([api.loadReview(tab.id), api.textEdits.list(tab.id).catch(() => ({ edits: [] }))])
      .then(([data, copy]) => ({ comments: data.comments.length, drawings: data.shapes.length, copy: copy.edits.length }))
      .catch(() => ({ comments: 0, drawings: 0, copy: 0 }))
      .then((c) => {
        if (!off) setCounts(c);
      });
    return () => {
      off = true;
    };
  }, [tab.id]);
  const what = counts
    ? [
        `${counts.comments} comment${counts.comments === 1 ? "" : "s"}`,
        `${counts.drawings} drawing${counts.drawings === 1 ? "" : "s"}`,
        `${counts.copy} copy change${counts.copy === 1 ? "" : "s"}`,
      ].join(", ")
    : "…";
  async function remove() {
    setBusy(true);
    try {
      await api.deleteReview(tab.id);
      const st = useStore.getState();
      if (st.review?.id === tab.id) openPageTab(pageId);
      indexRemove(tab.id);
      st.toast(`Deleted the tab “${tab.title}”.`, "success");
      onClose();
    } catch (e) {
      useStore.getState().toast((e as Error).message, "error");
      setBusy(false);
    }
  }
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent title={`Delete the tab “${tab.title}”?`} description={`Its ${what} go with it. This can't be undone — “Make it a separate page” keeps everything instead.`} width={440}>
        <div className="mt-2 flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="danger" disabled={busy || !counts} onClick={() => void remove()}>
            {busy ? "Deleting…" : "Delete tab"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
