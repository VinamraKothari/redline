"use client";

import { forwardRef, useEffect, useState, type ReactNode } from "react";
import { Folder as FolderIcon, FolderInput, Globe, Merge, Trash2, X } from "lucide-react";
import { Button, Dialog, DialogContent, IconButton } from "@/components/ui/primitives";
import type { PublicReview } from "@/lib/review";
import { api } from "@/lib/api";
import { itemsLabel, pagesLabel } from "./selection";

/**
 * The bottom-centre spot for what concerns the selection: the bar, and above
 * it the outcome of a bulk action that went wrong — where the person is
 * looking, not in the error line under the add-page box, which is usually
 * scrolled out of view by then. The notice stays after the selection is gone.
 */
export function BottomDock({ notice, onDismiss, children }: { notice: string | null; onDismiss: () => void; children?: ReactNode }) {
  if (!notice && !children) return null;
  return (
    <div
      data-no-marquee
      className="pointer-events-none fixed bottom-5 left-1/2 z-[140] flex w-max max-w-[calc(100vw-32px)] -translate-x-1/2 flex-col items-center gap-2 max-sm:w-[calc(100vw-32px)]"
    >
      {notice && (
        <div role="alert" data-testid="bulk-notice" className="toast-in pointer-events-auto flex max-w-full items-start gap-2 rounded-lg bg-panel py-1.5 pl-3 pr-1.5 text-[12.5px] text-red-ink shadow-pop hairline">
          <span className="py-1">{notice}</span>
          <IconButton size="sm" onClick={onDismiss} aria-label="Dismiss">
            <X size={13} />
          </IconButton>
        </div>
      )}
      {children}
    </div>
  );
}

/**
 * The floating bar of a selection of pages and folders: how many are
 * selected and what can be done to all of them at once. Only the actions the
 * viewer may take are shown — a viewer gets the count and the way out.
 * Folders move between folders only, so "Move to project…" is for pages.
 */
export function SelectionBar({
  folders,
  pages,
  canMoveToFolder,
  canMove,
  canDelete,
  onMoveToFolder,
  onMoveToProject,
  onMerge,
  onDelete,
  onClear,
}: {
  folders: number;
  pages: number;
  canMoveToFolder: boolean;
  canMove: boolean;
  canDelete: boolean;
  onMoveToFolder: () => void;
  onMoveToProject: () => void;
  /** "Merge pages…" — given when two or more pages (and no folders) are selected and the caller may merge them */
  onMerge?: () => void;
  onDelete: () => void;
  onClear: () => void;
}) {
  return (
    <div
      role="toolbar"
      aria-label="Selection"
      data-testid="selection-bar"
      // one row on a wide screen; on a phone the count and × share the top row and the actions get a row of their own
      className="toast-in pointer-events-auto flex w-max max-w-full flex-wrap items-center gap-1 rounded-xl bg-panel p-1.5 shadow-pop hairline max-sm:w-full"
    >
      <span className="num px-2 text-[13px] font-medium text-ink max-sm:flex-1" aria-live="polite">
        {itemsLabel(folders, pages)} selected
      </span>
      {(canMove || canDelete || onMerge) && (
        <div className="flex items-center gap-1 before:mx-0.5 before:h-4 before:w-px before:bg-line max-sm:order-last max-sm:basis-full max-sm:justify-between max-sm:border-t max-sm:border-line max-sm:pt-1 max-sm:before:hidden">
          {canMove && canMoveToFolder && (
            <Button variant="ghost" size="sm" onClick={onMoveToFolder}>
              <FolderIcon size={13} /> Move to folder…
            </Button>
          )}
          {canMove && folders === 0 && (
            <Button variant="ghost" size="sm" onClick={onMoveToProject}>
              <FolderInput size={13} /> Move to project…
            </Button>
          )}
          {onMerge && (
            <Button variant="ghost" size="sm" onClick={onMerge}>
              <Merge size={13} /> Merge pages…
            </Button>
          )}
          {canDelete && (
            <Button variant="ghost" size="sm" onClick={onDelete} className="text-red hover:bg-red-soft hover:text-red">
              <Trash2 size={13} /> Delete
            </Button>
          )}
        </div>
      )}
      <IconButton size="sm" onClick={onClear} aria-label="Clear selection" title="Clear selection (Esc)">
        <X size={14} />
      </IconButton>
    </div>
  );
}

/**
 * Confirms deleting a selection. Only pages the caller may delete (an admin
 * any, an editor their own) are deleted; the dialog says when that is fewer
 * than were selected, rather than failing on the others one by one.
 */
/** What happens to the saved states (tabs) of pages being deleted: separate pages (the default) or deleted with them. */
export type StatesChoice = "keep" | "delete";

/**
 * Confirm deleting pages. A page with saved states (tabs) never takes them
 * along unasked: they stay as separate pages, exactly where they are, with
 * everything on them — or, picked here, go with it (said with their counts).
 */
export function DeletePagesDialog({
  selected,
  deletable,
  statesOf,
  mayDelete,
  onClose,
  onDelete,
}: {
  selected: number;
  deletable: PublicReview[];
  /** the saved states of a page */
  statesOf?: (id: string) => readonly PublicReview[] | undefined;
  /** may this person delete that review (admins, or whoever made it) */
  mayDelete?: (r: PublicReview) => boolean;
  onClose: () => void;
  onDelete: (ids: string[], states: StatesChoice) => void;
}) {
  const n = deletable.length;
  const tabs = deletable.flatMap((r) => statesOf?.(r.id) ?? []);
  const [choice, setChoice] = useState<StatesChoice>("keep");
  const [comments, setComments] = useState<number | null>(null);
  // what "Delete them too" takes with it, counted once as the dialog opens
  const tabIds = tabs.map((t) => t.id).join(",");
  useEffect(() => {
    if (!tabIds) return;
    let off = false;
    void Promise.all(tabIds.split(",").map((tid) => api.listComments(tid).then((x) => x.comments.length).catch(() => 0))).then((c) => {
      if (!off) setComments(c.reduce((a, b) => a + b, 0));
    });
    return () => {
      off = true;
    };
  }, [tabIds]);
  const allMine = tabs.every((t) => mayDelete?.(t) ?? false);
  const title = n === 1 ? `Delete “${deletable[0].title}” and all its comments?` : `Delete ${pagesLabel(n)} and all their comments?`;
  const partial = n < selected ? `${n} of ${selected} can be deleted (you didn't create the others). ` : "";
  const statesWord = `${tabs.length} saved state${tabs.length === 1 ? "" : "s"}`;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent title={title} description={`${partial}This can't be undone.`} width={440}>
        {tabs.length > 0 && (
          <fieldset className="mt-1 flex flex-col gap-1.5" aria-label="Its saved states">
            <legend className="mb-1 text-[12px] text-ink-2">{n === 1 ? `It has ${statesWord} (tabs).` : `They have ${statesWord} (tabs).`}</legend>
            <label className="flex cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 text-[12.5px] text-ink hairline">
              <input type="radio" name="states" className="mt-0.5" checked={choice === "keep"} onChange={() => setChoice("keep")} />
              <span>
                Keep {n === 1 ? "its" : "their"} {statesWord} as separate pages
                <span className="block text-[11.5px] text-ink-3">With their comments, where they are now.</span>
              </span>
            </label>
            <label className={`flex items-start gap-2 rounded-md px-2 py-1.5 text-[12.5px] hairline ${allMine ? "cursor-pointer text-ink" : "text-ink-3"}`}>
              <input type="radio" name="states" className="mt-0.5" disabled={!allMine} checked={choice === "delete"} onChange={() => setChoice("delete")} />
              <span>
                Delete them too ({comments === null ? "…" : `${comments} comment${comments === 1 ? "" : "s"}`})
                {!allMine && <span className="block text-[11.5px]">Some were saved by someone else — only a project admin can delete those.</span>}
              </span>
            </label>
          </fieldset>
        )}
        <div className="mt-2 flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={n === 0}
            onClick={() => {
              // the project page removes the cards at once and reports failures in its error line
              onDelete(
                deletable.map((r) => r.id),
                choice,
              );
              onClose();
            }}
          >
            {n === 1 ? "Delete page" : `Delete ${pagesLabel(n)}`}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * What the pointer carries while a selection is dragged: the first card on a
 * small stack, with the count. It lives off-screen and is handed to
 * `setDragImage`, which snapshots it at the start of the drag — so it is
 * rendered ahead of time, whenever more than one tile is selected. The first
 * card is a page or a folder (with its first preview, if it has one).
 */
export const DragStack = forwardRef<HTMLDivElement, { lead: { title: string; thumbnail_url: string | null; folder?: boolean }; count: number }>(function DragStack({ lead, count }, ref) {
  return (
    <div ref={ref} aria-hidden data-testid="drag-stack" className="pointer-events-none fixed left-[-10000px] top-0 p-4">
      <div className="relative w-[168px]">
        <div className="absolute inset-0 translate-x-[7px] translate-y-[7px] rotate-[3deg] rounded-lg bg-panel hairline" />
        <div className="absolute inset-0 translate-x-[3.5px] translate-y-[3.5px] rotate-[1.5deg] rounded-lg bg-panel hairline" />
        <div className="relative overflow-hidden rounded-lg bg-panel shadow-pop hairline">
          <div className="aspect-[16/10] w-full overflow-hidden bg-hover">
            {lead.thumbnail_url ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={lead.thumbnail_url} alt="" className="h-full w-full object-cover object-top" />
            ) : (
              <div className="flex h-full w-full items-center justify-center text-ink-3">{lead.folder ? <FolderIcon size={16} /> : <Globe size={16} />}</div>
            )}
          </div>
          <div className="flex items-center gap-1.5 truncate px-2.5 py-1.5 text-[12px] font-medium text-ink">
            {lead.folder && <FolderIcon size={12} className="shrink-0 text-ink-2" />}
            <span className="truncate">{lead.title}</span>
          </div>
        </div>
        <span className="num absolute -right-2 -top-2 flex h-6 min-w-6 items-center justify-center rounded-full bg-blue px-1.5 text-[12px] font-semibold text-white shadow-[0_0_0_2px_var(--panel)]">
          {count}
        </span>
      </div>
    </div>
  );
});
