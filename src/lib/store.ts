"use client";

import { create } from "zustand";
import type { Attachment, Comment, Profile, Shape, ShapeStyle, ShapeType, TextEdit, UserSettings, Viewer } from "./types";
import type { PublicReview } from "./review";
import type { ElementInfo, Rect } from "./frame/dom";
import type { SiteSessionState } from "./site-session";
import type { PageIndex } from "./pages/listing";

export type Mode = "browse" | "comment" | "draw" | "inspect" | "text";
/**
 * How copy edits show in the frame: not at all ("original"), applied exactly
 * as the live site would show them ("edited"), or as track changes ("changes").
 */
export type TextView = "original" | "edited" | "changes";
export type Panel = "comments" | "inspect" | "copy" | null;
/**
 * What the reviewer found for a copy edit in the frame: shown on the page
 * ("applied"), already what the site says ("live"), the page changed under
 * it ("outdated"), its block is gone or can't hold copy ("missing"), or the
 * page keeps replacing the block's text and Redline stopped fighting it
 * ("unstable").
 */
export type TextEditFound = "applied" | "live" | "outdated" | "missing" | "unstable";
export type CommentFilter = "all" | "unread" | "mine" | "mentions" | "dev";
export type CommentSort = "newest" | "oldest" | "unread";

export interface HoverInfo {
  rect: Rect;
  label: string;
  box?: ReturnType<typeof import("./frame/dom").boxModel>;
}

/**
 * The page being reviewed. With Auto pages a reviewer can browse to an
 * address the project has no page for yet: that page is `pending` — shown
 * like any page, with an id of its own ("pending:<key>") that never reaches
 * the server, until the first markup adds it (lib/pages/ensure-client.ts).
 */
export type WorkspaceReview = PublicReview & { pending?: { key: string } };

export function isPending(r: { id: string } | null | undefined): boolean {
  return Boolean(r?.id.startsWith("pending:"));
}

/**
 * Why the overlays are paused while Auto pages browses: the frame is on
 * another website (`offsite`; `page` when the project has a page for that
 * exact address), or on the live site of a page that is frozen in Redline
 * (`frozen-live`, after "Back to the live site").
 */
export type AutoStop = { kind: "offsite"; url: string; page: { id: string; title: string } | null } | { kind: "frozen-live"; url: string; page: { id: string; title: string } };

export interface DraftPin {
  px: number;
  py: number;
  region: Rect | null;
  selector: string | null;
  fx: number;
  fy: number;
  element_label: string | null;
  /** the composer has text — don't discard on click-outside */
  dirty?: boolean;
  /** the page the draft was started on: it is saved there even if the site moved on under it */
  page?: WorkspaceReview;
}

export interface Toast {
  id: number;
  text: string;
  kind?: "info" | "error" | "success";
  action?: { label: string; onClick: () => void };
}

interface State {
  review: WorkspaceReview | null;
  /** the page the workspace was opened for (/r/<id>); its host is where Auto pages adds pages (D1) */
  home: PublicReview | null;
  /** the project's Auto pages switch (lib/pages/session.ts) */
  autoPages: boolean;
  /** the project's pages and their addresses (GET /api/projects/[id]/pages); null until loaded */
  pageIndex: PageIndex | null;
  /** what the frame shows; `n` counts loads (see FrameController.load) */
  frameTarget: { src: string; n: number } | null;
  /**
   * A saved state's frozen copy shown in a second frame beside the live one
   * (a tab of the page, see StateTabs): while it is set the live frame stays
   * loaded but hidden, and comes back as it was when "Page" is picked.
   */
  tabFrame: { src: string; n: number } | null;
  /** "Save this state as a tab" is open (⇧P): the tab strip shows, with the new tab to come */
  savingState: boolean;
  /** the site address the live frame is on now */
  siteUrl: string | null;
  autoStop: AutoStop | null;
  /** a frozen page reached while browsing shows its frozen copy; this is the live address it was reached at */
  frozenFrom: string | null;
  /**
   * With Auto pages: the page whose document the frame shows, as decided for
   * the address it is on. Null while that is undecided (a new address, the
   * page index still loading) or the frame is on no page (another website):
   * markup is drawn and made only while it is the page on screen.
   */
  frameOwner: string | null;
  viewOnly: boolean;
  comments: Comment[];
  shapes: Shape[];
  /** copy edits of this page, oldest first */
  textEdits: TextEdit[];
  textView: TextView;
  /** per edit id, what the last pass over the frame found (see lib/text-edits/apply) */
  textEditStatus: Record<string, TextEditFound>;
  /** a copy edit to point out on the page (Copy tab → Jump); `at` restarts the flash */
  textFlash: { id: string; at: number } | null;
  /** the signed-in account (null until /api/me answered) */
  me: Profile | null;
  /** the account's preferences (see lib/settings); {} until they are loaded */
  settings: UserSettings;
  viewer: Viewer;
  viewers: Viewer[]; // others present

  mode: Mode;
  panel: Panel;
  fullscreen: boolean;
  viewport: number;
  zoom: number;
  fitZoom: boolean;
  scroll: { x: number; y: number };
  docSize: { w: number; h: number };
  frameReady: boolean;
  frameError: string | null;
  navigatedAway: string | null;
  /** the site answered the reviewed page with its sign-in page (a redirect to a login form) */
  loginPage: boolean;
  /** what the proxy keeps for this account on the reviewed site (null until checked) */
  siteSession: SiteSessionState | null;
  /** run the reviewed site's own scripts (off = static render) */
  scripts: boolean;
  /** the page's hover/focus state is pinned (bridge "hover lock") */
  hoverLocked: boolean;
  layoutTick: number; // bump to re-anchor pins

  // comments
  showComments: boolean;
  showResolved: boolean;
  commentFilter: CommentFilter;
  commentSort: CommentSort;
  activeThread: string | null;
  draft: DraftPin | null;
  readAt: Record<string, string>; // thread id -> iso last read, or "!" + iso when marked unread
  /** generated "Compare with Figma" comments are shown */
  showDevComments: boolean;
  /** a screen recording is running for this composer ("draft" or a thread id) */
  recording: { target: string; startedAt: number } | null;
  uploading: { target: string; progress: number } | null;
  /** a finished recording waiting for its composer to pick it up */
  pendingRecording: { target: string; attachment: Attachment } | null;

  // inspect
  hover: HoverInfo | null;
  selected: ElementInfo | null;
  measureTarget: HoverInfo | null;
  deepSelect: boolean;

  // draw
  tool: ShapeType | "select";
  style: ShapeStyle;
  selectedShape: string | null;
  showOthersDrawings: boolean;

  toasts: Toast[];

  // actions
  set: (p: Partial<State>) => void;
  setMode: (m: Mode) => void;
  /** Shows a toast; returns its id (for dismissToast, e.g. to replace a progress toast with the result). */
  toast: (text: string, kind?: Toast["kind"], action?: Toast["action"]) => number;
  dismissToast: (id: number) => void;
  upsertComment: (c: Comment) => void;
  removeComment: (id: string) => void;
  upsertShape: (s: Shape) => void;
  removeShape: (id: string) => void;
  setTextEdits: (edits: TextEdit[]) => void;
  upsertTextEdit: (e: TextEdit) => void;
  removeTextEdit: (id: string) => void;
  setTextView: (v: TextView) => void;
  markRead: (threadId: string) => void;
  /** flag a thread to come back to — it shows as unread until opened again */
  markUnread: (threadId: string) => void;
  markAllRead: () => void;
  setSettings: (s: UserSettings) => void;
}

const READ_KEY = "redline:read:";

/** Pending pages added from this tab → their real id (lib/pages/session.ts fills it). */
export const adoptedIds = new Map<string, string>();

/**
 * Whether a row belongs to the page on screen. A request that returns after
 * the site moved on to another page (a resolve, an edit, a reaction, a late
 * realtime event) must not put its row into that page's lists — nor, through
 * them, into the page cache.
 */
function onScreen(s: { review: WorkspaceReview | null }, reviewId: string | null | undefined): boolean {
  return !s.review || !reviewId || s.review.id === reviewId || adoptedIds.get(reviewId) === s.review.id;
}
const byCreated = (a: { created_at: string }, b: { created_at: string }) => a.created_at.localeCompare(b.created_at);

/** Per-tab presence key; identity comes from the signed-in profile. */
function initialViewer(): Viewer {
  return { user_id: "", name: "", color: "#e2342b", avatar_url: null, key: Math.random().toString(36).slice(2, 10) };
}

export const useStore = create<State>((set, get) => ({
  review: null,
  home: null,
  autoPages: false,
  pageIndex: null,
  frameTarget: null,
  siteUrl: null,
  autoStop: null,
  frozenFrom: null,
  frameOwner: null,
  tabFrame: null,
  savingState: false,
  viewOnly: false,
  comments: [],
  shapes: [],
  textEdits: [],
  textView: "edited",
  textEditStatus: {},
  textFlash: null,
  me: null,
  settings: {},
  viewer: initialViewer(),
  viewers: [],

  mode: "browse",
  panel: "comments",
  fullscreen: false,
  viewport: 1440,
  zoom: 1,
  fitZoom: true,
  scroll: { x: 0, y: 0 },
  docSize: { w: 1440, h: 900 },
  frameReady: false,
  frameError: null,
  navigatedAway: null,
  loginPage: false,
  siteSession: null,
  scripts: true,
  hoverLocked: false,
  layoutTick: 0,

  showComments: true,
  showResolved: false,
  commentFilter: "all",
  commentSort: "newest",
  activeThread: null,
  draft: null,
  readAt: {},
  showDevComments: true,
  recording: null,
  uploading: null,
  pendingRecording: null,

  hover: null,
  selected: null,
  measureTarget: null,
  deepSelect: false,

  tool: "pen",
  style: { stroke: "#e2342b", width: 3, opacity: 1, fill: null, fontSize: 18 },
  selectedShape: null,
  showOthersDrawings: true,

  toasts: [],

  set: (p) => set(p),
  setMode: (m) =>
    set((s) => ({
      mode: m,
      panel: m === "inspect" ? "inspect" : m === "comment" ? "comments" : m === "text" ? "copy" : s.panel === "inspect" ? "comments" : s.panel,
      hover: null,
      measureTarget: null,
      draft: m === "comment" ? s.draft : null,
      selectedShape: m === "draw" ? s.selectedShape : null,
    })),
  toast: (text, kind = "info", action) => {
    const id = Date.now() + Math.random();
    set((s) => ({ toasts: [...s.toasts, { id, text, kind, action }] }));
    setTimeout(() => get().dismissToast(id), action ? 8000 : 3500);
    return id;
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
  upsertComment: (c) =>
    set((s) => {
      if (!onScreen(s, c.review_id)) return {};
      const i = s.comments.findIndex((x) => x.id === c.id);
      if (i === -1) return { comments: [...s.comments, c].sort((a, b) => a.created_at.localeCompare(b.created_at)) };
      const next = s.comments.slice();
      next[i] = c;
      return { comments: next };
    }),
  removeComment: (id) => set((s) => ({ comments: s.comments.filter((c) => c.id !== id && c.parent_id !== id) })),
  upsertShape: (sh) =>
    set((s) => {
      if (!onScreen(s, sh.review_id)) return {};
      const i = s.shapes.findIndex((x) => x.id === sh.id);
      if (i === -1) return { shapes: [...s.shapes, sh].sort((a, b) => a.z - b.z) };
      const next = s.shapes.slice();
      next[i] = sh;
      return { shapes: next };
    }),
  removeShape: (id) => set((s) => ({ shapes: s.shapes.filter((x) => x.id !== id) })),
  setTextEdits: (edits) => set({ textEdits: [...edits].sort(byCreated) }),
  upsertTextEdit: (e) =>
    set((s) => {
      if (!onScreen(s, e.review_id)) return {};
      // one edit per block: a row for the same selector under another id (a concurrent first save) is replaced
      const rest = s.textEdits.filter((x) => x.id !== e.id && !(x.review_id === e.review_id && x.selector === e.selector));
      return { textEdits: [...rest, e].sort(byCreated) };
    }),
  removeTextEdit: (id) => set((s) => ({ textEdits: s.textEdits.filter((x) => x.id !== id) })),
  setTextView: (textView) => set({ textView }),
  markRead: (threadId) => {
    const now = new Date().toISOString();
    set((s) => ({ readAt: { ...s.readAt, [threadId]: now } }));
    saveReads(get);
  },
  markUnread: (threadId) => {
    set((s) => ({ readAt: { ...s.readAt, [threadId]: "!" + new Date().toISOString() } }));
    saveReads(get);
  },
  markAllRead: () => {
    const now = new Date().toISOString();
    set((s) => {
      const readAt = { ...s.readAt };
      for (const c of s.comments) if (c.parent_id === null) readAt[c.id] = now;
      return { readAt };
    });
    saveReads(get);
  },
  setSettings: (settings) => set({ settings }),
}));

/** Read marks are ISO times; an unread mark is "!" + the time it was set. The later mark wins. */
export function laterRead(a: string, b: string | undefined): boolean {
  if (b === undefined) return true;
  return a.replace(/^!/, "") > b.replace(/^!/, "");
}

/** Whether a thread counts as unread for this viewer. */
export function isUnread(readAt: Record<string, string>, rootId: string, lastActivity: string, othersInvolved: boolean): boolean {
  const r = readAt[rootId];
  if (r?.startsWith("!")) return true; // deliberately marked unread
  return othersInvolved && (!r || r < lastActivity);
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
/** Keep the browser copy immediately and the account copy shortly after. */
function saveReads(get: () => State) {
  const rid = get().review?.id;
  // a page not in the project yet has nothing to keep read marks on
  if (!rid || isPending(get().review)) return;
  try {
    localStorage.setItem(READ_KEY + rid, JSON.stringify(get().readAt));
  } catch {
    /* ignore */
  }
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const st = get();
    if (!st.review || st.review.id !== rid) return;
    void import("./api").then(({ api }) => api.putReads(rid, st.readAt)).catch(() => {});
  }, 1200);
}

/** Merge the account's read state (from another device) into this tab's. */
export function mergeReads(remote: Record<string, string>) {
  useStore.setState((s) => {
    const readAt = { ...s.readAt };
    for (const [k, v] of Object.entries(remote)) if (laterRead(v, readAt[k])) readAt[k] = v;
    return { readAt };
  });
  const rid = useStore.getState().review?.id;
  if (rid && !isPending(useStore.getState().review)) {
    try {
      localStorage.setItem(READ_KEY + rid, JSON.stringify(useStore.getState().readAt));
    } catch {
      /* ignore */
    }
  }
}

/** Adopt the signed-in profile as this tab's identity. */
export function setMe(p: Profile) {
  useStore.setState((s) => ({ me: p, viewer: { ...s.viewer, user_id: p.id, name: p.name, color: p.color, avatar_url: p.avatar_url } }));
}

export function loadReadState(reviewId: string): Record<string, string> {
  try {
    const raw = localStorage.getItem(READ_KEY + reviewId);
    return raw ? (JSON.parse(raw) as Record<string, string>) : {};
  } catch {
    return {};
  }
}

/* selectors */
export const threadRoots = (comments: Comment[]) => comments.filter((c) => c.parent_id === null);
export const repliesOf = (comments: Comment[], id: string) => comments.filter((c) => c.parent_id === id);
