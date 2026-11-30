"use client";

import { useEffect, useMemo, useState } from "react";
import { ChevronRight, Folder as FolderIcon, Home } from "lucide-react";
import { Button, Dialog, DialogContent } from "@/components/ui/primitives";
import { api, transferApi, type ProjectSummary } from "@/lib/api";
import type { TransferResult } from "@/lib/pages/transfer";
import { folderPath, subtreeIds, type Contents, type FolderTree } from "@/lib/folders";
import type { PublicReview } from "@/lib/review";
import type { Folder } from "@/lib/types";
import { cn } from "@/lib/util";
import { forEachPage, itemsLabel, pagesLabel } from "./selection";
import { transferSentence } from "./TransferDialog";

/** Up to this many folders the tree opens fully; a bigger one opens only down to where the items are now. */
const OPEN_ALL_UP_TO = 40;

/** The title: Move “Pricing” for one page or folder, Move 2 folders and 3 pages for a selection. */
function moveTitle(pages: readonly PublicReview[], folders: readonly Folder[]): string {
  if (pages.length + folders.length === 1) return `Move “${pages[0]?.title ?? folders[0].name}”`;
  return `Move ${itemsLabel(folders.length, pages.length, true)}`;
}

/** The shape of one row in a "move" dialog: a radio, a name and how many pages are already there. */
function Choice({
  name,
  checked,
  disabled,
  count,
  note,
  noteShort,
  hint,
  icon,
  onPick,
}: {
  name: string;
  checked: boolean;
  disabled?: boolean;
  count: number;
  note?: string;
  /** the note on a phone, where the full one would squeeze the name */
  noteShort?: string;
  /** why the row can't be chosen, on hover */
  hint?: string;
  icon?: React.ReactNode;
  onPick: () => void;
}) {
  return (
    <label
      title={hint}
      className={cn(
        "flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-3 py-2",
        disabled ? "cursor-default opacity-60" : "cursor-pointer hover:bg-hover",
        // the ring stands in for the hairline (both are box-shadows), so the chosen row has one clear outline
        checked ? "shadow-[0_0_0_2px_var(--blue)]" : "hairline",
      )}
    >
      <input type="radio" name="move-to" checked={checked} disabled={disabled} onChange={onPick} className="shrink-0 accent-[var(--blue)]" />
      {icon}
      <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{name}</span>
      {note && (
        <span className="shrink-0 whitespace-nowrap rounded-full bg-paper px-1.5 py-0.5 text-[10.5px] font-medium text-ink-3 hairline">
          {noteShort ? (
            <>
              <span className="max-sm:hidden">{note}</span>
              <span className="sm:hidden">{noteShort}</span>
            </>
          ) : (
            note
          )}
        </span>
      )}
      {/* on a phone a row with a note drops its count, so the name keeps some room */}
      <span className={cn("shrink-0 whitespace-nowrap text-[11.5px] text-ink-3", note && "max-sm:hidden")}>{pagesLabel(count)}</span>
    </label>
  );
}

/**
 * Pick a place in this project — the root or any folder, shown as an
 * indented tree — for one page, one folder or a selection of both. The items
 * always come from one view, so they share a place: it is marked current and
 * can't be chosen; nor can a moved folder or anything inside it. Arrow keys
 * move between the places (native radios), Enter moves.
 */
export function MoveToFolderDialog({
  pages,
  folders,
  tree,
  here,
  contents,
  onClose,
  onMove,
}: {
  pages: PublicReview[];
  folders: Folder[];
  tree: FolderTree;
  /** where the items are now (null = the project root) */
  here: string | null;
  /** what sits directly in each place, for the page counts */
  contents: Map<string | null, Contents>;
  onClose: () => void;
  /** the chosen place; the project page moves the items (optimistically) and reports failures */
  onMove: (target: string | null) => void;
}) {
  // a moved folder can't go inside itself or one of its own folders
  const blocked = useMemo(() => new Set(folders.flatMap((f) => subtreeIds(tree, f.id))), [folders, tree]);
  const moved = useMemo(() => new Set(folders.map((f) => f.id)), [folders]);
  const [open, setOpen] = useState<ReadonlySet<string>>(() =>
    tree.byId.size <= OPEN_ALL_UP_TO ? new Set(tree.byId.keys()) : new Set(folderPath(tree, here).map((f) => f.id)),
  );
  // "" stands for the root so the state can tell "root chosen" from "nothing chosen yet"
  const [choice, setChoice] = useState<string | null>(null);

  function move() {
    if (choice === null) return;
    onMove(choice || null);
    onClose();
  }

  function toggle(id: string) {
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function rows(parent: string | null, depth: number): React.ReactNode {
    return (tree.children.get(parent) ?? []).map((f) => {
      const kids = (tree.children.get(f.id)?.length ?? 0) > 0;
      const isOpen = kids && open.has(f.id);
      const current = f.id === here;
      const inside = blocked.has(f.id);
      return (
        <li key={f.id}>
          {/* deep trees indent less per level, so a phone still has room for the name */}
          <div className="flex items-center gap-0.5" style={{ paddingLeft: Math.min(depth, 6) * 14 + Math.max(0, depth - 6) * 4 }}>
            {kids ? (
              <button
                type="button"
                onClick={() => toggle(f.id)}
                aria-expanded={isOpen}
                aria-label={`${isOpen ? "Collapse" : "Expand"} ${f.name}`}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-3 hover:bg-hover hover:text-ink"
              >
                <ChevronRight size={13} className={cn("transition-transform", isOpen && "rotate-90")} />
              </button>
            ) : (
              <span aria-hidden className="w-6 shrink-0" />
            )}
            <Choice
              name={f.name}
              icon={<FolderIcon size={13} className="shrink-0 text-ink-2" />}
              checked={choice === f.id}
              disabled={current || inside}
              // said on the row, not only on hover: touch screens have no hover
              note={current ? "current" : moved.has(f.id) ? "can't go inside itself" : inside ? "inside it" : undefined}
              noteShort={moved.has(f.id) ? "moving" : undefined}
              hint={inside && !moved.has(f.id) ? "A folder can't go inside one of its own folders." : undefined}
              count={contents.get(f.id)?.pages ?? 0}
              onPick={() => setChoice(f.id)}
            />
          </div>
          {isOpen && <ul className="mt-1 flex flex-col gap-1">{rows(f.id, depth + 1)}</ul>}
        </li>
      );
    });
  }

  const one = pages.length + folders.length === 1;
  const what = one ? (folders.length ? "the folder and everything in it" : "the page") : "them";
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        title={moveTitle(pages, folders)}
        description={`Everyone in the project still sees ${what} — ${one ? "it just changes" : "they just change"} place.`}
        width={460}
      >
        <ul
          data-testid="move-tree"
          className="flex max-h-[50vh] flex-col gap-1 overflow-y-auto p-0.5"
          onKeyDown={(e) => {
            if (e.key !== "Enter" || !(e.target instanceof HTMLInputElement)) return;
            e.preventDefault();
            move();
          }}
        >
          <li className="flex items-center gap-0.5">
            <span aria-hidden className="w-6 shrink-0" />
            <Choice
              name="Project root (no folder)"
              icon={<Home size={13} className="shrink-0 text-ink-2" />}
              checked={choice === ""}
              disabled={here === null}
              note={here === null ? "current" : undefined}
              count={contents.get(null)?.pages ?? 0}
              onPick={() => setChoice("")}
            />
          </li>
          {rows(null, 0)}
        </ul>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={choice === null} onClick={move}>
            Move
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** What a move between projects did, for the notice after it (Undo, Open). */
export interface MovedToProject {
  text: string;
  merges: string[];
  open: { id: string; title: string } | null;
}

/**
 * Pick another project (one the caller may edit) for one page or a
 * selection; comments and drawings go along. `undoable` (migration 013):
 * each page goes by its address, as "Copy or move to…" moves it — onto the
 * page with the same address there, or itself, filed by its address — and
 * the notice after it undoes the lot. Before 013 the page row just changes
 * project, as it always did.
 */
export function MoveToProjectDialog({
  reviews,
  undoable,
  onClose,
  onMoved,
  onError,
}: {
  reviews: PublicReview[];
  undoable: boolean;
  onClose: () => void;
  onMoved: (done?: MovedToProject) => void;
  onError: (m: string) => void;
}) {
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [choice, setChoice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const from = reviews[0]?.project_id;

  useEffect(() => {
    api
      .listProjects()
      .then(({ projects }) => setProjects(projects.filter((p) => p.role !== "view" && p.id !== from)))
      .catch((e) => onError((e as Error).message));
  }, [from, onError]);

  async function move() {
    if (!choice) return;
    setBusy(true);
    const done: (TransferResult & { from: string })[] = [];
    const failed = await forEachPage(
      reviews.map((r) => r.id),
      async (id) => {
        if (!undoable) return api.patchReview(id, { project_id: choice });
        done.push({ ...(await transferApi.run(id, { project: choice }, "move", { includeDev: false, confirm: false })), from: reviews.find((r) => r.id === id)?.title ?? "" });
      },
      "move",
    );
    if (failed) onError(failed);
    // even a partial failure moved something: close and let the reload show where everything is now
    if (failed && reviews.length === 1) {
      setBusy(false);
      return;
    }
    onClose();
    const name = projects?.find((p) => p.id === choice)?.name ?? "the other project";
    onMoved(
      done.length
        ? { text: done.length === 1 ? transferSentence(done[0], done[0].from) : `Moved ${done.length} pages to ${name}.`, merges: done.map((r) => r.merge.id), open: done.length === 1 ? { id: done[0].page.id, title: done[0].page.title } : null }
        : undefined,
    );
  }

  const one = reviews.length === 1;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        title={moveTitle(reviews, [])}
        description={
          undoable
            ? `${one ? "The page goes" : "Each page goes"} to the page with the same address there, or is filed by its address — with all comments and drawings. You can undo it afterwards.`
            : one
              ? "The page, its comments and drawings move together. Members of the other project will see it there."
              : "The pages, their comments and drawings move together. Members of the other project will see them there."
        }
        width={420}
      >
        {projects === null ? (
          <div className="h-10 animate-pulse rounded-lg bg-hover" />
        ) : projects.length === 0 ? (
          <p className="text-[13px] text-ink-2">You don&apos;t have edit access to any other project yet.</p>
        ) : (
          <ul className="flex max-h-[50vh] flex-col gap-1 overflow-y-auto p-0.5">
            {projects.map((p) => (
              <li key={p.id} className="flex">
                <Choice name={p.name} checked={choice === p.id} count={p.review_count} onPick={() => setChoice(p.id)} />
              </li>
            ))}
          </ul>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!choice || busy} onClick={move}>
            {busy ? "Moving…" : "Move"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
