"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type PointerEvent as ReactPointerEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AppWindow, ArrowRight, ChevronLeft, CornerUpLeft, FileCode2, Folder as FolderIcon, FolderInput, FolderPlus, Merge, Monitor, MoreHorizontal, Pencil, Smartphone, SquareDashedMousePointer, Tablet, Trash2, Users, X } from "lucide-react";
import { api, mergeApi } from "@/lib/api";
import { announceMerge } from "@/lib/realtime";
import { noteOpenedExisting } from "@/lib/pages/opened";
import { isState } from "@/lib/pages/kind";
import type { PagesSupport } from "@/lib/db/adapter";
import {
  FOLDER_NAME_MAX,
  buildTree,
  contentsLabel,
  directContents,
  folderPath,
  foldSubtrees,
  moveRefusal,
  nextPosition,
  placeOf,
  previewPick,
  subtreeIds,
  subtreeOpenThreads,
  type Contents,
  type FolderTree,
} from "@/lib/folders";
import type { PublicReview } from "@/lib/review";
import { VIEWPORTS, type Folder, type OpenThreadCount, type Project, type ProjectInvite, type ProjectMember, type Role } from "@/lib/types";
import { cn, normalizeUrl } from "@/lib/util";
import { Logo } from "@/components/Logo";
import { Button, ContextMenu, IconButton, Input, Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger, Tip, TooltipProvider } from "@/components/ui/primitives";
import { AccountMenu, useMe } from "./AccountMenu";
import { DeleteFolderDialog, type FolderContentsChoice } from "./DeleteFolderDialog";
import { hasTileDrag, setTileDrag, useTileDropTarget, type TileDrag } from "./dnd";
import { FolderTile } from "./FolderTile";
import { MembersDialog } from "./MembersDialog";
import { MoveToFolderDialog, MoveToProjectDialog } from "./MoveDialog";
import { PageTile } from "./PageTile";
import { AutoPagesSwitch } from "./AutoPagesSwitch";
import { MakeTabDialog, StatesNotice, type AdoptedPage } from "./States";
import { BottomDock, DeletePagesDialog, DragStack, SelectionBar, type StatesChoice } from "./SelectionBar";
import { MergeDialog, MergeDone, MovedAwayDialog, type MergeOutcome } from "./MergeDialog";
import { BroughtInDialog, TransferDialog, TransferDone, transferSentence, undoneSentence } from "./TransferDialog";
import { MERGED_ELSEWHERE, MERGED_GONE, MOVED_ELSEWHERE } from "@/lib/pages/merged";
import { bandSelect, clickSelect, folderKey, folderOfKey, forEachItem, forEachPage, intersects, itemsLabel, sameSet, type Box, type Modifiers, type Point } from "./selection";

/** An open rubber band, kept in a ref: pointer moves and the auto-scroll loop update it without a render each. */
interface Band {
  pointerId: number;
  /** where it started, in the scroll container's content coordinates (so it stays put while the page scrolls) */
  x0: number;
  y0: number;
  /** the pointer now, in viewport coordinates */
  clientX: number;
  clientY: number;
  /** the selection when the band started; Ctrl/Cmd toggles the hits within it */
  base: ReadonlySet<string>;
  toggle: boolean;
  /** past the 4px that tell a drag from a click */
  moved: boolean;
  raf: number;
}

/** Pointer-downs here never start a rubber band (and right-clicks here keep the browser's menu). */
const NOT_BACKGROUND = "a, button, input, textarea, select, label, [data-tile], [data-no-marquee], [role=dialog], [role=menu]";
/** How close to the top or bottom edge a rubber band starts scrolling the page, and by how much per frame. */
const EDGE = 32;
const SCROLL_STEP = 12;

interface Loaded {
  project: Project & { role: Role };
  features: PagesSupport;
  adopted_states: string[];
  reviews: PublicReview[];
  folders: Folder[];
  counts: Record<string, OpenThreadCount>;
  members: ProjectMember[];
  invites: ProjectInvite[];
  moved_away: number;
  brought_in: number;
}

/** Pages and folders on their way somewhere: a drag, or the "Move to folder…" / delete dialogs. */
interface Items {
  pages: PublicReview[];
  folders: Folder[];
}

/** A trail longer than this many places (the project counts as one) collapses its middle into "…". */
const CRUMBS_SHOWN = 4;

/**
 * The project page. At the root it lists the top-level folders first, then
 * the pages that are in no folder; with `folderId` it shows that folder's
 * subfolders, then its pages (route /p/[id]/f/[fid], at any depth). Pages and
 * folders are created where you stand. `mergeId` (?merge=<page>) opens the
 * merge dialog for that page once the project has loaded; `mergedNote`
 * (?merged=elsewhere|gone|moved) is where a link to a merged page ended up
 * when its comments can't be followed, or to a page moved to a project the
 * visitor isn't in.
 */
export function ProjectHome({ id, folderId, mergeId, mergedNote }: { id: string; folderId?: string; mergeId?: string; mergedNote?: "elsewhere" | "gone" | "moved" }) {
  const router = useRouter();
  const me = useMe();
  const [data, setData] = useState<Loaded | null>(null);
  const [url, setUrl] = useState("");
  const [viewport, setViewport] = useState(1440);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fileDrag, setFileDrag] = useState(false);
  // what is being dragged right now (one card, or the whole selection), by selection key
  const [dragKeys, setDragKeys] = useState<string[] | null>(null);
  const [members, setMembers] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState("");
  const [newFolder, setNewFolder] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  // the frozen page "Make this a tab of…" was asked for
  const [tabbing, setTabbing] = useState<PublicReview | null>(null);
  // the page(s) "Merge…" was asked for, the notice after a merge, and the Moved away list
  const [merging, setMerging] = useState<PublicReview[] | null>(null);
  // opened by ?merge= (the workspace's "2 pages share this address" chip): only the pages at that address
  const [mergingSameAddress, setMergingSameAddress] = useState(false);
  const [mergeDone, setMergeDone] = useState<MergeOutcome | null>(null);
  const [mergedOpen, setMergedOpen] = useState(false);
  // "Copy or move to…" for one page, the notice after a copy or move (with Undo), and the Brought in list
  const [transferring, setTransferring] = useState<PublicReview | null>(null);
  const [transferDone, setTransferDone] = useState<{ text: string; merges: string[]; open: { id: string; title: string } | null } | null>(null);
  const [broughtOpen, setBroughtOpen] = useState(false);
  const [mergedInfo, setMergedInfo] = useState(mergedNote ? { elsewhere: MERGED_ELSEWHERE, gone: MERGED_GONE, moved: MOVED_ELSEWHERE }[mergedNote] : null);
  const fileRef = useRef<HTMLInputElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const dragImage = useRef<HTMLDivElement>(null);
  // Selected tiles by key (see selection#folderKey) — only ever tiles in view: whatever leaves the view (moved, deleted) is pruned below.
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  // the card a Shift-click measures its range from
  const anchor = useRef<string | null>(null);
  const bandRef = useRef<Band | null>(null);
  const [band, setBand] = useState<Box | null>(null);
  const [menu, setMenu] = useState<{ at: Point; kind: "selection" | "background" } | null>(null);
  const [bulk, setBulk] = useState<"project" | "delete" | null>(null);
  // the shared "Move to folder…" dialog and the folder delete dialog: for one card, or the selection
  const [moving, setMoving] = useState<Items | null>(null);
  const [deletingFolders, setDeletingFolders] = useState<Items | null>(null);
  // what went wrong in a bulk action, shown next to the selection bar
  const [notice, setNotice] = useState<string | null>(null);
  // Every load and every local change bumps this; a load that started before
  // a later change is stale when it lands (it would snap a just-moved page back).
  const version = useRef(0);

  // ?merge=<page>: the first load opens the merge dialog for it, and the address loses the parameter so a reload doesn't reopen it
  const askedMerge = useRef(false);
  const droppedNote = useRef(false);
  const reload = useCallback(() => {
    const mine = ++version.current;
    api
      .loadProject(id)
      .then((d) => {
        if (mine !== version.current) return;
        setData(d);
        setName(d.project.name);
        // the note shows once; a reload of the address shouldn't bring it back
        if (mergedNote && !droppedNote.current) {
          droppedNote.current = true;
          router.replace(`/p/${id}`);
        }
        if (!mergeId || askedMerge.current) return;
        askedMerge.current = true;
        const r = d.reviews.find((x) => x.id === mergeId);
        if (r && d.project.role !== "view" && d.features.merge) {
          setMergingSameAddress(true);
          setMerging([r]);
        }
        else setError(r ? "You can't merge pages in this project." : "That page isn't in this project any more.");
        router.replace(`/p/${id}`);
      })
      .catch((e) => setError((e as Error).message));
  }, [id, mergeId, mergedNote, router]);
  useEffect(reload, [reload]);
  // Something on this page failed: say so, and load again — the folder may be gone (deleted in
  // another tab or by someone else), and a fresh load takes you to the nearest folder still there.
  const fail = useCallback(
    (message: string) => {
      setError(message);
      reload();
    },
    [reload],
  );

  const role = data?.project.role ?? "view";
  const canEdit = role !== "view";
  const admin = role === "admin";
  const here = folderId ?? null;
  const canMerge = canEdit && Boolean(data?.features.merge);
  const canTransfer = canEdit && Boolean(data?.features.copy);
  const movedAwayCount = folderId ? 0 : (data?.moved_away ?? 0);
  const broughtInCount = folderId ? 0 : (data?.brought_in ?? 0);

  // the folder tree and everything the cards show about it, worked out once per load or change
  const derived = useMemo(() => {
    // Saved states show on their page's card, not as cards: with their page, wherever their own
    // folder is, and their open threads count on its badges. One whose page isn't here stays a card.
    const all = data?.reviews ?? [];
    const here = new Set(all.map((r) => r.id));
    const statesOf = new Map<string, PublicReview[]>();
    const reviews: PublicReview[] = [];
    for (const r of all) {
      if (isState(r) && here.has(r.parent_review_id!)) statesOf.set(r.parent_review_id!, [...(statesOf.get(r.parent_review_id!) ?? []), r]);
      else reviews.push(r);
    }
    const own = data?.counts ?? {};
    const cardCounts: Record<string, OpenThreadCount> = { ...own };
    for (const [pid, list] of statesOf) {
      const c = list.reduce((sum, st) => ({ open: sum.open + (own[st.id]?.open ?? 0), dev: sum.dev + (own[st.id]?.dev ?? 0) }), { open: own[pid]?.open ?? 0, dev: own[pid]?.dev ?? 0 });
      if (c.open || c.dev) cardCounts[pid] = c;
    }
    const tree = buildTree(data?.folders ?? []);
    const pagesIn = new Map<string | null, PublicReview[]>();
    for (const r of reviews) {
      const at = placeOf(tree, r.folder_id);
      const list = pagesIn.get(at);
      if (list) list.push(r);
      else pagesIn.set(at, [r]);
    }
    const pagesOf = (fid: string | null) => pagesIn.get(fid) ?? [];
    const contents = directContents(tree, reviews);
    const counts = subtreeOpenThreads(tree, reviews, cardCounts);
    // "updated" means the folder or anything in it — the folder row itself only changes on rename and move
    const latest = foldSubtrees(
      tree,
      (fid) => pagesOf(fid).reduce((at, p) => (p.updated_at > at ? p.updated_at : at), tree.byId.get(fid)!.updated_at),
      (a, b) => (b > a ? b : a),
    );
    const pageTotals = foldSubtrees(tree, (fid) => pagesOf(fid).length, (a, b) => a + b);
    const thumbs: Record<string, string[]> = {};
    for (const fid of tree.byId.keys()) thumbs[fid] = previewPick(tree, fid, pagesOf, (p) => p.thumbnail_url);
    return { tree, pagesOf, contents, counts, latest, pageTotals, thumbs, cards: reviews, statesOf, cardCounts };
  }, [data]);
  const { tree, pagesOf, contents } = derived;
  // the pages that got tabs by adoption, for the one-time note
  const adoptedPages = useMemo<AdoptedPage[]>(() => {
    const adopted = new Set(data?.adopted_states ?? []);
    const parents = new Set((data?.reviews ?? []).filter((r) => adopted.has(r.id)).map((r) => r.parent_review_id));
    return derived.cards.filter((c) => parents.has(c.id)).map((c) => ({ title: c.title, states: derived.statesOf.get(c.id)?.length ?? 0, path: folderPath(tree, placeOf(tree, c.folder_id)) }));
  }, [data, derived, tree]);
  const folder = folderId ? tree.byId.get(folderId) : undefined;
  const path = useMemo(() => folderPath(tree, here), [tree, here]);
  const parent = path.length > 1 ? path[path.length - 2] : null;
  const subfolders = useMemo(() => tree.children.get(here) ?? [], [tree, here]);
  const shown = useMemo(() => pagesOf(here), [pagesOf, here]);
  // the grid's visual order — what Shift-click ranges and Ctrl+A go by
  const order = useMemo(() => [...subfolders.map((f) => folderKey(f.id)), ...shown.map((r) => r.id)], [subfolders, shown]);

  // The folder was deleted while this page was open (in another tab, or by someone else): go to the
  // nearest folder above it that is still there — its contents may have moved up into it — or the root.
  const lastPath = useRef<string[]>([]);
  useEffect(() => {
    if (folder) lastPath.current = path.map((f) => f.id);
    else if (data && folderId) {
      const up = lastPath.current.findLast((fid) => fid !== folderId && tree.byId.has(fid));
      router.replace(up ? `/p/${id}/f/${up}` : `/p/${id}`);
    }
  }, [data, folderId, folder, path, tree, id, router]);

  // Prune the selection whenever the view changes, so a tile that left it (moved
  // to a folder, deleted) doesn't come back selected when it reappears later.
  // Adjusted during render rather than in an effect, so no frame shows the stale state.
  const [prunedFor, setPrunedFor] = useState(order);
  if (prunedFor !== order) {
    setPrunedFor(order);
    const inView = new Set(order);
    if ([...selected].some((x) => !inView.has(x))) setSelected(new Set([...selected].filter((x) => inView.has(x))));
  }

  // the selection in visual order
  const picked = useMemo(() => shown.filter((r) => selected.has(r.id)), [shown, selected]);
  const pickedFolders = useMemo(() => subfolders.filter((f) => selected.has(folderKey(f.id))), [subfolders, selected]);
  const sel = useMemo(() => new Set(order.filter((k) => selected.has(k))), [order, selected]);
  const deletable = picked.filter((r) => admin || r.created_by_id === me?.id);
  // (stable for the memoised cards)
  const meId = me?.id;
  const mayDeleteReview = useCallback((r: PublicReview) => admin || (Boolean(meId) && r.created_by_id === meId), [admin, meId]);
  const canMoveSelection = canMoveSomewhere(tree, here, pickedFolders);
  // The cards are memoised and get stable callbacks (a rubber band re-renders this
  // page on every pointer move); those callbacks read the current view from here.
  const view = useRef({ data, tree, here, order, shown, subfolders, sel, picked, pickedFolders });
  useLayoutEffect(() => {
    view.current = { data, tree, here, order, shown, subfolders, sel, picked, pickedFolders };
  });

  // dragged folders can't go into themselves: their own cards take no drop
  const draggedFolders = useMemo(() => new Set((dragKeys ?? []).map(folderOfKey).filter((x): x is string => Boolean(x))), [dragKeys]);

  async function start(e?: React.FormEvent) {
    e?.preventDefault();
    const n = normalizeUrl(url);
    if (!n) {
      setError("Enter a web address, like stripe.com or https://example.com/pricing");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { review, existing } = await api.createReview({ project_id: id, folder_id: folderId, url: n, viewport });
      if (existing) noteOpenedExisting(review.id);
      router.push(`/r/${review.id}`);
    } catch (err) {
      fail((err as Error).message);
      setBusy(false);
    }
  }

  async function upload(file: File) {
    if (!/\.html?$/i.test(file.name) && file.type !== "text/html") {
      setError("Drop an .html file.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const html = await file.text();
      const { review } = await api.createReview({ project_id: id, folder_id: folderId, mode: "upload", html, title: file.name.replace(/\.html?$/i, ""), viewport });
      router.push(`/r/${review.id}`);
    } catch (err) {
      fail((err as Error).message);
      setBusy(false);
    }
  }

  async function rename(e: React.FormEvent) {
    e.preventDefault();
    const n = name.trim();
    if (!n || !data) return;
    try {
      if (folder) await api.renameFolder(id, folder.id, n);
      else await api.renameProject(id, n);
      // the tab title was set by the server page; keep it in step
      document.title = folder ? `${n} · ${data.project.name} — Redline` : `${n} — Redline`;
      setRenaming(false);
      reload();
    } catch (err) {
      fail((err as Error).message);
    }
  }

  async function createFolder(e: React.FormEvent) {
    e.preventDefault();
    const n = (newFolder ?? "").trim();
    if (!n) {
      setNewFolder(null);
      return;
    }
    try {
      // inside the folder you're in; at the root, at the top level
      const { folder: f } = await api.createFolder(id, n, here);
      setNewFolder(null);
      // show it at once; the reload confirms
      setData((d) => (d ? { ...d, folders: [...d.folders, f] } : d));
      reload();
    } catch (err) {
      fail((err as Error).message);
    }
  }

  /**
   * Put pages and folders in a folder (null = root): one optimistic update,
   * then the server's word; on failure the reload reverts what didn't move.
   * What is already there, and a folder that would go inside itself, is left out.
   */
  const moveItems = useCallback(
    async (drag: TileDrag, target: string | null) => {
      // the dragged tiles may unmount right here (they leave this view), so their dragend never bubbles up: end the drag state ourselves
      setDragKeys(null);
      const { data: d, tree: t } = view.current;
      if (!d) return;
      const pages = drag.pages.filter((rid) => {
        const r = d.reviews.find((x) => x.id === rid);
        return r && placeOf(t, r.folder_id) !== target;
      });
      const folders = drag.folders.filter((fid) => t.byId.has(fid) && (t.parentOf.get(fid) ?? null) !== target && !moveRefusal(t, fid, target));
      if (!pages.length && !folders.length) return;
      setNotice(null);
      version.current++;
      const pageIds = new Set(pages);
      const start = nextPosition(t, target);
      const moved = new Map(folders.map((fid, i) => [fid, start + i]));
      setData((x) =>
        x
          ? {
              ...x,
              reviews: x.reviews.map((r) => (pageIds.has(r.id) ? { ...r, folder_id: target } : r)),
              folders: x.folders.map((f) => (moved.has(f.id) ? { ...f, parent_id: target, position: moved.get(f.id)! } : f)),
            }
          : x,
      );
      setSelected(new Set());
      const failed = await forEachItem({ pages, folders }, { page: (rid) => api.moveToFolder(rid, target), folder: (fid) => api.moveFolder(id, fid, target) }, "move");
      if (failed) setNotice(failed);
      reload();
    },
    [id, reload],
  );

  /** Delete pages (already confirmed): gone from the grid at once, then the server's word. */
  const deletePages = useCallback(
    async (reviewIds: string[], states: StatesChoice = "keep") => {
      setNotice(null);
      version.current++;
      const ids = new Set(reviewIds);
      // their saved states: gone too when asked, else separate pages from now on (the reload shows them)
      setData((d) =>
        d
          ? {
              ...d,
              reviews: d.reviews
                .filter((x) => !ids.has(x.id) && !(states === "delete" && x.parent_review_id && ids.has(x.parent_review_id) && x.kind === "state"))
                .map((x) => (x.kind === "state" && x.parent_review_id && ids.has(x.parent_review_id) ? { ...x, kind: null, parent_review_id: null } : x)),
            }
          : d,
      );
      setSelected(new Set());
      const failed = await forEachPage(reviewIds, (rid) => api.deleteReview(rid, states), "delete");
      if (failed) setNotice(failed);
      reload();
    },
    [reload],
  );

  /**
   * Delete folders (and pages selected with them), already confirmed. "move"
   * puts what was inside each folder one level up; "delete" removes it all.
   * Optimistic like the rest; standing inside a deleted folder, go up first.
   */
  async function deleteFolders(items: Items, choice: FolderContentsChoice) {
    const { tree: t } = view.current;
    const gone = new Set(choice === "delete" ? items.folders.flatMap((f) => subtreeIds(t, f.id)) : items.folders.map((f) => f.id));
    const pageIds = new Set(items.pages.map((r) => r.id));
    const up = (fid: string | null | undefined) => {
      // a page or folder whose folder goes (in "move") lands where that folder was
      let at = placeOf(t, fid);
      while (at && gone.has(at)) at = t.parentOf.get(at) ?? null;
      return at;
    };
    if (folderId && gone.has(folderId)) {
      const left = up(folderId);
      router.push(left ? `/p/${id}/f/${left}` : `/p/${id}`);
    }
    setNotice(null);
    version.current++;
    setData((d) =>
      d
        ? {
            ...d,
            reviews: d.reviews.filter((r) => !pageIds.has(r.id) && !(choice === "delete" && r.folder_id && gone.has(r.folder_id))).map((r) => (r.folder_id && gone.has(r.folder_id) ? { ...r, folder_id: up(r.folder_id) } : r)),
            folders: d.folders.filter((f) => !gone.has(f.id)).map((f) => (f.parent_id && gone.has(f.parent_id) ? { ...f, parent_id: up(f.parent_id) } : f)),
          }
        : d,
    );
    setSelected(new Set());
    const failed = await forEachItem(
      { pages: items.pages.map((r) => r.id), folders: items.folders.map((f) => f.id) },
      // an empty folder goes the same way under either choice
      { page: (rid) => api.deleteReview(rid), folder: (fid) => api.deleteFolder(id, fid, choice) },
      "delete",
    );
    if (failed) setNotice(failed);
    reload();
  }

  /** After a move to another project: the pages have left the view. */
  const afterBulkMove = useCallback(() => {
    setSelected(new Set());
    reload();
  }, [reload]);

  /** Auto pages on or off for everyone (admins): shown at once, the server's word after. */
  async function switchAutoPages(on: boolean) {
    setSwitching(true);
    version.current++;
    setData((d) => (d ? { ...d, project: { ...d.project, auto_pages: on } } : d));
    try {
      await api.setAutoPages(id, on);
    } catch (err) {
      setError((err as Error).message);
    }
    setSwitching(false);
    reload();
  }

  const requestTab = useCallback((rid: string) => {
    const r = view.current.data?.reviews.find((x) => x.id === rid);
    if (r) setTabbing(r);
  }, []);
  const requestMerge = useCallback((rid: string) => {
    const r = view.current.data?.reviews.find((x) => x.id === rid);
    if (r) setMerging([r]);
  }, []);
  const requestTransfer = useCallback((rid: string) => {
    const r = view.current.data?.reviews.find((x) => x.id === rid);
    if (r) setTransferring(r);
  }, []);

  /** "Undo" on the notice after a merge: the merges go back, the last first. */
  async function undoMerges(outcome: MergeOutcome) {
    for (const m of [...outcome.merges].reverse()) {
      try {
        await mergeApi.undo(m.id);
        void announceMerge({ source: m.source, target: outcome.target.id, undone: true });
      } catch (err) {
        setNotice((err as Error).message);
        break;
      }
    }
    setMergeDone(null);
    reload();
  }

  /** "Move to folder…" on one card: it alone, even when other cards are selected. */
  const requestMove = useCallback((key: string) => {
    const { data: d, tree: t } = view.current;
    const fid = folderOfKey(key);
    const f = fid ? t.byId.get(fid) : undefined;
    const r = fid ? undefined : d?.reviews.find((x) => x.id === key);
    if (f || r) setMoving({ pages: r ? [r] : [], folders: f ? [f] : [] });
  }, []);
  const requestDelete = useCallback((fid: string) => {
    const f = view.current.tree.byId.get(fid);
    if (f) setDeletingFolders({ pages: [], folders: [f] });
  }, []);
  /** Delete for the selection: with folders in it, the dialog that asks about their contents. */
  function deleteSelection() {
    if (pickedFolders.length) setDeletingFolders({ pages: picked, folders: pickedFolders });
    else if (deletable.length) setBulk("delete");
  }

  function openInNewTabs(urls: string[]) {
    // browsers may hold back all but the first as pop-ups; the address bar then offers to allow them
    for (const u of urls) window.open(u, "_blank", "noopener");
  }

  /* ─── selection ───────────────────────────────────────────────────────── */

  const pick = useCallback((key: string, mods: Modifiers) => {
    const { sel, order } = view.current;
    const next = clickSelect(sel, order, anchor.current, key, mods);
    anchor.current = next.anchor;
    setSelected(next.selected);
  }, []);

  /** A right-click on a card: part of a selection of several → the selection's menu; otherwise the card alone is selected and shows its own. */
  const tileMenu = useCallback((key: string, at: Point): boolean => {
    const { sel } = view.current;
    if (sel.has(key) && sel.size > 1) {
      setMenu({ at, kind: "selection" });
      return true;
    }
    anchor.current = key;
    setSelected(new Set([key]));
    return false;
  }, []);

  /** A card starts to move: it takes the selection along when it is part of one, else it goes alone (and becomes the selection). */
  const tileDragStart = useCallback((e: DragEvent<HTMLElement>, key: string) => {
    const { sel } = view.current;
    const keys = sel.has(key) && sel.size > 1 ? [...sel] : [key];
    if (keys.length === 1) {
      anchor.current = key;
      setSelected(new Set(keys));
    }
    setTileDrag(e.dataTransfer, { pages: keys.filter((k) => !folderOfKey(k)), folders: keys.map(folderOfKey).filter((x): x is string => Boolean(x)) });
    // a single card is its own drag image; several get the stack with the count
    if (keys.length > 1 && dragImage.current) e.dataTransfer.setDragImage(dragImage.current, 40, 36);
    setDragKeys(keys);
  }, []);

  /** Is this pointer target empty background, where a rubber band (or the background's menu) may start? */
  function isBackground(main: HTMLElement, target: EventTarget | null): boolean {
    // events from portals (dialogs, menus) bubble through React to here, but aren't on the page
    return target instanceof Element && main.contains(target) && !target.closest(NOT_BACKGROUND);
  }

  /** Viewport → the scroll container's content coordinates, clamped to the content. */
  function toContent(main: HTMLElement, clientX: number, clientY: number) {
    const r = main.getBoundingClientRect();
    return {
      x: Math.min(Math.max(clientX - r.left + main.scrollLeft, 0), main.clientWidth),
      y: Math.min(Math.max(clientY - r.top + main.scrollTop, 0), main.scrollHeight),
    };
  }

  function updateBand() {
    const b = bandRef.current;
    const main = mainRef.current;
    if (!b || !main) return;
    const p = toContent(main, b.clientX, b.clientY);
    if (!b.moved && Math.hypot(p.x - b.x0, p.y - b.y0) < 4) return;
    b.moved = true;
    const box = { left: Math.min(b.x0, p.x), top: Math.min(b.y0, p.y), right: Math.max(b.x0, p.x), bottom: Math.max(b.y0, p.y) };
    setBand(box);
    const r = main.getBoundingClientRect();
    const hits: string[] = [];
    for (const el of main.querySelectorAll<HTMLElement>("[data-tile]")) {
      const t = el.getBoundingClientRect();
      const dx = main.scrollLeft - r.left;
      const dy = main.scrollTop - r.top;
      const key = el.dataset.reviewId ?? (el.dataset.folderId ? folderKey(el.dataset.folderId) : null);
      if (key && intersects(box, { left: t.left + dx, top: t.top + dy, right: t.right + dx, bottom: t.bottom + dy })) hits.push(key);
    }
    const next = bandSelect(b.base, hits, b.toggle);
    setSelected((prev) => (sameSet(prev, next) ? prev : next));
  }

  /** While a band is open: scroll when the pointer is near (or past) the top or bottom edge, so a band can reach cards out of view. */
  function autoScroll() {
    const b = bandRef.current;
    const main = mainRef.current;
    if (!b || !main) return;
    const r = main.getBoundingClientRect();
    const step = b.clientY < r.top + EDGE ? -SCROLL_STEP : b.clientY > r.bottom - EDGE ? SCROLL_STEP : 0;
    if (step && b.moved) {
      const before = main.scrollTop;
      main.scrollTop += step;
      if (main.scrollTop !== before) updateBand();
    }
    b.raf = requestAnimationFrame(autoScroll);
  }

  const preventSelectStart = useCallback((e: Event) => e.preventDefault(), []);

  function startBand(e: ReactPointerEvent<HTMLElement>) {
    const main = e.currentTarget;
    // primary button with a mouse or pen only: a finger on a phone scrolls the page instead
    if (e.button !== 0 || e.pointerType === "touch" || !data || !isBackground(main, e.target)) return;
    // the scroll bar of <main> is part of <main> too
    if (e.clientX - main.getBoundingClientRect().left >= main.clientWidth) return;
    // no text selection, no focus change: the band owns this press
    e.preventDefault();
    document.addEventListener("selectstart", preventSelectStart);
    if (document.activeElement instanceof HTMLElement && main.contains(document.activeElement)) document.activeElement.blur();
    main.setPointerCapture(e.pointerId);
    const p = toContent(main, e.clientX, e.clientY);
    bandRef.current = { pointerId: e.pointerId, x0: p.x, y0: p.y, clientX: e.clientX, clientY: e.clientY, base: sel, toggle: e.ctrlKey || e.metaKey, moved: false, raf: 0 };
    bandRef.current.raf = requestAnimationFrame(autoScroll);
  }

  /** Ends the band: `click` when the button came up (a press that never moved clears the selection, as in Explorer); `revert` for Esc. */
  function endBand(how: "click" | "cancel" | "revert") {
    const b = bandRef.current;
    if (!b) return;
    bandRef.current = null;
    cancelAnimationFrame(b.raf);
    document.removeEventListener("selectstart", preventSelectStart);
    const main = mainRef.current;
    if (main?.hasPointerCapture(b.pointerId)) main.releasePointerCapture(b.pointerId);
    setBand(null);
    if (how === "revert") setSelected(b.base);
    else if (how === "click" && !b.moved && !b.toggle) setSelected(new Set());
  }

  // Keyboard, Explorer style: Esc clears, Ctrl/Cmd+A selects every card in view, Delete asks to delete the
  // selection, Enter opens the one selected card.
  // Not while typing, and not inside a dialog or menu, which handle their own keys. The listener is
  // added once; it calls the handler of the latest render through this ref.
  const onKey = useRef<(e: KeyboardEvent) => void>(() => {});
  useLayoutEffect(() => {
    onKey.current = (e) => {
      const t = e.target instanceof Element ? e.target : null;
      if (t?.closest('input, textarea, select, [contenteditable="true"], [role=dialog], [role=menu]')) return;
      if (e.key === "Escape") {
        if (bandRef.current) endBand("revert");
        else if (sel.size) setSelected(new Set());
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "a") {
        // never the browser's select-all of the page text here, even when there is no page to select
        e.preventDefault();
        if (order.length) setSelected(new Set(order));
        return;
      }
      if ((e.key === "Delete" || e.key === "Backspace") && sel.size && (deletable.length || (canEdit && pickedFolders.length))) {
        e.preventDefault();
        deleteSelection();
        return;
      }
      // a focused link or button keeps its own Enter
      if (e.key === "Enter" && sel.size === 1 && !t?.closest("a, button")) {
        e.preventDefault();
        const [key] = sel;
        const fid = folderOfKey(key);
        router.push(fid ? `/p/${id}/f/${fid}` : `/r/${key}`);
      }
    };
  });
  useEffect(() => {
    const listener = (e: KeyboardEvent) => onKey.current(e);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);
  // a band never outlives the page
  useEffect(() => () => document.removeEventListener("selectstart", preventSelectStart), [preventSelectStart]);

  async function removeProject() {
    if (!data) return;
    if (!confirm(`Delete the project "${data.project.name}" with all ${derived.cards.length} page(s)? This can't be undone.`)) return;
    try {
      await api.deleteProject(id);
      router.push("/");
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const title = folder ? folder.name : data?.project.name;
  const canRename = folder ? canEdit : admin;
  // New folder (editors), Select all (when there is anything to select), Up / Back to project (in a folder)
  const bgMenuHasItems = canEdit || order.length > 0 || Boolean(folderId);
  const selLabel = itemsLabel(pickedFolders.length, picked.length, true);
  const canDeleteSelection = deletable.length > 0 || (canEdit && pickedFolders.length > 0);
  const lead = pickedFolders[0] ? { title: pickedFolders[0].name, thumbnail_url: derived.thumbs[pickedFolders[0].id]?.[0] ?? null, folder: true } : picked[0];
  const deletingFrom = deletingFolders?.folders[0] ? (tree.parentOf.get(deletingFolders.folders[0].id) ?? null) : null;

  return (
    <TooltipProvider>
      <main
        ref={mainRef}
        className={cn("relative h-full overflow-y-auto overflow-x-hidden", band && "select-none")}
        onPointerDown={startBand}
        onPointerMove={(e) => {
          const b = bandRef.current;
          if (!b || e.pointerId !== b.pointerId) return;
          b.clientX = e.clientX;
          b.clientY = e.clientY;
          updateBand();
        }}
        onPointerUp={() => endBand("click")}
        onPointerCancel={() => endBand("cancel")}
        onLostPointerCapture={() => endBand("cancel")}
        onContextMenu={(e) => {
          // the background's own menu; cards stop their right-clicks before they get here
          if (!data || !isBackground(e.currentTarget, e.target)) return;
          // as in Explorer, a right-click on empty space lets go of the selection (Ctrl/Cmd keeps it)
          if (!e.ctrlKey && !e.metaKey) setSelected(new Set());
          if (!bgMenuHasItems) return;
          e.preventDefault();
          setMenu({ at: { x: e.clientX, y: e.clientY }, kind: "background" });
        }}
        onDragEnd={() => setDragKeys(null)}
        onDragOver={(e) => {
          // a tile on its way to a folder is not a file drop
          if (!canEdit || hasTileDrag(e.dataTransfer)) return;
          e.preventDefault();
          setFileDrag(true);
        }}
        onDragLeave={() => setFileDrag(false)}
        onDrop={(e) => {
          if (!canEdit || hasTileDrag(e.dataTransfer)) return;
          e.preventDefault();
          setFileDrag(false);
          const f = e.dataTransfer.files?.[0];
          if (f) upload(f);
        }}
      >
        <div className="pointer-events-none absolute inset-0 canvas-grid opacity-60" />
        {band && (
          <div
            aria-hidden
            data-testid="marquee"
            className="pointer-events-none absolute z-[5] border border-blue bg-blue/10"
            style={{ left: band.left, top: band.top, width: band.right - band.left, height: band.bottom - band.top }}
          />
        )}
        {/* room under the last row for the selection bar */}
        <div className={cn("relative mx-auto flex min-h-full max-w-[880px] flex-col px-6 pt-8", sel.size ? "pb-28" : "pb-10")}>
          <header data-no-marquee className="flex items-center justify-between">
            <Logo />
            <AccountMenu />
          </header>

          <nav data-no-marquee aria-label="Breadcrumb" className="mt-10 flex min-w-0 items-center gap-1 text-[12.5px] text-ink-3">
            <Link href="/" className="inline-flex shrink-0 items-center gap-1 hover:text-ink">
              <ChevronLeft size={13} /> Projects
            </Link>
            {folderId && (
              <>
                <span aria-hidden>/</span>
                <Trail projectId={id} projectName={data?.project.name ?? "…"} path={path} current={folder?.name ?? "…"} canDrop={canEdit} dragging={dragKeys?.length ?? 0} onDrop={moveItems} />
              </>
            )}
          </nav>

          {/* the title, the add-page box and their text are for reading and typing, not for starting a rubber band */}
          <section data-no-marquee className="mt-2">
            <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
              {/* title and pencil stay together; a long name wraps beside the pencil, aligned to its first line */}
              <div className="flex min-w-0 flex-1 items-start gap-3">
                {renaming ? (
                  <form onSubmit={rename} className="flex min-w-0 items-center gap-2">
                    <input
                      autoFocus
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      onKeyDown={(e) => e.key === "Escape" && setRenaming(false)}
                      maxLength={folder ? FOLDER_NAME_MAX : 80}
                      aria-label={folder ? "Folder name" : "Project name"}
                      className="h-10 min-w-0 rounded-md bg-panel px-3 text-[24px] font-semibold tracking-[-0.02em] text-ink hairline outline-none"
                    />
                    <Button type="submit" variant="primary" size="sm">
                      Save
                    </Button>
                  </form>
                ) : (
                  <h1 className="flex min-w-0 items-start gap-2.5 break-words text-[28px] font-semibold leading-tight tracking-[-0.02em] text-ink">
                    {folder && <FolderIcon size={22} className="mt-1.5 shrink-0 text-ink-3" strokeWidth={1.75} />}
                    <span className="min-w-0">{title ?? "…"}</span>
                  </h1>
                )}
                {canRename && !renaming && (
                  <Tip label={folder ? "Rename folder" : "Rename project"} side="bottom">
                    <IconButton
                      size="sm"
                      className="mt-1"
                      onClick={() => {
                        setName(title ?? "");
                        setRenaming(true);
                      }}
                      aria-label={folder ? "Rename folder" : "Rename project"}
                    >
                      <Pencil size={13} />
                    </IconButton>
                  </Tip>
                )}
              </div>
              {/* on a phone the members pill goes under the title instead of squeezing it into a column of words */}
              <span aria-hidden className="basis-full sm:hidden" />
              {data?.features.auto && <AutoPagesSwitch on={Boolean(data.project.auto_pages)} admin={admin} busy={switching} onChange={switchAutoPages} />}
              {data && (
                <button
                  type="button"
                  onClick={() => setMembers(true)}
                  className="flex shrink-0 items-center gap-2 rounded-lg bg-panel px-2.5 py-1.5 text-[12.5px] text-ink hairline hover:bg-hover sm:mt-0.5"
                >
                  <div className="flex -space-x-1.5">
                    {data.members.slice(0, 4).map((m) => (
                      <span key={m.user_id} className="rounded-full ring-2 ring-panel">
                        <AvatarSmall m={m} />
                      </span>
                    ))}
                  </div>
                  <Users size={13} className="text-ink-2" />
                  {data.members.length} member{data.members.length === 1 ? "" : "s"}
                  {data.invites.length > 0 && <span className="text-ink-3">· {data.invites.length} invited</span>}
                </button>
              )}
            </div>
            <p className="mt-1.5 min-h-[18px] text-[12.5px] text-ink-3">
              {!data
                ? ""
                : folder
                  ? `${parent ? `In “${parent.name}”` : `A folder in ${data.project.name}`} · ${contentsLabel(contents.get(here)).replace(/^Empty$/, "empty")} · every member of the project sees it`
                  : `You are ${role === "admin" ? "an admin — you can manage members and pages" : role === "edit" ? "an editor — you can comment, draw and add pages" : "a viewer — you can read and present"} · every member sees all pages in this project`}
            </p>

            {canEdit && (
              <form onSubmit={start} className="mt-7">
                <div
                  className={cn(
                    "flex items-center gap-2 rounded-xl bg-panel p-1.5 shadow-pop transition-shadow",
                    "focus-within:shadow-[0_0_0_2px_var(--blue),var(--shadow-pop)]",
                    fileDrag && "shadow-[0_0_0_2px_var(--red),var(--shadow-pop)]",
                  )}
                >
                  <input
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder={folder ? "Add a page to this folder — paste a URL, e.g. staging.yoursite.com/pricing" : "Add a page — paste a URL, e.g. staging.yoursite.com/pricing"}
                    spellCheck={false}
                    className="h-11 min-w-0 flex-1 bg-transparent px-3 text-[15px] text-ink placeholder:text-ink-3 outline-none"
                  />
                  <div className="hidden items-center gap-0.5 rounded-lg bg-hover p-0.5 sm:flex">
                    {[
                      { w: 1440, Icon: Monitor, t: "Desktop 1440" },
                      { w: 1024, Icon: Tablet, t: "Tablet 1024" },
                      { w: 390, Icon: Smartphone, t: "Phone 390" },
                    ].map(({ w, Icon, t }) => (
                      <button
                        key={w}
                        type="button"
                        title={t}
                        onClick={() => setViewport(w)}
                        className={cn(
                          "flex h-8 w-8 items-center justify-center rounded-md transition-colors",
                          viewport === w ? "bg-panel text-ink shadow-sm" : "text-ink-3 hover:text-ink",
                        )}
                      >
                        <Icon size={15} />
                      </button>
                    ))}
                  </div>
                  <button
                    type="submit"
                    disabled={busy}
                    className="flex h-9 shrink-0 items-center gap-1.5 rounded-lg bg-ink px-4 text-[13px] font-medium text-white transition-colors hover:bg-black disabled:opacity-60"
                  >
                    {busy ? "Opening…" : "Review"}
                    {!busy && <ArrowRight size={14} />}
                  </button>
                </div>
                <div className="mt-3 flex items-center gap-4 text-[12.5px] text-ink-3">
                  <button type="button" onClick={() => fileRef.current?.click()} className="inline-flex items-center gap-1.5 hover:text-ink">
                    <FileCode2 size={13} /> or drop an .html file anywhere
                  </button>
                  <input
                    ref={fileRef}
                    type="file"
                    accept=".html,.htm,text/html"
                    className="hidden"
                    onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])}
                  />
                  <span className="hidden sm:inline">
                    Viewport: <span className="mono text-ink-2">{VIEWPORTS.find((v) => v.width === viewport)?.label.replace(" · ", " ")}</span>
                  </span>
                </div>
              </form>
            )}
            {error && <p className="mt-3 text-[13px] text-red-ink">{error}</p>}
            {mergedInfo && (
              <p role="status" data-testid="merged-note" className="mt-3 flex items-start gap-2 rounded-lg bg-panel px-3 py-2.5 text-[12.5px] leading-snug text-ink-2 hairline">
                <span className="min-w-0 flex-1">{mergedInfo}</span>
                <IconButton size="sm" aria-label="Dismiss" onClick={() => setMergedInfo(null)} className="-my-1 -mr-1 h-6 w-6 shrink-0">
                  <X size={13} />
                </IconButton>
              </p>
            )}
            {data && <StatesNotice projectId={id} pages={adoptedPages} />}
          </section>

          <section className="mt-10">
            <div className="mb-3 flex min-h-[28px] items-center justify-between gap-3">
              <h2 className="text-[11px] font-semibold uppercase tracking-[0.12em] text-ink-3">
                {/* on a phone only the counts fit beside the New-folder button */}
                <span className="max-sm:hidden">{sectionHeading(folderId ? "folder" : "project", contents.get(here), Boolean(data))}</span>
                <span className="sm:hidden">{sectionHeading(folderId ? "folder" : "project", contents.get(here), Boolean(data), true)}</span>
              </h2>
              {canEdit &&
                data &&
                (newFolder === null ? (
                  <Button size="sm" onClick={() => setNewFolder("")}>
                    <FolderPlus size={13} /> New folder
                  </Button>
                ) : (
                  <form onSubmit={createFolder} className="flex items-center gap-1.5">
                    <Input
                      autoFocus
                      value={newFolder}
                      onChange={(e) => setNewFolder(e.target.value)}
                      onKeyDown={(e) => e.key === "Escape" && setNewFolder(null)}
                      onBlur={() => !newFolder.trim() && setNewFolder(null)}
                      placeholder="Folder name"
                      maxLength={FOLDER_NAME_MAX}
                      aria-label="New folder name"
                      className="h-7 w-[180px] text-[12.5px]"
                    />
                    <Button type="submit" variant="primary" size="sm" disabled={!newFolder.trim()}>
                      Create
                    </Button>
                  </form>
                ))}
            </div>
            {!data ? (
              <div className="grid gap-2 sm:grid-cols-2">
                {[0, 1].map((i) => (
                  <div key={i} className="h-[58px] animate-pulse rounded-lg bg-hover" />
                ))}
              </div>
            ) : folderId && order.length === 0 ? (
              <p className="rounded-lg bg-panel px-4 py-6 text-center text-[13px] text-ink-3 hairline">
                {canEdit ? "This folder is empty — add a page or a folder above, or drag pages and folders here." : "This folder is empty."}
              </p>
            ) : !folderId && order.length === 0 ? (
              <p className="rounded-lg bg-panel px-4 py-6 text-center text-[13px] text-ink-3 hairline">
                {canEdit ? "No pages yet — paste a URL above to add the first one. A project can hold as many pages as you like." : "No pages in this project yet."}
              </p>
            ) : (
              <ul data-testid="tile-grid" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {subfolders.map((f) => (
                  <FolderTile
                    key={f.id}
                    folder={f}
                    contents={contents.get(f.id)}
                    counts={derived.counts[f.id]}
                    thumbs={derived.thumbs[f.id] ?? []}
                    hasPages={(derived.pageTotals[f.id] ?? 0) > 0}
                    updatedAt={derived.latest[f.id] ?? f.updated_at}
                    canEdit={canEdit}
                    canMoveToFolder={canMoveSomewhere(tree, here, [f])}
                    selected={sel.has(folderKey(f.id))}
                    dragging={Boolean(dragKeys?.includes(folderKey(f.id)))}
                    canDrop={!draggedFolders.has(f.id)}
                    onPick={pick}
                    onMenu={tileMenu}
                    onDragStart={tileDragStart}
                    onDropItems={moveItems}
                    onRequestMove={requestMove}
                    onRequestDelete={requestDelete}
                    onChanged={reload}
                    onError={fail}
                  />
                ))}
                {shown.map((r) => (
                  <PageTile
                    key={r.id}
                    r={r}
                    counts={derived.cardCounts[r.id]}
                    states={derived.statesOf.get(r.id)}
                    stateCounts={data.counts}
                    canMoveToFolder={canMoveSelectionOf(tree, here)}
                    canEdit={canEdit}
                    canDelete={admin || r.created_by_id === me?.id}
                    selected={sel.has(r.id)}
                    dragging={Boolean(dragKeys?.includes(r.id))}
                    onPick={pick}
                    onMenu={tileMenu}
                    onDragStart={tileDragStart}
                    onRequestMove={requestMove}
                    onRequestTab={canEdit && data.features.states && r.mode === "frozen" && !derived.statesOf.has(r.id) ? requestTab : undefined}
                    onRequestMerge={canMerge && !canTransfer && r.kind !== "state" ? requestMerge : undefined}
                    onRequestTransfer={canTransfer && r.kind !== "state" ? requestTransfer : undefined}
                    onDelete={deletePages}
                    mayDelete={mayDeleteReview}
                    onChanged={reload}
                    onError={fail}
                  />
                ))}
              </ul>
            )}
          </section>

          {(admin || movedAwayCount > 0 || broughtInCount > 0) && !folderId && (
            <section className="mt-16 flex flex-wrap gap-x-6 gap-y-2 border-t border-line pt-6">
              {broughtInCount > 0 && (
                <button type="button" onClick={() => setBroughtOpen(true)} className="text-[12px] text-ink-3 hover:text-ink">
                  Brought in ({broughtInCount})
                </button>
              )}
              {movedAwayCount > 0 && (
                <button type="button" onClick={() => setMergedOpen(true)} className="text-[12px] text-ink-3 hover:text-ink">
                  Moved away ({movedAwayCount})
                </button>
              )}
              {admin && (
                <button type="button" onClick={removeProject} className="text-[12px] text-ink-3 hover:text-red">
                  Delete this project…
                </button>
              )}
            </section>
          )}
          {canEdit && folder && (
            <section data-no-marquee className="mt-16 border-t border-line pt-6">
              <button type="button" onClick={() => setDeletingFolders({ pages: [], folders: [folder] })} className="text-[12px] text-ink-3 hover:text-red">
                Delete this folder…
              </button>
            </section>
          )}
        </div>

        <BottomDock notice={notice} onDismiss={() => setNotice(null)}>
          {mergeDone && <MergeDone outcome={mergeDone} onUndo={() => void undoMerges(mergeDone)} onDismiss={() => setMergeDone(null)} />}
          {transferDone && (
            <TransferDone
              text={transferDone.text}
              merges={transferDone.merges}
              open={transferDone.open}
              onUndone={(undone) => {
                if (undone.length) setNotice(undone.length === 1 ? undoneSentence(undone[0], transferDone.open?.title ?? "the page") : `Undone (${undone.length} pages).`);
                setTransferDone(null);
                reload();
              }}
              onError={setNotice}
              onDismiss={() => setTransferDone(null)}
            />
          )}
          {sel.size > 0 && (
            <SelectionBar
              folders={pickedFolders.length}
              pages={picked.length}
              canMoveToFolder={canMoveSelection}
              canMove={canEdit}
              canDelete={canDeleteSelection}
              onMoveToFolder={() => setMoving({ pages: picked, folders: pickedFolders })}
              onMoveToProject={() => setBulk("project")}
              onMerge={canMerge && picked.length > 1 && pickedFolders.length === 0 ? () => setMerging(picked) : undefined}
              onDelete={deleteSelection}
              onClear={() => setSelected(new Set())}
            />
          )}
        </BottomDock>
        {sel.size > 1 && lead && <DragStack ref={dragImage} lead={lead} count={sel.size} />}

        <ContextMenu at={menu?.at ?? null} onClose={() => setMenu(null)} label={menu?.kind === "selection" ? `Actions for ${selLabel}` : folderId ? "Folder actions" : "Project actions"}>
          {menu?.kind === "selection" ? (
            <>
              <MenuItem onSelect={() => openInNewTabs([...pickedFolders.map((f) => `/p/${id}/f/${f.id}`), ...picked.map((r) => `/r/${r.id}`)])}>
                <AppWindow size={13} /> Open all in new tabs
              </MenuItem>
              {canEdit && canMoveSelection && (
                <MenuItem onSelect={() => setMoving({ pages: picked, folders: pickedFolders })}>
                  <FolderIcon size={13} /> Move {selLabel} to folder…
                </MenuItem>
              )}
              {canEdit && pickedFolders.length === 0 && (
                <MenuItem onSelect={() => setBulk("project")}>
                  <FolderInput size={13} /> Move {selLabel} to project…
                </MenuItem>
              )}
              {canMerge && pickedFolders.length === 0 && picked.length > 1 && (
                <MenuItem onSelect={() => setMerging(picked)}>
                  <Merge size={13} /> Merge {selLabel}…
                </MenuItem>
              )}
              {canDeleteSelection && (
                <>
                  <MenuSeparator />
                  <MenuItem danger onSelect={deleteSelection}>
                    <Trash2 size={13} /> Delete {selLabel}…
                  </MenuItem>
                </>
              )}
            </>
          ) : (
            <>
              {canEdit && (
                <MenuItem onSelect={() => setNewFolder("")}>
                  <FolderPlus size={13} /> New folder
                </MenuItem>
              )}
              {order.length > 0 && (
                <MenuItem onSelect={() => setSelected(new Set(order))}>
                  <SquareDashedMousePointer size={13} /> Select all
                  <span className="ml-auto pl-4 text-[11px] text-ink-3">{isMac() ? "⌘A" : "Ctrl+A"}</span>
                </MenuItem>
              )}
              {parent && (
                <MenuItem asChild>
                  <Link href={`/p/${id}/f/${parent.id}`}>
                    <CornerUpLeft size={13} /> Up to “{parent.name}”
                  </Link>
                </MenuItem>
              )}
              {folderId && (
                <MenuItem asChild>
                  <Link href={`/p/${id}`}>
                    <CornerUpLeft size={13} /> Back to project
                  </Link>
                </MenuItem>
              )}
            </>
          )}
        </ContextMenu>

        {data && moving && (
          <MoveToFolderDialog
            pages={moving.pages}
            folders={moving.folders}
            tree={tree}
            here={here}
            contents={contents}
            onClose={() => setMoving(null)}
            onMove={(target) => moveItems({ pages: moving.pages.map((r) => r.id), folders: moving.folders.map((f) => f.id) }, target)}
          />
        )}
        {data && tabbing && <MakeTabDialog page={tabbing} pages={derived.cards} onClose={() => setTabbing(null)} onDone={reload} onError={fail} />}
        {data && merging && (
          <MergeDialog
            projectId={id}
            sources={merging}
            pages={data.reviews}
            tree={tree}
            sameAddressOnly={mergingSameAddress}
            onClose={() => {
              setMerging(null);
              setMergingSameAddress(false);
            }}
            onMerged={(outcome) => {
              setSelected(new Set());
              setMergeDone(outcome);
              reload();
            }}
          />
        )}
        {data && transferring && (
          <TransferDialog
            source={transferring}
            projectName={data.project.name}
            pages={data.reviews}
            tree={tree}
            onClose={() => setTransferring(null)}
            onDone={(result) => {
              setMergeDone(null);
              setTransferDone({ text: transferSentence(result, transferring.title), merges: [result.merge.id], open: { id: result.page.id, title: result.page.title } });
              reload();
            }}
          />
        )}
        {broughtOpen && (
          <BroughtInDialog
            projectId={id}
            onClose={() => setBroughtOpen(false)}
            onChanged={() => {
              setTransferDone(null);
              reload();
            }}
          />
        )}
        {mergedOpen && (
          <MovedAwayDialog
            projectId={id}
            onClose={() => setMergedOpen(false)}
            onChanged={() => {
              // the notice of a merge just undone or deleted here would offer what no longer exists
              setMergeDone(null);
              setTransferDone(null);
              reload();
            }}
          />
        )}
        {bulk === "project" && (
          <MoveToProjectDialog
            reviews={picked}
            undoable={Boolean(data?.features.copy)}
            onClose={() => setBulk(null)}
            onMoved={(done) => {
              if (done?.merges.length) setTransferDone(done);
              afterBulkMove();
            }}
            onError={setNotice}
          />
        )}
        {bulk === "delete" && (
          <DeletePagesDialog selected={picked.length} deletable={deletable} statesOf={(pid) => derived.statesOf.get(pid)} mayDelete={mayDeleteReview} onClose={() => setBulk(null)} onDelete={deletePages} />
        )}
        {data && deletingFolders && (
          <DeleteFolderDialog
            projectId={id}
            folders={deletingFolders.folders}
            pages={deletingFolders.pages.filter((r) => admin || r.created_by_id === me?.id)}
            selectedPages={deletingFolders.pages.length}
            contents={contents}
            parentName={deletingFrom ? (tree.byId.get(deletingFrom)?.name ?? null) : null}
            onClose={() => setDeletingFolders(null)}
            onDelete={(choice) => deleteFolders({ pages: deletingFolders.pages.filter((r) => admin || r.created_by_id === me?.id), folders: deletingFolders.folders }, choice)}
          />
        )}

        {data && me && (
          <MembersDialog
            open={members}
            onOpenChange={setMembers}
            projectId={id}
            myId={me.id}
            myRole={role}
            members={data.members}
            invites={data.invites}
            onChange={reload}
          />
        )}
      </main>
    </TooltipProvider>
  );
}

/**
 * "In this project · 2 folders · 3 pages", "In this folder · Empty" — what the grid below holds (the
 * direct contents, as a folder card's caption says it), the same way at the root and in a folder;
 * `short` (a phone, beside the New-folder button) drops the prefix.
 */
function sectionHeading(where: "project" | "folder", c: Contents | undefined, loaded: boolean, short = false): string {
  if (!loaded) return short ? "" : `In this ${where}`;
  return short ? contentsLabel(c) : `In this ${where} · ${contentsLabel(c)}`;
}

/** Is there anywhere in the project the given folders (and any pages beside them) could go from `here`? */
function canMoveSomewhere(tree: FolderTree, here: string | null, folders: readonly Folder[]): boolean {
  // the root, at least, when they are in a folder
  if (here !== null) return true;
  const blocked = new Set(folders.flatMap((f) => subtreeIds(tree, f.id)));
  for (const fid of tree.byId.keys()) if (!blocked.has(fid)) return true;
  return false;
}
/** …and for pages alone: nothing to choose from when the project has no folders and they are at the root. */
const canMoveSelectionOf = (tree: FolderTree, here: string | null) => canMoveSomewhere(tree, here, []);

/** For the shortcut hint in a menu. */
function isMac(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
}

/**
 * The breadcrumb of a folder page after "Projects /": the project, the
 * folders above this one and this one — `Project › Shop › Checkout`. Every
 * place but the last is a link and, while tiles are being dragged, a drop
 * target (the project's name puts them back at the root). A long trail keeps
 * the project, the parent and this folder, and folds the rest into "…", a
 * menu of the folders in between; names truncate so a phone never scrolls
 * sideways.
 */
function Trail({
  projectId,
  projectName,
  path,
  current,
  canDrop,
  dragging,
  onDrop,
}: {
  projectId: string;
  projectName: string;
  /** from the top level down to this folder */
  path: Folder[];
  current: string;
  canDrop: boolean;
  /** how many tiles are being dragged right now */
  dragging: number;
  onDrop: (drag: TileDrag, target: string | null) => void;
}) {
  const above = path.slice(0, -1);
  const fold = 1 + path.length > CRUMBS_SHOWN;
  const hidden = fold ? above.slice(0, -1) : [];
  const shownAbove = fold ? above.slice(-1) : above;
  const sep = <span aria-hidden className="shrink-0 text-ink-3">›</span>;
  return (
    <>
      <Crumb href={`/p/${projectId}`} name={projectName} target={null} testId="project-crumb" canDrop={canDrop} dragging={dragging} onDrop={onDrop} />
      {hidden.length > 0 && (
        <>
          {sep}
          <Menu>
            <MenuTrigger asChild>
              <IconButton size="sm" aria-label={`${hidden.length} more folder${hidden.length === 1 ? "" : "s"}`} title={hidden.map((f) => f.name).join(" › ")} className="h-6 w-6 shrink-0">
                <MoreHorizontal size={13} />
              </IconButton>
            </MenuTrigger>
            <MenuContent align="start" className="max-w-[min(320px,calc(100vw-32px))]">
              {hidden.map((f, i) => (
                <MenuItem key={f.id} asChild>
                  <Link href={`/p/${projectId}/f/${f.id}`} style={{ paddingLeft: 8 + i * 10 }}>
                    <FolderIcon size={13} className="shrink-0 text-ink-2" />
                    <span className="truncate">{f.name}</span>
                  </Link>
                </MenuItem>
              ))}
            </MenuContent>
          </Menu>
        </>
      )}
      {shownAbove.map((f) => (
        <span key={f.id} className="contents">
          {sep}
          <Crumb href={`/p/${projectId}/f/${f.id}`} name={f.name} target={f.id} testId="folder-crumb" canDrop={canDrop} dragging={dragging} onDrop={onDrop} />
        </span>
      ))}
      {sep}
      <span className="min-w-0 truncate px-1.5 text-ink" aria-current="page" title={current}>
        {current}
      </span>
    </>
  );
}

/** One place in the trail: a link, and while tiles are being dragged, the way to move them there. */
function Crumb({
  href,
  name,
  target,
  testId,
  canDrop,
  dragging,
  onDrop,
}: {
  href: string;
  name: string;
  /** the folder it stands for; null = the project root */
  target: string | null;
  testId: string;
  canDrop: boolean;
  dragging: number;
  onDrop: (drag: TileDrag, target: string | null) => void;
}) {
  const { over, props } = useTileDropTarget((drag) => onDrop(drag, target), canDrop);
  const what = dragging === 1 ? "it" : `the ${dragging}`;
  return (
    <Link
      href={href}
      {...props}
      data-testid={testId}
      data-folder-id={target ?? undefined}
      data-drop-over={over || undefined}
      title={dragging && canDrop ? `Drop here to move ${what} ${target ? `into “${name}”` : "back to the project"}` : name}
      className={cn(
        "min-w-[2.5rem] max-w-[8rem] shrink truncate rounded-md px-1.5 py-0.5 transition-[box-shadow,background-color,color] hover:text-ink sm:max-w-[14rem]",
        dragging > 0 && canDrop && "bg-blue-soft text-blue",
        over && "shadow-[0_0_0_2px_var(--blue)]",
      )}
    >
      {name}
    </Link>
  );
}

function AvatarSmall({ m }: { m: ProjectMember }) {
  const p = m.profile;
  if (p?.avatar_url) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={p.avatar_url} alt={p.name} referrerPolicy="no-referrer" className="h-5 w-5 rounded-full object-cover" />;
  }
  return (
    <span className="flex h-5 w-5 items-center justify-center rounded-full text-[9px] font-semibold text-white" style={{ background: p?.color || "#999" }}>
      {(p?.name || "?").slice(0, 1).toUpperCase()}
    </span>
  );
}
