import type { DbAdapter } from "./db/adapter";
import type { Folder, OpenThreadCount } from "./types";

/** Longest folder name the API accepts. */
export const FOLDER_NAME_MAX = 60;

/** A folder's name as typed, trimmed and bounded; null when unusable. */
export function folderName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const n = raw.trim().slice(0, FOLDER_NAME_MAX);
  return n || null;
}

/** What the API answers when a move would make the tree a loop. */
export const INSIDE_ITSELF = "A folder can't go inside itself or one of its own folders.";
/** A Supabase database without migration 011 asked for a folder inside a folder. */
export const NESTED_NOT_SET_UP = "Nested folders are not set up yet — run migration 011 first.";

/**
 * A folder write the storage refused for a reason the caller can act on: a
 * loop (the local store's check, or the migration-011 trigger when two moves
 * cross), or a database without migration 011. The folder routes answer it
 * with `status` instead of a 500. Told apart by `name`, not `instanceof`, so
 * it survives being bundled into several routes.
 */
export class FolderWriteError extends Error {
  name = "FolderWriteError";
  constructor(
    message: string,
    public status: 400 | 409,
  ) {
    super(message);
  }
}
export const isFolderWriteError = (e: unknown): e is FolderWriteError => e instanceof Error && e.name === "FolderWriteError" && "status" in e;

/**
 * Exactly what a "Delete everything inside" was checked against: the pages
 * the caller may delete (they were counted and their creators checked), the
 * folders by depth, deepest first, and where anything that turns up inside
 * meanwhile goes instead of being deleted (the deleted folder's parent).
 */
export interface DeepDeleteScope {
  levels: string[][];
  pages: string[];
  parent: string | null;
}

/**
 * The folder `folderId` of project `projectId`, or null when it doesn't exist
 * or belongs to another project — the one check every folder route and every
 * "put this page in that folder" needs.
 */
export async function folderInProject(d: DbAdapter, projectId: string, folderId: string): Promise<Folder | null> {
  const f = await d.getFolder(folderId);
  return f && f.project_id === projectId ? f : null;
}

/**
 * Why `folderId` can't take a page (or a folder) of `projectId`: it belongs
 * to another project, or there is no such folder. Null when it's fine.
 */
export async function folderRefusal(d: DbAdapter, projectId: string, folderId: string): Promise<string | null> {
  const f = await d.getFolder(folderId);
  if (!f) return "That folder doesn't exist in this project.";
  if (f.project_id !== projectId) return "That folder is in another project.";
  return null;
}

/* ─── The tree: pure functions over one project's folder list ─────────────── */

/** The fields the tree needs, so tests and the client can pass plain objects. */
export type TreeFolder = Pick<Folder, "id" | "name" | "position" | "created_at"> & { parent_id?: string | null };

export interface FolderTree<F extends TreeFolder = Folder> {
  byId: Map<string, F>;
  /** each parent's folders in display order (position, then age); the key null is the top level */
  children: Map<string | null, F[]>;
  /** where each folder hangs in this tree (null = top level) — see buildTree for when that differs from parent_id */
  parentOf: Map<string, string | null>;
}

const byPosition = (a: TreeFolder, b: TreeFolder) => a.position - b.position || a.created_at.localeCompare(b.created_at);

/**
 * Indexes a project's folders. A folder whose parent isn't in the list, or
 * that a broken chain would hide (a loop the database trigger should never
 * let through), is shown at the top level rather than lost.
 */
export function buildTree<F extends TreeFolder>(folders: readonly F[]): FolderTree<F> {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const parentOf = new Map<string, string | null>();
  for (const f of folders) {
    const p = f.parent_id ?? null;
    parentOf.set(f.id, p && p !== f.id && byId.has(p) ? p : null);
  }
  const group = () => {
    const children = new Map<string | null, F[]>();
    for (const f of folders) {
      const p = parentOf.get(f.id) ?? null;
      const list = children.get(p);
      if (list) list.push(f);
      else children.set(p, [f]);
    }
    return children;
  };
  let children = group();
  // everything must be reachable from the top; whatever isn't sits in a loop
  const seen = new Set<string>();
  const queue: (string | null)[] = [null];
  while (queue.length) {
    for (const c of children.get(queue.shift()!) ?? []) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      queue.push(c.id);
    }
  }
  if (seen.size < folders.length) {
    for (const f of folders) if (!seen.has(f.id)) parentOf.set(f.id, null);
    children = group();
  }
  for (const list of children.values()) list.sort(byPosition);
  return { byId, children, parentOf };
}

/** The folders from the top of the project down to `id`, inclusive; empty when `id` isn't in the tree. */
export function folderPath<F extends TreeFolder>(tree: FolderTree<F>, id: string | null): F[] {
  const path: F[] = [];
  let at = id;
  while (at && tree.byId.has(at) && path.length <= tree.byId.size) {
    path.unshift(tree.byId.get(at)!);
    at = tree.parentOf.get(at) ?? null;
  }
  return path;
}

/** "Shop / Checkout" — how the Agent API names a page's place; null at the project root. */
export function folderPathLabel(tree: FolderTree<TreeFolder>, id: string | null | undefined): string | null {
  const path = folderPath(tree, id ?? null);
  return path.length ? path.map((f) => f.name).join(" / ") : null;
}

/** Every folder inside `id`, at any depth, breadth-first (not `id` itself). */
export function descendantIds(tree: FolderTree<TreeFolder>, id: string): string[] {
  const out: string[] = [];
  const queue = [id];
  while (queue.length) {
    for (const c of tree.children.get(queue.shift()!) ?? []) {
      out.push(c.id);
      queue.push(c.id);
    }
  }
  return out;
}

/** `id` and everything inside it. */
export function subtreeIds(tree: FolderTree<TreeFolder>, id: string): string[] {
  return [id, ...descendantIds(tree, id)];
}

/**
 * Why folder `id` can't move into `target` (null = the top level): it would
 * sit inside itself or one of its own folders. Null when the move is fine.
 */
export function moveRefusal(tree: FolderTree<TreeFolder>, id: string, target: string | null): string | null {
  if (target === null) return null;
  if (target === id || descendantIds(tree, id).includes(target)) return INSIDE_ITSELF;
  return null;
}

/** Where a page of this project sits in the tree: its folder, or null at the root (also for a folder that is gone). */
export function placeOf(tree: FolderTree<TreeFolder>, folderId: string | null | undefined): string | null {
  return folderId && tree.byId.has(folderId) ? folderId : null;
}

/** The position a folder gets when it is added to (or moved into) `parent`: after the folders already there. */
export function nextPosition(tree: FolderTree<TreeFolder>, parent: string | null, except?: string): number {
  const siblings = (tree.children.get(parent) ?? []).filter((f) => f.id !== except);
  return siblings.length ? Math.max(...siblings.map((f) => f.position)) + 1 : 0;
}

export interface Contents {
  folders: number;
  pages: number;
}

/** What sits directly in each folder (and, under the key null, at the root). */
export function directContents(tree: FolderTree<TreeFolder>, pages: readonly { folder_id?: string | null }[]): Map<string | null, Contents> {
  const out = new Map<string | null, Contents>();
  const at = (k: string | null) => {
    let c = out.get(k);
    if (!c) out.set(k, (c = { folders: 0, pages: 0 }));
    return c;
  };
  at(null);
  for (const f of tree.byId.values()) at(f.id);
  for (const [parent, list] of tree.children) at(parent).folders += list.length;
  for (const p of pages) at(placeOf(tree, p.folder_id)).pages++;
  return out;
}

/** "2 folders · 3 pages", "1 page", "3 folders", "Empty" — a folder card's caption, file-manager style. */
export function contentsLabel(c: Contents | undefined): string {
  const parts: string[] = [];
  if (c?.folders) parts.push(`${c.folders} folder${c.folders === 1 ? "" : "s"}`);
  if (c?.pages) parts.push(`${c.pages} page${c.pages === 1 ? "" : "s"}`);
  return parts.join(" · ") || "Empty";
}

/**
 * A value per folder that covers the folder and everything inside it: `own`
 * gives what sits directly in a folder, `add` folds a child's total into its
 * parent's. Each folder is visited once, deepest first.
 */
export function foldSubtrees<T>(tree: FolderTree<TreeFolder>, own: (folderId: string) => T, add: (into: T, child: T) => T): Record<string, T> {
  const out: Record<string, T> = {};
  // breadth-first from the top, then walked backwards: every child is final before its parent takes it in
  const order: string[] = [];
  const queue: (string | null)[] = [null];
  while (queue.length) {
    for (const c of tree.children.get(queue.shift()!) ?? []) {
      order.push(c.id);
      queue.push(c.id);
    }
  }
  for (const id of order) out[id] = own(id);
  for (let i = order.length - 1; i >= 0; i--) {
    const parent = tree.parentOf.get(order[i]) ?? null;
    if (parent) out[parent] = add(out[parent], out[order[i]]);
  }
  return out;
}

/**
 * Unresolved threads per folder, counting every page in the folder and in all
 * its subfolders — what a folder card's badges show.
 */
export function subtreeOpenThreads(
  tree: FolderTree<TreeFolder>,
  pages: readonly { id: string; folder_id?: string | null }[],
  counts: Readonly<Record<string, OpenThreadCount | undefined>>,
): Record<string, OpenThreadCount> {
  const direct: Record<string, OpenThreadCount> = {};
  for (const p of pages) {
    const at = placeOf(tree, p.folder_id);
    const c = counts[p.id];
    if (!at || !c) continue;
    const n = (direct[at] ??= { open: 0, dev: 0 });
    n.open += c.open;
    n.dev += c.dev;
  }
  return foldSubtrees(
    tree,
    (id) => ({ open: direct[id]?.open ?? 0, dev: direct[id]?.dev ?? 0 }),
    (a, b) => ({ open: a.open + b.open, dev: a.dev + b.dev }),
  );
}

/**
 * The previews a folder card shows: its own pages first, in the order given,
 * then pages from its subfolders, breadth-first — so a folder that holds only
 * folders still gets a picture. `preview` returns a page's image, if it has one.
 */
export function previewPick<P>(tree: FolderTree<TreeFolder>, id: string, pagesIn: (folderId: string) => readonly P[], preview: (p: P) => string | null | undefined, limit = 4): string[] {
  const out: string[] = [];
  const queue = [id];
  while (queue.length && out.length < limit) {
    const at = queue.shift()!;
    for (const p of pagesIn(at)) {
      const url = preview(p);
      if (url) out.push(url);
      if (out.length >= limit) return out;
    }
    for (const c of tree.children.get(at) ?? []) queue.push(c.id);
  }
  return out;
}

/**
 * Deleting folder `id` but keeping what is inside: its subfolders move up to
 * its parent, after the folders already there, in their current order.
 */
export function reparentPlan(tree: FolderTree<TreeFolder>, id: string): { parent: string | null; folders: { id: string; position: number }[] } {
  const parent = tree.parentOf.get(id) ?? null;
  const start = nextPosition(tree, parent, id);
  return { parent, folders: (tree.children.get(id) ?? []).map((f, i) => ({ id: f.id, position: start + i })) };
}

/** Folder `id` and everything inside it, one list per depth, deepest first — the order a deep delete removes them in. */
export function deletionLevels(tree: FolderTree<TreeFolder>, id: string): string[][] {
  const levels: string[][] = [];
  let level = [id];
  while (level.length) {
    levels.unshift(level);
    level = level.flatMap((f) => (tree.children.get(f) ?? []).map((c) => c.id));
  }
  return levels;
}
