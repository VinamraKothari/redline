"use client";

import { memo, useEffect, useRef, useState, type DragEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Check, Folder as FolderIcon, FolderOpen, MoreHorizontal, Pencil, Trash2 } from "lucide-react";
import { ContextMenu, IconButton, Input, Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/primitives";
import { api } from "@/lib/api";
import { FOLDER_NAME_MAX, contentsLabel, type Contents } from "@/lib/folders";
import type { Folder, OpenThreadCount } from "@/lib/types";
import { cn, timeAgo } from "@/lib/util";
import { useTileDropTarget, type TileDrag } from "./dnd";
import { folderKey, isMenuKey, modifiersOf, pointUnder, type Modifiers, type Point } from "./selection";
import { ThreadBadges } from "./ThreadBadges";

/**
 * A folder of a project, shown among the page tiles: a mosaic of previews
 * from the pages inside (its own first, then its subfolders'), the badges
 * summed over everything inside at any depth, and what sits directly in it
 * ("2 folders · 3 pages"). It behaves like a page card: a click selects it, a
 * double-click on the preview or the name opens it (a tap, on a touch screen),
 * editors drag it — with the rest of the selection — onto another folder or
 * a breadcrumb, and pages and folders can be dropped on it. Rename, move and
 * delete are in the ⋯ menu and on a right-click. Memoised like PageTile.
 */
export const FolderTile = memo(function FolderTile({
  folder,
  contents,
  counts,
  thumbs,
  hasPages,
  updatedAt,
  canEdit,
  canMoveToFolder,
  selected,
  dragging,
  canDrop,
  onPick,
  onMenu,
  onDragStart,
  onDropItems,
  onRequestMove,
  onRequestDelete,
  onChanged,
  onError,
}: {
  folder: Folder;
  /** what sits directly in it */
  contents: Contents | undefined;
  /** unresolved threads of every page inside, at any depth */
  counts: OpenThreadCount | undefined;
  /** previews for the mosaic (see lib/folders#previewPick) */
  thumbs: string[];
  /** is there any page inside, at any depth? */
  hasPages: boolean;
  /** the latest change to the folder or anything in it */
  updatedAt: string;
  canEdit: boolean;
  canMoveToFolder: boolean;
  selected: boolean;
  /** this card is on its way somewhere (alone or with the selection) */
  dragging: boolean;
  /** may what is being dragged right now go in here? (not when it is this folder) */
  canDrop: boolean;
  onPick: (key: string, mods: Modifiers) => void;
  /** a right-click (or Shift+F10): true when the project page shows its menu for the whole selection instead */
  onMenu: (key: string, at: Point) => boolean;
  onDragStart: (e: DragEvent<HTMLElement>, key: string) => void;
  onDropItems: (drag: TileDrag, folderId: string) => void;
  onRequestMove: (key: string) => void;
  onRequestDelete: (folderId: string) => void;
  onChanged: () => void;
  onError: (msg: string) => void;
}) {
  const router = useRouter();
  const key = folderKey(folder.id);
  const [renaming, setRenaming] = useState(false);
  // The menu keeps its focus trap until its exit animation ends and then hands
  // focus back to the ⋯ trigger — too late for the input's autoFocus. When
  // "Rename" was picked, the input gets the focus at that moment instead.
  const keepFocusForRename = useRef(false);
  const renameInput = useRef<HTMLInputElement>(null);
  // …and when the rename ends from the keyboard (Enter, Esc) focus goes back to that trigger once the input is gone
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (renaming || !returnFocus.current) return;
    returnFocus.current = false;
    menuTrigger.current?.focus();
  }, [renaming]);
  const [name, setName] = useState(folder.name);
  const [menuAt, setMenuAt] = useState<Point | null>(null);
  // as on a page card: a tap on the preview opens, since a double-tap is unreliable on touch screens
  const pressedWith = useRef<string>("mouse");
  const { over, props: dropProps } = useTileDropTarget((drag) => onDropItems(drag, folder.id), canEdit && canDrop);
  const href = `/p/${folder.project_id}/f/${folder.id}`;
  const empty = !contents || (contents.folders === 0 && contents.pages === 0);

  async function rename(e: React.FormEvent) {
    e.preventDefault();
    const n = name.trim();
    setRenaming(false);
    if (!n || n === folder.name) return;
    try {
      await api.renameFolder(folder.project_id, folder.id, n);
      onChanged();
    } catch (err) {
      onError((err as Error).message);
    }
  }

  function openMenu(at: Point) {
    if (!onMenu(key, at)) setMenuAt(at);
  }

  // shared by the ⋯ menu and the right-click menu; a viewer's right-click offers only Open
  const items = (
    <>
      <MenuItem asChild>
        <Link href={href}>
          <FolderOpen size={13} /> Open
        </Link>
      </MenuItem>
      {canEdit && (
        <>
          <MenuItem
            onSelect={() => {
              setName(folder.name);
              keepFocusForRename.current = true;
              setRenaming(true);
            }}
          >
            <Pencil size={13} /> Rename
          </MenuItem>
          {canMoveToFolder && (
            <MenuItem onSelect={() => onRequestMove(key)}>
              <FolderIcon size={13} /> Move to folder…
            </MenuItem>
          )}
          <MenuSeparator />
          <MenuItem danger onSelect={() => onRequestDelete(folder.id)}>
            <Trash2 size={13} /> Delete folder…
          </MenuItem>
        </>
      )}
    </>
  );
  const focusRenameOnClose = (e: Event) => {
    if (!keepFocusForRename.current) return;
    keepFocusForRename.current = false;
    e.preventDefault();
    renameInput.current?.focus();
    renameInput.current?.select();
  };

  return (
    // aria-selected on the plain list item, as on a page card (see PageTile)
    // eslint-disable-next-line jsx-a11y/role-supports-aria-props
    <li
      {...dropProps}
      data-testid="folder-tile"
      data-tile="folder"
      data-folder-id={folder.id}
      data-drop-over={over || undefined}
      aria-selected={selected}
      draggable={canEdit || undefined}
      onDragStart={(e) => {
        if (!canEdit) return;
        onDragStart(e, key);
      }}
      // React lets events from this card's menus (portals) bubble here; only the card itself counts
      onClick={(e) => {
        if (!e.currentTarget.contains(e.target as Node)) return;
        if ((e.target as Element).closest("a, button, input, form")) return;
        onPick(key, modifiersOf(e));
      }}
      onContextMenu={(e) => {
        if (!e.currentTarget.contains(e.target as Node)) return;
        if ((e.target as Element).closest("input")) return;
        e.preventDefault();
        e.stopPropagation();
        openMenu(e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : pointUnder(e.target as Element));
      }}
      onKeyDown={(e) => {
        if (!e.currentTarget.contains(e.target as Node)) return;
        if (!isMenuKey(e) || (e.target as Element).closest("input")) return;
        e.preventDefault();
        openMenu(pointUnder(e.target as Element));
      }}
      className={cn(
        "group relative flex select-none flex-col overflow-hidden rounded-xl bg-panel transition-[box-shadow,opacity]",
        // one ring at a time, all box-shadows like the hairline they replace: the drop target's, else the selection's
        over
          ? "shadow-[0_0_0_2px_var(--blue)]"
          : selected
            ? "shadow-[0_0_0_2px_var(--blue)] hover:shadow-[0_0_0_2px_var(--blue),var(--shadow-pop)]"
            : "hairline hover:shadow-pop",
        canEdit && "cursor-grab active:cursor-grabbing",
        dragging && "opacity-50",
      )}
    >
      {/* not a link: a click selects the folder, a double-click opens it (a tap, on a touch screen); the name below is the link */}
      <div
        className="relative aspect-[16/10] w-full overflow-hidden bg-hover"
        title="Click to select · double-click to open"
        onPointerDown={(e) => {
          pressedWith.current = e.pointerType;
        }}
        onClick={(e) => {
          if (pressedWith.current !== "touch") return;
          e.stopPropagation();
          router.push(href);
        }}
        onDoubleClick={(e) => {
          if (e.ctrlKey || e.metaKey || e.shiftKey) return;
          router.push(href);
        }}
        onAuxClick={(e) => {
          if (e.button === 1) window.open(href, "_blank", "noopener");
        }}
      >
        <Mosaic urls={thumbs} empty={empty} hasPages={hasPages} hidePlaceholder={over} />
        {selected && (
          <span data-testid="tile-check" className="absolute left-2 top-2 flex h-[18px] w-[18px] items-center justify-center rounded-full bg-blue text-white shadow-[0_0_0_2px_var(--panel)]">
            <Check size={12} strokeWidth={3} aria-hidden />
            <span className="sr-only">Selected</span>
          </span>
        )}
        <ThreadBadges counts={counts} className="absolute right-2 top-2" />
        {over && (
          // a tint over the previews, with a chip that stays legible on top of them
          <div className="absolute inset-0 flex items-center justify-center bg-blue-soft">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-panel px-2.5 py-1 text-[11.5px] font-medium text-blue shadow-pop">
              <FolderOpen size={13} /> Move here
            </span>
          </div>
        )}
      </div>
      <div className="flex items-start gap-2 px-3 py-2.5">
        {renaming ? (
          <form
            onSubmit={(e) => {
              returnFocus.current = true;
              rename(e);
            }}
            className="min-w-0 flex-1"
          >
            <Input
              ref={renameInput}
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              onBlur={rename}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  setName(folder.name);
                  returnFocus.current = true;
                  setRenaming(false);
                }
              }}
              maxLength={FOLDER_NAME_MAX}
              aria-label="Folder name"
              className="h-7 text-[13px]"
            />
          </form>
        ) : (
          <Link href={href} className="min-w-0 flex-1" draggable={false}>
            <div className="flex items-center gap-1.5 text-[13px] font-medium text-ink">
              <FolderIcon size={13} className="shrink-0 text-ink-2" />
              <span className="truncate">{folder.name}</span>
            </div>
            <div className="truncate text-[11.5px] text-ink-3">
              {contentsLabel(contents)} · updated {timeAgo(updatedAt)}
            </div>
          </Link>
        )}
        {canEdit && (
          <Menu>
            <MenuTrigger asChild>
              <IconButton ref={menuTrigger} size="sm" aria-label={`Options for folder ${folder.name}`} className="opacity-60 group-hover:opacity-100 data-[state=open]:opacity-100">
                <MoreHorizontal size={14} />
              </IconButton>
            </MenuTrigger>
            <MenuContent align="end" onCloseAutoFocus={focusRenameOnClose}>
              {items}
            </MenuContent>
          </Menu>
        )}
      </div>
      <ContextMenu at={menuAt} onClose={() => setMenuAt(null)} label={`Actions for folder ${folder.name}`} onCloseAutoFocus={focusRenameOnClose}>
        {items}
      </ContextMenu>
    </li>
  );
});

/**
 * Previews of the pages inside, in the style of the project cards: one fills
 * the frame, two sit side by side, three or more make a small grid.
 */
function Mosaic({ urls, empty, hasPages, hidePlaceholder }: { urls: string[]; empty: boolean; hasPages: boolean; hidePlaceholder: boolean }) {
  if (!urls.length) {
    return (
      <div className={cn("flex h-full w-full flex-col items-center justify-center gap-1.5 text-ink-3", hidePlaceholder && "invisible")}>
        <FolderIcon size={18} />
        <span className="text-[11px]">{empty ? "Empty folder" : hasPages ? "Previews appear once pages are opened" : "No pages inside yet"}</span>
      </div>
    );
  }
  const shown = urls.slice(0, 4);
  return (
    <div className={cn("grid h-full w-full gap-1 p-1", shown.length === 1 ? "grid-cols-1" : "grid-cols-2", shown.length >= 3 && "grid-rows-2")}>
      {shown.map((u, i) => (
        // eslint-disable-next-line @next/next/no-img-element
        <img key={i} src={u} alt="" loading="lazy" draggable={false} className={cn("h-full w-full min-h-0 min-w-0 rounded-md object-cover object-top", shown.length === 3 && i === 0 && "row-span-2")} />
      ))}
    </div>
  );
}
