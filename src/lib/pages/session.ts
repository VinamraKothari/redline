"use client";

import { useEffect } from "react";
import { api } from "@/lib/api";
import type { PublicReview } from "@/lib/review";
import { RealtimeContext, startProjectChannel, startRealtime, type ProjectChannel } from "@/lib/realtime";
import { adoptedIds, isPending, loadReadState, mergeReads, useStore, type WorkspaceReview } from "@/lib/store";
import { frame } from "@/lib/frame/controller";
import { isSnapshotSrc, pageSrc, proxySrc, snapshotSrc } from "@/lib/frame/sources";
import { isSignInScreen } from "@/lib/frame/signin";
import type { Comment, Shape, TextEdit } from "@/lib/types";
import { hostOf } from "@/lib/util";
import { pageIdentity, pageKey, sameHost } from "./key";
import type { PageIndex, PageIndexRow } from "./listing";
import { pendingReview, resolvePage, reviewFromRow } from "./resolve";
import { pageTitle } from "./title";

/**
 * The workspace's page session (docs/auto-pages.md, "The workspace"). The
 * workspace is opened for one page (`home`, the /r/<id> of the route), but
 * with Auto pages on, the reviewer browses the whole site in it: every
 * address the frame reaches — a link, the address field, a single-page
 * app's router, Back and Forward — is looked up in the project's page index
 * and the workspace switches to that page (its comments, drawings, copy
 * edits, read marks, realtime channel, title and app URL) without touching
 * the frame. An address without a page becomes a *pending* page, added by
 * the first markup (ensure-client.ts). With Auto pages off, the frame
 * leaving the page shows the "You've left the reviewed page" banner, as
 * always.
 *
 * Browser history: every load gets a fresh iframe (FrameController.load),
 * which adds no history entry, so the host pushes one entry per site
 * navigation itself, carrying the address (`history.state.redline.site`);
 * Back and Forward load that address again. Moves inside a single-page app
 * are the frame's own entries, and Back steps through them natively.
 * The app URL is kept on the page shown with `history.replaceState`
 * (`/r/<id>`, or `/r/<last real page>?u=<address>` for a pending page),
 * which Next.js 16 takes as a same-tree restore: the workspace stays
 * mounted (tests/autopages.spec.ts proves it).
 */

interface Kept {
  review: WorkspaceReview;
  comments: Comment[];
  shapes: Shape[];
  textEdits: TextEdit[];
}

/** what was on screen for recently shown pages, so pins come back at once (the server's answer follows) */
const cache = new Map<string, Kept>();
const CACHE_MAX = 30;
/** the last page of the project shown (not pending): the app URL of a pending page names it */
let lastRealId: string | null = null;
/** the last address on the start website, for "Back" from another site */
let lastOnSite: string | null = null;
/** the address whose page is frozen but which the reviewer chose to see live ("Back to the live site") */
let liveOver: string | null = null;
/** the page the reviewer picked in the page switcher: it wins over a duplicate at the same address */
let preferId: string | null = null;
/** the document in the frame: what was asked for, where the site answered from, whether the reviewer moved on inside it, and whether it is a sign-in form standing in for the page */
let landing: { requested: string; landed: string; moved: boolean; login?: boolean } | null = null;
/** a redirect's target, to record as another address of the page once the document is known not to be a sign-in form */
let pendingAlias: { url: string; id: string } | null = null;
/** how the next page-data load goes: "skip" for a page just added (what is on screen is all there is), "union" for one someone else added meanwhile */
let nextLoad: { id: string; how: "skip" | "union" } | null = null;
/** pages added from this tab lately: an index fetched before they existed must not forget them */
const added = new Map<string, { row: PageIndexRow; at: number }>();
/** a local flip of the switch, so a poll answered before it doesn't flip it back */
let switchedAt = 0;
let channel: ProjectChannel | null = null;
/** an address the frame reached before the page index had loaded: followed once it has */
let deferred: { url: string; info: { requested?: string; self?: boolean } } | null = null;

const st = () => useStore.getState();

/** Auto pages is on for this project (and the database has it). */
export function autoOn(): boolean {
  return st().autoPages;
}

/** May this person add pages: an editor or admin, not in a view-only session. */
export function canAddPages(): boolean {
  const s = st();
  return !s.viewOnly && Boolean(s.home) && s.home!.role !== "view";
}

/** On the website the review started on (D1): the start page's exact host, `www.` ignored. */
export function onStartSite(url: string): boolean {
  const home = st().home;
  const a = pageIdentity(url);
  const b = home ? pageIdentity(home.url) : null;
  return Boolean(a && b && a.host === b.host);
}

/** pending pages added from this tab → their real id: a gesture bound to the pending page is still on it */
const adopted = adoptedIds;

/**
 * The page markup made right now belongs to: the page on screen — with Auto
 * pages only while the frame is that page's document (follow has decided it
 * for the address the frame is on). Null while that is undecided or the
 * frame is on another website; every write path asks this (or binds the
 * page when its gesture starts) and never takes "whatever is current at
 * save time".
 */
export function pageInFrame(): WorkspaceReview | null {
  const s = st();
  const r = s.review;
  if (!r) return null;
  if (!autoOn()) return r;
  return s.frameOwner === r.id && !s.navigatedAway ? r : null;
}

/** Whether the page on screen is still the page `boundId` (a gesture started on), also after that page was added. */
export function stillOn(boundId: string): boolean {
  const id = st().review?.id;
  return Boolean(id && (id === boundId || adopted.get(boundId) === id));
}

const project = () => {
  const home = st().home!;
  return { id: home.project_id!, role: home.role };
};
/** The frame shown is a stored copy: a saved state's tab, or a frozen or uploaded page. */
const framesSnapshot = () => Boolean(st().tabFrame) || isSnapshotSrc(st().frameTarget?.src);
/** What the frame on screen shows (a tab's copy over the live frame, else the live frame's). */
const shownSrc = () => st().tabFrame?.src ?? st().frameTarget?.src;

/* ── start ──────────────────────────────────────────────────────────────── */

/**
 * The workspace opened `initial` (/r/<id>; `openAt` from `?u=`, an address
 * on its site the reviewer was browsing when the tab was reloaded).
 */
export function startSession(initial: PublicReview, opts: { openAt: string | null; autoPages: boolean }) {
  cache.clear();
  added.clear();
  adopted.clear();
  liveKept = null;
  movedWhileHidden = false;
  lastRealId = initial.id;
  liveOver = preferId = null;
  landing = pendingAlias = nextLoad = deferred = null;
  const s = st();
  // Where to open: `?u=`, else the address this history entry was on (Back to the workspace after
  // "Open …" of another website's page, or a reload), else the page itself.
  const remembered = (history.state as { redline?: { site?: string } } | null)?.redline?.site;
  const fromHistory = remembered && sameHost(remembered, initial.url) ? remembered : null;
  const at = opts.autoPages && initial.mode === "live" ? opts.openAt || fromHistory : null;
  const site = initial.mode === "upload" ? null : at || initial.url;
  lastOnSite = site;
  s.set({ home: initial, autoPages: opts.autoPages, siteUrl: initial.mode === "live" ? site : null, autoStop: null, frozenFrom: null, frameOwner: initial.mode === "live" ? null : initial.id, pageIndex: s.pageIndex?.project.id === initial.project_id ? s.pageIndex : null });
  if (site) markEntry(site);
  if (initial.kind === "state" && initial.parent_review_id) {
    // a tab opened directly (its link, the project page's chip): its copy now, the live page only once
    // "Page" is picked (openPageTab)
    s.set({ frameTarget: null });
    lastRealId = initial.parent_review_id;
    liveKept = null;
    frame().showTab(snapshotSrc(initial));
  } else frame().load(pageSrc(initial, s.scripts, at));
}

/**
 * Put the frame's address on the workspace's first history entry, so Back
 * to it shows that address again (see popstate below).
 *
 * The contract with Next.js 16's app router: an entry it owns carries
 * `__NA` (and its route tree) in `history.state`; Back or Forward to an entry
 * without `__NA` reloads the whole page. Its patched `pushState` and
 * `replaceState` copy those fields into state that lacks them — but the patch
 * is installed in an effect of the router itself, which runs after this
 * component's first effects, and the first entry gets its `__NA` only then.
 * So this waits until the entry is marked, then merges into it (a merged
 * `__NA` passes Next's patch untouched; the URL is unchanged). If the mark
 * never comes (no app router), the address is written after two seconds
 * anyway. tests/autopages.spec.ts ("following a link") goes Back to this
 * entry and checks that the workspace was neither reloaded nor rebuilt.
 */
function markEntry(site: string) {
  let tries = 0;
  const attempt = () => {
    const state = history.state as { __NA?: boolean; redline?: unknown } | null;
    if (!state?.__NA && tries++ < 40) {
      setTimeout(attempt, 50);
      return;
    }
    history.replaceState({ ...state, redline: { site: st().siteUrl || site } }, "", location.href);
  };
  attempt();
}

/**
 * Before leaving the workspace for another review (the off-site banner's
 * "Open …"): Back to this entry returns to the last address on the start
 * website, not to the other website.
 */
export function rememberSiteForBack() {
  if (!lastOnSite) return;
  history.replaceState({ ...(history.state as object | null), redline: { site: lastOnSite } }, "", location.href);
}

/* ── loading addresses ──────────────────────────────────────────────────── */

/** A history entry for a site navigation the host makes (the frame's own loads add none). */
function pushEntry(url: string) {
  history.pushState({ redline: { site: url } }, "", location.pathname + location.search);
}

/**
 * Show `url` (a site address) in the frame. With Auto pages a frozen page's
 * address opens its frozen copy straight away (D7) instead of the live site
 * first.
 */
export function loadSite(url: string, opts: { push?: boolean } = {}) {
  if (opts.push !== false) pushEntry(url);
  const s = st();
  if (autoOn() && onStartSite(url) && s.pageIndex) {
    const key = pageKey(url);
    const row = key !== liveOver ? resolvePage(s.pageIndex, key, preferred()) : null;
    if (row?.mode === "frozen") return openFrozen(row, url);
  }
  frame().load(proxySrc(url, s.scripts));
}

/** The page asked for a navigation (a link, a GET form, `location.href`, `window.open`). */
export function navigateFrame(url: string, how: "here" | "new-tab" | "popup") {
  const s = st();
  const here = how === "here" || (how === "new-tab" && autoOn() && onStartSite(url));
  if (!here) {
    window.open(url, "_blank", "noopener");
    return;
  }
  if (how === "new-tab") s.toast("Opened here instead of a new tab.");
  // a link in a saved state's copy: browsing goes on live, on the page the tab belongs to — the tab is left
  if (s.tabFrame) leaveTab();
  if (!autoOn()) {
    // Auto pages off: today's behaviour — the banner says the frame left the reviewed page
    s.set({ navigatedAway: url, draft: null });
  } else if (s.draft && !s.draft.dirty) {
    s.set({ draft: null });
  }
  loadSite(url);
}

/** R, or the banners' Back / Retry: the address the frame is on now (Auto pages), else the reviewed page. */
export function reloadFrame() {
  const s = st();
  const r = s.review;
  if (!r) return;
  // a tab: its copy again
  if (s.tabFrame) return frame().showTab(s.tabFrame.src);
  if (!autoOn()) {
    s.set({ navigatedAway: null, autoStop: null });
    frame().load(pageSrc(r, s.scripts));
    return;
  }
  if (framesSnapshot() && r.mode !== "live") return frame().load(snapshotSrc(r));
  frame().load(proxySrc(s.navigatedAway || s.siteUrl || r.url, s.scripts));
}

/** Site scripts on or off (⇧J): the same address again, rendered the other way. */
export function toggleScripts() {
  const s = st();
  if (s.review?.mode !== "live" && !autoOn()) return;
  s.set({ scripts: !s.scripts });
  reloadFrame();
}

/** "Back" on the other-website banner: the last address on the start website. */
export function backToSite() {
  const s = st();
  const url = lastOnSite || s.home?.url;
  if (url) loadSite(url);
}

/** A browser without the Navigation API let the page leave for its real origin after signing in: load it here again. */
export function reloadEscaped() {
  const s = st();
  const r = s.review;
  if (!r) return;
  s.set({ navigatedAway: null, autoStop: null });
  frame().load(proxySrc(autoOn() ? s.siteUrl || r.url : r.url, s.scripts));
}

/** The page's own scripts crashed: the same address as a static render. */
export function reloadStatic() {
  const s = st();
  const url = s.navigatedAway || (autoOn() ? s.siteUrl : null) || s.review?.url;
  s.set({ scripts: false });
  if (url) frame().load(proxySrc(url, false));
}

/* ── following the frame ────────────────────────────────────────────────── */

/** Pages that win over a duplicate at the same address: the one picked, the one on screen, the one opened. */
function preferred(): string[] {
  const s = st();
  return [preferId, s.review && !isPending(s.review) ? s.review.id : null, s.home?.id].filter((x): x is string => Boolean(x));
}

/** The title a page that isn't in the project yet goes by: the frame's, as Auto pages would name it. */
function liveTitle(url: string): string {
  const doc = frame().doc;
  const meta = (p: string) => doc?.querySelector<HTMLMetaElement>(`meta[property="${p}"]`)?.content ?? null;
  return pageTitle({ docTitle: doc?.title, ogSiteName: meta("og:site_name"), ogTitle: meta("og:title"), h1: doc?.querySelector("h1")?.textContent ?? null, url });
}

/** The same page for the banner of Auto pages off: origin and path — a login sends people back with `?from=login`, a hash or a trailing slash. */
export function samePage(a: string, b: string): boolean {
  const norm = (u: string) => {
    try {
      const x = new URL(u);
      return x.origin + x.pathname.replace(/\/$/, "");
    } catch {
      return u;
    }
  };
  return norm(a) === norm(b);
}

/**
 * A new document started in the frame (the bridge's first message) —
 * including ones the host never asked for: a form the browser submitted, a
 * redirect after a login. `alreadyLoaded`: a late hello from the document
 * that has loaded already.
 */
export function onDocument(url: string, finalUrl: string, alreadyLoaded: boolean) {
  const s = st();
  landing = { requested: url, landed: finalUrl, moved: false };
  pendingAlias = null;
  // a new document is starting: whatever pointed into the old one is stale until it has loaded
  if (s.frameReady && !alreadyLoaded) s.set({ frameReady: false, hover: null, selected: null, measureTarget: null });
  const snapshot = framesSnapshot();
  if (!snapshot) s.set({ siteUrl: finalUrl });
  if (autoOn()) {
    // a frozen copy is the copy of the page on screen (only it is ever loaded); browsing goes on from its links
    if (snapshot) s.set({ frameOwner: s.review?.id ?? null });
    else {
      // until follow has decided whose document this is, nothing may be drawn on it or saved from it
      s.set({ frameOwner: null, loginPage: false });
      follow(finalUrl, { requested: url });
    }
    preferId = null;
    return;
  }
  // Auto pages off: keep the banner honest — landing back on the reviewed page (the usual end of a login) brings the comments back
  const home = s.review?.url;
  if (!home) return;
  if (samePage(url, home) || samePage(finalUrl, home)) {
    if (s.navigatedAway) s.set({ navigatedAway: null });
    return;
  }
  if (s.navigatedAway && (samePage(s.navigatedAway, url) || samePage(s.navigatedAway, finalUrl))) return;
  s.set({ navigatedAway: finalUrl || url, draft: null });
}

/** The document moved to another address by itself (a router, a hash route, Back inside the site). */
export function onLocation(url: string, touched: boolean, kind: string) {
  const s = st();
  if (framesSnapshot()) return;
  s.set({ siteUrl: url });
  // Back to this entry from another site shows this address; the state alone changes (Next's own fields kept, so it doesn't re-route)
  history.replaceState({ ...(history.state as object | null), redline: { site: url } }, "", location.href);
  if (!autoOn()) return;
  // before anyone used the page, a move is the site settling on its own address (a canonical path on boot)
  const self = !touched && kind !== "pop";
  if (landing && !self) landing.moved = true;
  s.set({ frameOwner: null });
  follow(url, { self });
}

/** The document renamed itself: a page not in the project yet takes the new name. */
export function onTitle() {
  const s = st();
  const r = s.review;
  if (!autoOn() || !r || !isPending(r) || framesSnapshot()) return;
  const url = frame().currentUrl() ?? s.siteUrl ?? r.url;
  if (pageKey(url) !== r.pending?.key) return;
  const title = liveTitle(url);
  if (title !== r.title) {
    s.set({ review: { ...r, title } });
    document.title = `${title} — Redline`;
  }
}

/**
 * The frame's document has loaded. A redirect that ended on a sign-in form
 * is the page that was asked for, never the form (and not another address
 * of it); any other redirect target becomes another address of the page.
 */
export function onFrameReady() {
  // back on the live frame after a tab: it may have moved on by itself while it was hidden
  if (movedWhileHidden && !st().tabFrame) {
    movedWhileHidden = false;
    const now = frame().currentUrl();
    const was = st().siteUrl;
    if (now && was && pageKey(now) !== pageKey(was)) onLocation(now, true, "push");
  }
  settleLanding();
  onTitle();
}

/** The document shows a sign-in form (a password field). */
function showsSignIn(): boolean {
  try {
    return !framesSnapshot() && isSignInScreen(frame().doc);
  } catch {
    return false;
  }
}

/**
 * Once the document and the page index are both there: a redirect (or the
 * site's own move) that ended on a sign-in form is looked at again — the page
 * is the one that was asked for (follow) — and the address a redirect landed
 * on is recorded as another address of the page, a second later and only if
 * no sign-in form has turned up by then (a client-side guard sends people to
 * /login after its scripts ran).
 */
function settleLanding() {
  const s = st();
  if (!autoOn() || !landing || framesSnapshot() || s.navigatedAway || !s.frameReady || !s.pageIndex) return;
  if (showsSignIn() && !landing.login) {
    follow(frame().currentUrl() ?? s.siteUrl ?? landing.landed, { requested: landing.requested });
    return;
  }
  const alias = pendingAlias;
  const doc = landing;
  if (!alias) return;
  setTimeout(() => {
    if (pendingAlias !== alias || landing !== doc || doc.login || doc.moved || !st().frameReady || showsSignIn()) return;
    pendingAlias = null;
    recordAlias(alias.url, alias.id);
  }, 1000);
}

/** A page's name as this tab knows it last (renamed after the site since the index was fetched). */
function titleOf(row: PageIndexRow): string {
  const s = st();
  return s.review?.id === row.id ? s.review.title : (cache.get(row.id)?.review.title ?? row.title);
}

/**
 * A page changed here — renamed after the site once it loaded, frozen or
 * unfrozen: the index (and so the menus and the next lookup) says so at
 * once. An unfrozen page is the live page of its address again.
 */
export function notePage(r: Pick<PublicReview, "id" | "url" | "title" | "mode" | "snapshot_path">) {
  if (r.mode === "live" && liveOver === pageKey(r.url)) liveOver = null;
  // what is kept of it off screen too (a page renamed by its first load while a tab of it was opened)
  const kept = cache.get(r.id);
  if (kept) cache.set(r.id, { ...kept, review: { ...kept.review, title: r.title, mode: r.mode, snapshot_path: r.snapshot_path } });
  const ix = st().pageIndex;
  const row = ix?.pages.find((x) => x.id === r.id);
  if (!ix || !row || (row.title === r.title && row.mode === r.mode && row.snapshot_path === r.snapshot_path)) return;
  st().set({ pageIndex: { ...ix, pages: ix.pages.map((x) => (x.id === r.id ? { ...x, title: r.title, mode: r.mode, snapshot_path: r.snapshot_path } : x)) } });
}

/** What the index row becomes on screen: what was on screen for it before, else the row itself until its data loads. */
function fromRow(row: PageIndexRow): WorkspaceReview {
  return cache.get(row.id)?.review ?? reviewFromRow(row, project(), st().me?.id ?? null);
}

/**
 * The frame is on `url` now: switch to its page. `requested`: the address
 * the document was asked for (a redirect or a boot-time move landed
 * elsewhere); `self`: the site moved its own address before anyone used it.
 */
function follow(url: string, info: { requested?: string; self?: boolean }) {
  const s = st();
  const home = s.home;
  if (!home) return;
  const keepDraft = s.draft?.dirty ? s.draft : null;
  if (!onStartSite(url)) {
    pendingAlias = null;
    // D1: another website — nothing is matched or added; an existing page there can still be opened
    const row = s.pageIndex ? resolvePage(s.pageIndex, pageKey(url)) : null;
    s.set({ navigatedAway: url, autoStop: { kind: "offsite", url, page: row ? { id: row.id, title: titleOf(row) } : null }, frozenFrom: null, draft: keepDraft, frameOwner: null });
    return;
  }
  lastOnSite = url;
  const key = pageKey(url);
  if (liveOver && key !== liveOver) liveOver = null;
  const index = s.pageIndex;
  // No index yet (it is on its way): wait for it. The page on screen stays, but the frame isn't its
  // document until then (frameOwner stays empty): no pins, no tools, no renaming.
  if (!index) {
    deferred = { url, info };
    return;
  }
  // A sign-in form claims no address of its own: no alias ever leads to a page while one is shown.
  const signIn = showsSignIn();
  const pick = (k: string | null) => resolvePage(index, k, preferred(), { aliases: !signIn });
  // The address this document was asked for — while the reviewer hasn't moved on inside it — is the
  // page: a redirect (/old-shop → /shop) or the site's own move on arrival (/boot → /collections/all)
  // lands elsewhere, but the reviewer asked for that page, even when the other address has a page too.
  const asked = landing && !landing.moved && (info.requested || info.self) ? landing.requested : null;
  const askedKey = asked ? pageKey(asked) : null;
  let row: PageIndexRow | null = null;
  let standIn = false;
  if (asked && askedKey !== key) {
    row = pick(askedKey);
    if (signIn) {
      // a sign-in screen standing in for the page asked for: that page, never the form (and no alias)
      standIn = true;
      if (landing) landing.login = true;
      pendingAlias = null;
    } else if (row && !pick(key)) {
      pendingAlias = { url, id: row.id };
      queueMicrotask(settleLanding);
    }
  }
  if (!row && !standIn) row = pick(key);
  if (row && row.mode === "frozen") {
    if (key === liveOver || standIn) {
      s.set({ navigatedAway: url, autoStop: { kind: "frozen-live", url, page: { id: row.id, title: titleOf(row) } }, draft: keepDraft, frameOwner: null });
      return;
    }
    return openFrozen(row, url);
  }
  if (row) switchTo(fromRow(row));
  else if (standIn) switchTo(pendingReview(asked!, pageTitle({ url: asked! }), project(), s.viewport));
  else switchTo(pendingReview(url, liveTitle(url), project(), s.viewport));
  if (standIn) st().set({ loginPage: true });
}

/**
 * D7: a page frozen in place, reached while browsing, shows its frozen copy;
 * browsing pauses there ("Back to the live site" carries on).
 */
function openFrozen(row: PageIndexRow, liveUrl: string) {
  switchTo(fromRow(row));
  const s = st();
  s.set({ frozenFrom: liveUrl, siteUrl: liveUrl, frameOwner: row.id });
  frame().load(snapshotSrc(s.review!));
}

/* ── tabs (saved states) ────────────────────────────────────────────────── */

/** The live frame's load (`n`) and the page whose document it held when a tab was opened over it. */
let liveKept: { n: number; pageId: string } | null = null;
/** the live frame was hidden behind a tab: when it shows again, see whether it moved meanwhile */
let movedWhileHidden = false;

/** A tab was just saved: the strip shows it at once (the server's index says the same at its next refresh). */
export function addTab(tab: PublicReview) {
  const parent = st().pageIndex?.pages.find((r) => r.id === tab.parent_review_id);
  indexAdd(tab, parent?.folder_path ?? [], false);
}

/** What the workspace last knew of a page it showed (its name as the page's own document gave it, say). */
export function knownPage(id: string): WorkspaceReview | null {
  const s = st();
  if (s.review?.id === id) return s.review;
  return cache.get(id)?.review ?? (s.home?.id === id ? s.home : null);
}

/** The page whose tabs the strip shows: the page on screen, or the page of the tab on screen. */
export function tabsPageOf(r: Pick<PublicReview, "id" | "kind" | "parent_review_id"> | null | undefined): string | null {
  if (!r || isPending(r)) return null;
  return r.kind === "state" && r.parent_review_id ? r.parent_review_id : r.id;
}

/**
 * Show a saved state (a tab of the page): its frozen copy in the second
 * frame and its markup — a tab is a review like any page, so the same
 * switch as browsing (switchTo). The live frame stays loaded underneath.
 */
export function openTab(tab: PublicReview | PageIndexRow) {
  const s = st();
  const review = "role" in tab ? tab : fromRow(tab);
  if (!s.tabFrame && s.frameTarget && s.review) liveKept = { n: s.frameTarget.n, pageId: autoOn() ? (s.frameOwner ?? s.review.id) : s.review.id };
  // a hover held with H on the live page is let go before it is hidden: nothing would show it is
  // held when "Page" brings the page back, and a later ⇧P or ⇧F would capture it unasked (the frame
  // is still the live one here — the tab's frame is attached once it renders)
  if (!s.tabFrame && s.hoverLocked) frame().lockHover(false);
  switchTo(review);
  frame().showTab(snapshotSrc(review));
}

/**
 * "Page": the page itself again. The live frame comes back exactly as it was
 * — scrolled, a drawer open, signed in — when it still holds this page;
 * otherwise (the tab was opened directly, or the site moved on) the page is
 * loaded, live or as its frozen copy.
 */
export function openPageTab(pageId: string) {
  const s = st();
  const row = s.pageIndex?.pages.find((r) => r.id === pageId);
  const page = cache.get(pageId)?.review ?? (row ? fromRow(row) : s.home?.id === pageId ? s.home : null);
  if (!page) return;
  const kept = liveKept;
  liveKept = null;
  switchTo(page);
  if (kept && s.frameTarget && kept.n === s.frameTarget.n && kept.pageId === pageId) {
    movedWhileHidden = true;
    frame().hideTab();
    return;
  }
  frame().load(page.mode === "live" ? proxySrc(page.url, s.scripts) : snapshotSrc(page));
}

/** Off the tab, onto its page, before the live frame is sent somewhere else (a link in the tab's copy). */
function leaveTab() {
  const s = st();
  const pageId = tabsPageOf(s.review);
  liveKept = null;
  const row = pageId ? s.pageIndex?.pages.find((r) => r.id === pageId) : null;
  const page = pageId ? (cache.get(pageId)?.review ?? (row ? fromRow(row) : s.home?.id === pageId ? s.home : null)) : null;
  if (page && page.id !== s.review?.id) switchTo(page);
}

/** "Back to the live site" on a frozen page reached while browsing. */
export function backToLive() {
  const url = st().frozenFrom;
  if (!url) return;
  liveOver = pageKey(url);
  st().set({ frozenFrom: null });
  loadSite(url);
}

/** "Show frozen version" while on the live site of a frozen page. */
export function showFrozen() {
  const s = st();
  const stop = s.autoStop;
  if (stop?.kind !== "frozen-live" || !s.pageIndex) return;
  const row = s.pageIndex.pages.find((r) => r.id === stop.page.id);
  liveOver = null;
  if (row) openFrozen(row, stop.url);
}

/** The page switcher picked a page of this website: show it here, without leaving the workspace. */
export function openPage(row: PageIndexRow) {
  preferId = row.id;
  if (row.mode === "frozen") {
    pushEntry(row.url);
    liveOver = null;
    return openFrozen(row, row.url);
  }
  loadSite(row.url);
}

/* ── switching the page on screen ───────────────────────────────────────── */

function remember(r: WorkspaceReview) {
  const s = st();
  cache.delete(r.id);
  cache.set(r.id, { review: r, comments: s.comments, shapes: s.shapes, textEdits: s.textEdits });
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
}

/**
 * Show `next` as the page being reviewed: its markup (from the cache first,
 * then the server's), read marks, realtime channel and presence, the tab's
 * title and the app URL. A draft with text stays open and keeps its page.
 */
export function switchTo(next: WorkspaceReview) {
  const s = st();
  const cur = s.review;
  if (cur?.id === next.id) {
    // the same page again — a pending page's address may differ in what identity ignores (a "?")
    s.set({ review: isPending(cur) ? { ...cur, url: next.url, title: next.title } : cur, navigatedAway: null, autoStop: null, frameOwner: cur.id });
    syncAppUrl();
    return;
  }
  if (cur) remember(cur);
  const kept = cache.get(next.id);
  s.set({
    review: isPending(next) && kept ? { ...kept.review, url: next.url, title: next.title } : next,
    comments: kept?.comments ?? [],
    shapes: kept?.shapes ?? [],
    textEdits: kept?.textEdits ?? [],
    textEditStatus: {},
    readAt: isPending(next) ? {} : loadReadState(next.id),
    viewers: [],
    activeThread: null,
    selected: null,
    hover: null,
    measureTarget: null,
    selectedShape: null,
    textFlash: null,
    draft: s.draft?.dirty ? s.draft : null,
    navigatedAway: null,
    autoStop: null,
    frozenFrom: null,
    // the frame's document is this page's now (follow decided); a sign-in stand-in says so again after
    frameOwner: next.id,
    loginPage: false,
  });
  // (a pending page's app URL names the last page — a tab's page rather than the tab)
  if (!isPending(next)) lastRealId = next.kind === "state" && next.parent_review_id ? next.parent_review_id : next.id;
  syncAppUrl();
}

/** The app URL and the tab's title name the page on screen (`?mode=view` of a share link is kept). */
function syncAppUrl() {
  const s = st();
  const r = s.review;
  if (!r) return;
  document.title = `${r.title} — Redline`;
  const path = `/r/${isPending(r) ? lastRealId : r.id}`;
  const params = new URLSearchParams();
  if (new URLSearchParams(location.search).get("mode") === "view") params.set("mode", "view");
  // a pending page's own address (a sign-in screen standing in for it is somewhere else)
  if (isPending(r)) params.set("u", r.url);
  // still the page the route opened, with its address: leave a ?c= or ?copy= link alone
  if (!isPending(r) && path === location.pathname && !new URLSearchParams(location.search).has("u")) return;
  const qs = params.toString();
  history.replaceState({ redline: { site: s.siteUrl || r.url } }, "", path + (qs ? `?${qs}` : ""));
}

/**
 * A pending page was just added (ensure-client.ts): it is that page from now
 * on — on screen if it still is, else for when the reviewer comes back.
 * Drafts started on it go to it, and the project learns of the new page.
 */
export function adoptCreated(ref: WorkspaceReview, real: PublicReview, existing: boolean, folders: { name: string }[]) {
  const s = st();
  adopted.set(ref.id, real.id);
  const stamp = <T extends { review_id: string }>(x: T): T => (x.review_id === ref.id ? { ...x, review_id: real.id } : x);
  const row = indexAdd(real, folders.map((f) => f.name), true);
  const kept = cache.get(ref.id);
  if (kept) {
    cache.delete(ref.id);
    cache.set(real.id, { review: real, comments: kept.comments, shapes: kept.shapes.map(stamp), textEdits: kept.textEdits.map(stamp) });
  }
  const draft = s.draft?.page?.id === ref.id ? { ...s.draft, page: real } : s.draft;
  if (s.review?.id === ref.id) {
    nextLoad = { id: real.id, how: existing ? "union" : "skip" };
    lastRealId = real.id;
    s.set({ review: real, draft, shapes: s.shapes.map(stamp), textEdits: s.textEdits.map(stamp), frameOwner: s.frameOwner === ref.id ? real.id : s.frameOwner });
    syncAppUrl();
  } else if (draft !== s.draft) s.set({ draft });
  // where the document was asked for and where the site answered from, when the site itself (a redirect,
  // a canonical address on boot) moved it here before anyone moved on: other addresses of the new page
  if (landing && !landing.moved && !landing.login && !showsSignIn() && s.review?.id === ref.id) {
    for (const url of new Set([landing.requested, landing.landed])) if (pageKey(url) !== row.key && onStartSite(url)) recordAlias(url, real.id);
  }
  channel?.announce();
  if (!existing) {
    void import("@/lib/thumbnail").then(({ captureThumbnail }) => captureThumbnail(real.id)).catch(() => {});
    s.toast(folders.length ? `Added “${real.title}” to ${folders.map((f) => f.name).join(" › ")}.` : `Added “${real.title}” to the project.`, "success");
  }
}

/** A review as a row of the page index (a page just added, a tab just saved). */
function rowOf(r: PublicReview, folderPath: string[]): PageIndexRow {
  const state = r.kind === "state";
  return {
    id: r.id,
    url: r.url,
    title: r.title,
    key: pageKey(r.url),
    matchable: !state,
    folder_id: r.folder_id ?? null,
    folder_path: folderPath,
    mode: r.mode,
    snapshot_path: r.snapshot_path,
    default_viewport: r.default_viewport,
    created_by_id: r.created_by_id,
    kind: r.kind ?? "page",
    parent_review_id: r.parent_review_id ?? null,
    auto_created: Boolean(r.auto_created),
    open: 0,
    thumbnail_url: r.thumbnail_url,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

/** Put a review into the page index at once (and keep it there until the server's index knows it). `claims`: it owns its address. */
function indexAdd(r: PublicReview, folderPath: string[], claims: boolean): PageIndexRow {
  const s = st();
  const row = rowOf(r, folderPath);
  if (s.pageIndex && !s.pageIndex.pages.some((p) => p.id === r.id)) {
    added.set(r.id, { row, at: Date.now() });
    s.set({ pageIndex: { ...s.pageIndex, pages: [row, ...s.pageIndex.pages], keys: claims && row.key ? { ...s.pageIndex.keys, [row.key]: r.id } : s.pageIndex.keys } });
  }
  return row;
}

/** Change a row of the page index here (a tab renamed, made a separate page) until the server's index says the same. */
export function indexUpdate(id: string, patch: Partial<PageIndexRow>) {
  const ix = st().pageIndex;
  if (ix) st().set({ pageIndex: { ...ix, pages: ix.pages.map((r) => (r.id === id ? { ...r, ...patch } : r)) } });
}

/** A tab was deleted: gone from the index (and the cache) here at once. */
export function indexRemove(id: string) {
  const ix = st().pageIndex;
  added.delete(id);
  cache.delete(id);
  if (ix) st().set({ pageIndex: { ...ix, pages: ix.pages.filter((r) => r.id !== id) } });
}

/** Record `url` as another address of the page (editors only; an address that has a page keeps it). */
function recordAlias(url: string, reviewId: string) {
  const s = st();
  const key = pageKey(url);
  if (!canAddPages() || !autoOn() || !key || !s.home?.project_id || s.pageIndex?.keys[key]) return;
  api.pages
    .alias(s.home.project_id, url, reviewId)
    .then(({ review_id }) => {
      const ix = st().pageIndex;
      if (ix) st().set({ pageIndex: { ...ix, keys: { ...ix.keys, [key]: review_id } } });
    })
    .catch(() => {});
}

/* ── the switch ─────────────────────────────────────────────────────────── */

/** The project's switch changed (here, or in another tab, by an admin). */
function onSwitched(on: boolean) {
  const s = st();
  // the index is looked at more often while the switch is on
  channel?.reschedule();
  if (on) {
    if (s.siteUrl && !framesSnapshot()) {
      s.set({ navigatedAway: null });
      follow(s.siteUrl, {});
    }
    return;
  }
  // back to today's behaviour: the last real page is the reviewed one; any other address shows the banner
  if (isPending(s.review) || s.autoStop) {
    const away = s.navigatedAway || s.siteUrl;
    if (isPending(s.review)) switchTo(cache.get(lastRealId ?? "")?.review ?? s.home!);
    st().set({ navigatedAway: away, autoStop: null, frozenFrom: null });
  }
}

/** ⇧A or the top bar's switch (admins): Auto pages on or off for everyone in the project. */
export async function setAutoPages(on: boolean) {
  const s = st();
  const projectId = s.home?.project_id;
  if (!projectId || s.home?.role !== "admin" || s.viewOnly || !s.pageIndex?.features.auto) return;
  switchedAt = Date.now();
  s.set({ autoPages: on });
  onSwitched(on);
  try {
    await api.setAutoPages(projectId, on);
    channel?.announce();
    st().toast(on ? "Auto pages on — browse the site; pages are added when someone comments." : "Auto pages off — pages are only added by hand.", "success");
  } catch (e) {
    switchedAt = Date.now();
    st().set({ autoPages: !on });
    onSwitched(!on);
    st().toast((e as Error).message, "error");
  }
}

/** A fresh index from the server: who owns which address now, and the switch. */
function applyIndex(ix: PageIndex) {
  const s = st();
  // pages added here a moment ago that the answer doesn't know yet
  const now = Date.now();
  for (const [id, a] of added) if (now - a.at > 120_000 || ix.pages.some((p) => p.id === id)) added.delete(id);
  const pages = [...[...added.values()].map((a) => a.row), ...ix.pages];
  const keys = { ...ix.keys };
  for (const a of added.values()) if (a.row.key && !keys[a.row.key]) keys[a.row.key] = a.row.id;
  const settled = now - switchedAt > 5000;
  const on = settled ? ix.auto_pages : s.autoPages;
  s.set({ pageIndex: { ...ix, pages, keys, auto_pages: on }, autoPages: on });
  if (on !== s.autoPages) return onSwitched(on);
  // the first index: follow where the frame got to meanwhile
  const wait = deferred;
  deferred = null;
  if (wait && on && st().siteUrl === wait.url) {
    follow(wait.url, wait.info);
    settleLanding();
    return;
  }
  // someone else added the page on screen: switch to it, and their pins appear
  const r = st().review;
  if (on && r && isPending(r)) {
    const row = resolvePage(st().pageIndex!, r.pending!.key, preferred());
    if (row && row.mode !== "frozen") switchTo(fromRow(row));
  }
}

/* ── the hook ───────────────────────────────────────────────────────────── */

const unionById = <T extends { id: string }>(server: T[], local: T[]) => [...server, ...local.filter((x) => !server.some((y) => y.id === x.id))];

/**
 * The workspace's page session: the page on screen's data and realtime, the
 * project's page index and its channel, and Back / Forward.
 */
export function usePageSession() {
  const id = useStore((s) => s.review?.id ?? null);
  const projectId = useStore((s) => s.home?.project_id ?? null);

  // the page on screen: its markup, copy edits and read marks, and its realtime channel
  useEffect(() => {
    if (!id || id.startsWith("pending:")) return;
    let alive = true;
    const how = nextLoad?.id === id ? nextLoad.how : "replace";
    nextLoad = null;
    const here = () => alive && st().review?.id === id;
    if (how !== "skip") {
      api
        .loadReview(id)
        .then((data) => {
          if (!here()) return;
          const s = st();
          if (how === "union") s.set({ review: data.review, comments: unionById(data.comments, s.comments), shapes: unionById(data.shapes, s.shapes) });
          else s.set({ review: data.review, comments: data.comments, shapes: data.shapes });
        })
        .catch((e) => here() && st().toast((e as Error).message, "error"));
      api.textEdits
        .list(id)
        .then(({ edits }) => here() && st().setTextEdits(how === "union" ? unionById(edits, st().textEdits) : edits))
        .catch(() => {});
      // read state from other devices (best effort)
      api
        .getReads(id)
        .then(({ reads }) => here() && mergeReads(reads))
        .catch(() => {});
    }
    const handle = startRealtime(id);
    RealtimeContext.current = handle;
    return () => {
      alive = false;
      handle.stop();
      if (RealtimeContext.current === handle) RealtimeContext.current = null;
    };
  }, [id]);

  // the tab's title names the page on screen, also after it was renamed (after the site, by a teammate)
  const title = useStore((s) => s.review?.title ?? null);
  useEffect(() => {
    if (title) document.title = `${title} — Redline`;
  }, [title]);

  // the project's pages: loaded now, refreshed when someone adds one (or the switch flips)
  useEffect(() => {
    if (!projectId) return;
    let alive = true;
    const refresh = () =>
      api.pages
        .index(projectId)
        .then((ix) => alive && applyIndex(ix))
        .catch(() => {});
    void refresh();
    // Fresh index: every 10 s while Auto pages is on (30 s as a backstop to realtime); only to notice
    // the switch while it is off (a minute); never on a database without migration 012.
    const ch = startProjectChannel(
      projectId,
      () => void refresh(),
      (realtime) => {
        const s = st();
        if (s.pageIndex && !s.pageIndex.features.auto) return null;
        return s.autoPages ? (realtime ? 30_000 : 10_000) : 60_000;
      },
    );
    channel = ch;
    return () => {
      alive = false;
      ch.stop();
      if (channel === ch) channel = null;
    };
  }, [projectId]);

  // Back / Forward to an entry the host pushed: that address again
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const site = (e.state as { redline?: { site?: string } } | null)?.redline?.site;
      if (!site) return;
      const s = st();
      if (site === s.siteUrl && !framesSnapshot() && s.frameReady && !s.navigatedAway) return;
      loadSite(site, { push: false });
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  // A teammate froze, refroze or unfroze the page on screen (realtime): show what it is now. Freeze and
  // unfreeze here load the frame themselves, and a page reached by browsing comes with the right copy —
  // then the frame already shows what the page is.
  const mode = useStore((s) => s.review?.mode);
  const snapshot = useStore((s) => s.review?.snapshot_path);
  useEffect(() => {
    const s = st();
    const r = s.review;
    const target = shownSrc();
    if (r && !isPending(r)) notePage(r);
    if (!r || !target || isPending(r) || r.mode === "upload" || s.autoStop) return;
    if (r.mode === "frozen") {
      if (target === snapshotSrc(r)) return;
      // browsing paused on it (D7): the bar offers the live site again
      if (autoOn() && !isSnapshotSrc(target) && s.siteUrl) s.set({ frozenFrom: s.siteUrl });
      frame().load(snapshotSrc(r));
    } else if (isSnapshotSrc(target)) {
      frame().load(proxySrc(r.url, s.scripts));
    }
  }, [mode, snapshot]);
}

/** "Loading <host>…" while the frame loads. */
export function loadingHost(): string {
  const s = st();
  return hostOf(s.navigatedAway || s.siteUrl || s.review?.url || "");
}
