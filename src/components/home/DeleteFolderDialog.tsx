"use client";

import { useEffect, useState } from "react";
import { Button, Dialog, DialogContent } from "@/components/ui/primitives";
import { api, type FolderSummary } from "@/lib/api";
import type { Contents } from "@/lib/folders";
import type { PublicReview } from "@/lib/review";
import type { Folder } from "@/lib/types";
import { cn } from "@/lib/util";
import { itemsLabel } from "./selection";

export type FolderContentsChoice = "move" | "delete";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "a, b and c" */
function listOf(parts: string[]): string {
  return parts.length <= 1 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** What is inside, at any depth: "3 subfolders and 12 pages with 41 comments". */
function inside(total: FolderSummary["counts"]): string {
  const pages = total.pages ? `${plural(total.pages, "page")}${total.comments ? ` with ${plural(total.comments, "comment")}` : ""}` : "";
  return listOf([total.folders ? plural(total.folders, "subfolder") : "", pages].filter(Boolean));
}

/** What "Delete everything inside" removes, as the button and the option say it: "the folder, 3 subfolders and 12 pages with 41 comments". */
function consequence(folders: number, total: FolderSummary["counts"]): string {
  const what = inside(total);
  const head = folders === 1 ? "the folder" : plural(folders, "folder");
  // "the folder, 3 subfolders and 12 pages…", "the folder and 2 pages…"
  return total.folders && total.pages ? `${head}, ${what}` : what ? `${head} and ${what}` : head;
}

/**
 * Confirms deleting one folder, or a selection with folders in it. When a
 * folder holds anything, the person chooses what happens to it: move it up
 * one level (the default; nothing is lost) or delete everything inside — the
 * subfolders and every page in them with their comments, drawings and copy
 * edits. The second shows exact counts from the server, says so on a red
 * button, and is off (with the reason) for an editor who didn't create every
 * page inside. Pages selected alongside the folders are deleted either way,
 * as far as the caller may delete them. An empty folder just asks.
 */
export function DeleteFolderDialog({
  projectId,
  folders,
  pages,
  selectedPages,
  contents,
  parentName,
  onClose,
  onDelete,
}: {
  projectId: string;
  /** siblings from one view */
  folders: Folder[];
  /** selected pages the caller may delete */
  pages: PublicReview[];
  /** how many pages were selected, deletable or not */
  selectedPages: number;
  /** what sits directly in each folder */
  contents: Map<string | null, Contents>;
  /** where "move up" puts the contents: the parent folder's name, or null for the project root */
  parentName: string | null;
  onClose: () => void;
  /** confirmed: the project page deletes (optimistically) and reports failures */
  onDelete: (choice: FolderContentsChoice) => void;
}) {
  const filled = folders.filter((f) => {
    const c = contents.get(f.id);
    return Boolean(c && (c.folders || c.pages));
  });
  const [choice, setChoice] = useState<FolderContentsChoice>("move");
  // the server's word on what is inside (at any depth) and whether the caller may delete it all
  const [summaries, setSummaries] = useState<FolderSummary[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const filledIds = filled.map((f) => f.id).join(",");
  useEffect(() => {
    if (!filledIds) return;
    let live = true;
    Promise.all(filledIds.split(",").map((fid) => api.folderSummary(projectId, fid)))
      .then((s) => live && setSummaries(s))
      .catch((e) => live && setFailed((e as Error).message));
    return () => {
      live = false;
    };
  }, [projectId, filledIds]);

  const n = pages.length;
  const one = folders.length === 1 && selectedPages === 0;
  const total = (summaries ?? []).reduce((t, s) => ({ folders: t.folders + s.counts.folders, pages: t.pages + s.counts.pages, comments: t.comments + s.counts.comments }), { folders: 0, pages: 0, comments: 0 });
  const refusal = summaries?.find((s) => !s.canDeleteContents)?.reason ?? null;
  const canDeep = Boolean(summaries) && !refusal;
  const deep = choice === "delete" && canDeep && filled.length > 0;

  // what moves up when the contents are kept: the direct contents of the folders being deleted
  const direct = filled.reduce((t, f) => ({ folders: t.folders + (contents.get(f.id)?.folders ?? 0), pages: t.pages + (contents.get(f.id)?.pages ?? 0) }), { folders: 0, pages: 0 });
  const moving = direct.folders + direct.pages === 1 ? (direct.pages ? "The page" : "The folder") : `The ${itemsLabel(direct.folders, direct.pages, true)}`;
  const where = parentName ? `up to “${parentName}”` : "back to the project";
  const its = filled.length === 1 ? "its" : "their";

  const title = one
    ? filled.length
      ? `Delete the folder “${folders[0].name}”?`
      : `Delete the empty folder “${folders[0].name}”?`
    : `Delete ${itemsLabel(folders.length, n, true)}?`;
  // the pages selected alongside the folders get a sentence of their own: they go under either choice
  const selected = n === 1 ? "1 selected page" : `${n} selected pages`;
  const partial = n < selectedPages ? `${n} of ${selectedPages} selected pages can be deleted (you didn't create the others).` : "";
  const pagesGo = n
    ? `${n === 1 ? "The selected page is" : `The ${n} selected pages are`} deleted with all ${n === 1 ? "its" : "their"} comments${filled.length ? ", whichever you choose below" : ""}. This can't be undone.`
    : "";
  const description = [partial, pagesGo].filter(Boolean).join(" ") || (one && !filled.length ? "Nothing else changes." : undefined);

  const label = deep
    ? n
      ? `Delete ${folders.length === 1 ? "the folder" : plural(folders.length, "folder")} (${inside(total)} inside) and ${selected}`
      : `Delete ${consequence(folders.length, total)}`
    : one
      ? "Delete folder"
      : n
        ? `Delete ${folders.length === 1 ? "the folder" : plural(folders.length, "folder")} and ${selected}`
        : `Delete ${plural(folders.length, "folder")}`;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent title={title} description={description} width={460}>
        {filled.length > 0 && (
          <div role="radiogroup" aria-label={`What happens to what's inside`} className="mt-1 flex flex-col gap-1.5">
            <Option
              checked={choice === "move"}
              onPick={() => setChoice("move")}
              label={`Move ${its} contents ${parentName ? `up to “${parentName}”` : "up to the project"}`}
              detail={`${moving} inside move${direct.folders + direct.pages === 1 ? "s" : ""} ${where} — nothing is deleted.`}
            />
            <Option
              danger
              checked={choice === "delete" && canDeep}
              disabled={!canDeep}
              onPick={() => setChoice("delete")}
              label="Delete everything inside"
              detail={
                failed
                  ? failed
                  : !summaries
                    ? "Counting what's inside…"
                    : refusal
                      ? refusal
                      : `${capitalize(consequence(filled.length, total))} — with their drawings, copy edits and previews. This can't be undone.`
              }
            />
          </div>
        )}
        <div className="mt-4 flex items-center justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant={deep || n > 0 ? "danger" : "primary"}
            // the destructive label is a sentence: it wraps beside Cancel instead of running off the dialog
            className={cn(deep && "min-h-8 min-w-0 !h-auto !whitespace-normal !py-1.5 text-left")}
            disabled={folders.length === 0}
            onClick={() => {
              onDelete(deep ? "delete" : "move");
              onClose();
            }}
          >
            {label}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function Option({ checked, disabled, danger, label, detail, onPick }: { checked: boolean; disabled?: boolean; danger?: boolean; label: string; detail: string; onPick: () => void }) {
  return (
    <label
      className={cn(
        "flex items-start gap-2.5 rounded-lg px-3 py-2.5",
        disabled ? "cursor-default" : "cursor-pointer hover:bg-hover",
        // the ring stands in for the hairline (both are box-shadows); red for the choice that deletes
        checked ? (danger ? "bg-red-soft shadow-[0_0_0_2px_var(--red)] hover:bg-red-soft" : "shadow-[0_0_0_2px_var(--blue)]") : "hairline",
      )}
    >
      <input type="radio" name="folder-contents" checked={checked} disabled={disabled} onChange={onPick} className={cn("mt-[3px] shrink-0", danger ? "accent-[var(--red)]" : "accent-[var(--blue)]")} />
      <span className="min-w-0">
        <span className={cn("block text-[13px] font-medium", disabled ? "text-ink-3" : danger ? "text-red-ink" : "text-ink")}>{label}</span>
        <span className="mt-0.5 block text-[12px] text-ink-2">{detail}</span>
      </span>
    </label>
  );
}
