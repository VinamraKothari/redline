"use client";

import { useState, type DragEvent } from "react";

/**
 * Native HTML5 drag and drop of page and folder tiles into folders. A dragged
 * tile puts the ids it carries under these custom types — JSON arrays, since
 * dragging one tile of a selection takes the whole selection along, pages and
 * folders alike — so drop targets, and the project page's "drop an .html file
 * anywhere" handler, can tell a tile from a file.
 */
export const REVIEW_DRAG_TYPE = "text/redline-review";
export const FOLDER_DRAG_TYPE = "text/redline-folder";

/** What a drag carries: page ids and folder ids (either may be empty). */
export interface TileDrag {
  pages: string[];
  folders: string[];
}

/** Is this drag a page or folder tile (as opposed to a file, a link or an image)? Safe during dragover, where the data itself is sealed. */
export function hasTileDrag(dt: DataTransfer | null): boolean {
  if (!dt) return false;
  const types = Array.from(dt.types);
  return types.includes(REVIEW_DRAG_TYPE) || types.includes(FOLDER_DRAG_TYPE);
}

/** Puts the dragged tiles on a drag. */
export function setTileDrag(dt: DataTransfer, drag: TileDrag) {
  if (drag.pages.length) dt.setData(REVIEW_DRAG_TYPE, JSON.stringify(drag.pages));
  if (drag.folders.length) dt.setData(FOLDER_DRAG_TYPE, JSON.stringify(drag.folders));
  dt.effectAllowed = "move";
}

/** The ids under one type. A bare id (what a single page tile carried before multi-drag) still counts as one. */
function idsOf(raw: string): string[] {
  if (!raw) return [];
  if (!raw.startsWith("[")) return [raw];
  try {
    const ids: unknown = JSON.parse(raw);
    return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
  } catch {
    return [];
  }
}

/** The pages and folders on a drop. */
export function readTileDrag(dt: DataTransfer): TileDrag {
  return { pages: idsOf(dt.getData(REVIEW_DRAG_TYPE)), folders: idsOf(dt.getData(FOLDER_DRAG_TYPE)) };
}

/**
 * Makes an element accept dropped tiles: `over` is true while a tile hovers
 * it (for the highlight), `props` go on the element. Leaving for a child
 * element is not leaving, so the highlight doesn't flicker. A target that
 * isn't `enabled` — say, the folder being dragged — doesn't take the drag at
 * all, so the browser shows "no drop" and nothing happens.
 */
export function useTileDropTarget(onDrop: (drag: TileDrag) => void, enabled = true) {
  const [over, setOver] = useState(false);
  const props = enabled
    ? {
        onDragOver: (e: DragEvent<HTMLElement>) => {
          if (!hasTileDrag(e.dataTransfer)) return;
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = "move";
          setOver(true);
        },
        onDragLeave: (e: DragEvent<HTMLElement>) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          setOver(false);
        },
        onDrop: (e: DragEvent<HTMLElement>) => {
          if (!hasTileDrag(e.dataTransfer)) return;
          e.preventDefault();
          e.stopPropagation();
          setOver(false);
          const drag = readTileDrag(e.dataTransfer);
          if (drag.pages.length || drag.folders.length) onDrop(drag);
        },
      }
    : {};
  return { over: enabled && over, props };
}
