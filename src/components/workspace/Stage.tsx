"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, ExternalLink, KeyRound, Minimize2, MessageCircle, MessageCircleOff, MousePointerClick, Snowflake, Sun } from "lucide-react";
import { isPending, useStore } from "@/lib/store";
import { frame } from "@/lib/frame/controller";
import { VIEWPORTS } from "@/lib/types";
import { api } from "@/lib/api";
import { openReviewed } from "@/lib/pages/open-reviewed";
import { pageKey } from "@/lib/pages/key";
import { pageTitle } from "@/lib/pages/title";
import { resolvePage } from "@/lib/pages/resolve";
import {
  backToLive,
  backToSite,
  loadingHost,
  navigateFrame,
  notePage,
  onDocument,
  onFrameReady,
  onLocation,
  onTitle,
  reloadEscaped,
  reloadFrame,
  reloadStatic,
  rememberSiteForBack,
  samePage,
  showFrozen,
} from "@/lib/pages/session";
import { cn, hostOf } from "@/lib/util";
import { captureThumbnail, STALE_MS } from "@/lib/thumbnail";
import { isSignInScreen } from "@/lib/frame/signin";
import { RealtimeContext } from "@/lib/realtime";
import { InspectLayer } from "./layers/InspectLayer";
import { CommentLayer } from "./layers/CommentLayer";
import { DrawLayer } from "./layers/DrawLayer";
import { CursorLayer } from "./layers/CursorLayer";
import { CaptureLayer } from "./layers/CaptureLayer";
import { TextLayer } from "./layers/TextLayer";
import { Button, IconButton, Tip } from "@/components/ui/primitives";

/** "host/path" for the banner — the path is what tells /account from /login */
function placeOf(url: string): string {
  try {
    const u = new URL(url);
    return hostOf(url) + (u.pathname === "/" ? "" : u.pathname);
  } catch {
    return url;
  }
}

export interface StageGeom {
  /** the unscaled stage element (iframe-sized) */
  stage: React.RefObject<HTMLDivElement | null>;
  zoom: number;
  toPage: (clientX: number, clientY: number) => { x: number; y: number };
}

export function Stage() {
  const router = useRouter();
  const review = useStore((s) => s.review);
  const viewport = useStore((s) => s.viewport);
  const zoomStore = useStore((s) => s.zoom);
  const fitZoom = useStore((s) => s.fitZoom);
  const fullscreen = useStore((s) => s.fullscreen);
  const mode = useStore((s) => s.mode);
  const frameReady = useStore((s) => s.frameReady);
  const frameError = useStore((s) => s.frameError);
  const navigatedAway = useStore((s) => s.navigatedAway);
  const loginPage = useStore((s) => s.loginPage);
  const showComments = useStore((s) => s.showComments);
  const hoverLocked = useStore((s) => s.hoverLocked);
  const target = useStore((s) => s.frameTarget);
  const tabFrame = useStore((s) => s.tabFrame);
  const autoPages = useStore((s) => s.autoPages);
  const autoStop = useStore((s) => s.autoStop);
  const frozenFrom = useStore((s) => s.frozenFrom);
  const home = useStore((s) => s.home);
  const index = useStore((s) => s.pageIndex);
  const draftAway = useStore((s) => Boolean(s.draft?.dirty) && s.autoPages);
  const frameOwner = useStore((s) => s.frameOwner);
  const set = useStore((s) => s.set);

  const stageRef = useRef<HTMLDivElement>(null);
  /** where the document now in the frame came from (the bridge's first message) */
  const landed = useRef<{ url: string; finalUrl: string } | null>(null);
  /** the page on screen when the frame's document finished loading: the document is that page's */
  const readyFor = useRef<string | null>(null);
  const [canvas, setCanvas] = useState({ w: 0, h: 0 });

  // canvas size — callback ref + ResizeObserver so it works whenever the
  // element mounts (the review arrives after first render)
  const canvasRO = useRef<ResizeObserver | null>(null);
  const canvasRef = useCallback((el: HTMLDivElement | null) => {
    canvasRO.current?.disconnect();
    canvasRO.current = null;
    if (!el) return;
    const ro = new ResizeObserver(() => setCanvas({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    canvasRO.current = ro;
    setCanvas({ w: el.clientWidth, h: el.clientHeight });
  }, []);

  const kind = VIEWPORTS.find((v) => v.width === viewport)?.kind ?? "desktop";
  const bezel = kind === "mobile" && !fullscreen ? 14 : 0;
  const pad = fullscreen ? 0 : 28;

  // Fit math must never produce content taller/wider than the canvas: a
  // rounding overshoot shows a scrollbar, which shrinks the canvas, which
  // changes the fit, which hides the scrollbar again — a visible "shake" on
  // platforms whose scrollbars take up space. Floor everything and keep a
  // couple of pixels in hand.
  const fit = canvas.w ? Math.min(1, Math.floor(((canvas.w - pad * 2 - bezel * 2 - 2) / viewport) * 10000) / 10000) : 1;
  const zoom = fitZoom ? fit : zoomStore;
  const stageH = Math.max(240, Math.floor((canvas.h - pad * 2 - bezel * 2 - 2) / zoom));

  useEffect(() => {
    if (fitZoom && Math.abs(zoomStore - fit) > 0.0001) set({ zoom: fit });
  }, [fitZoom, fit, zoomStore, set]);

  // iframe wiring — a callback ref: each load mounts a fresh iframe (see FrameController.load)
  // Two frames: the live one, and a saved state's copy over it while a tab is shown (tabFrame). The
  // frame controller works on the one shown; the live one keeps its document while hidden.
  const escapedAt = useRef(0);
  const wire = useCallback((el: HTMLIFrameElement) => {
    const f = frame();
    f.attach(el);
    f.onNavigate = navigateFrame;
    f.onDocument = (url, finalUrl, alreadyLoaded) => {
      landed.current = { url, finalUrl };
      onDocument(url, finalUrl, alreadyLoaded);
    };
    f.onLocation = onLocation;
    f.onTitle = onTitle;
    // A browser without the Navigation API let the page leave for its real
    // origin after signing in; bring the review back (once — if the page
    // keeps leaving, a reload loop would help nobody).
    f.onEscaped = () => {
      const st = useStore.getState();
      if (!st.review || Date.now() - escapedAt.current < 10_000) {
        st.set({ frameReady: false, frameError: "The page left Redline and could not be brought back." });
        return;
      }
      escapedAt.current = Date.now();
      st.set({ draft: null });
      st.toast("The page left Redline after signing in — reloaded it here.");
      reloadEscaped();
    };
    f.onCrashed = (reason) => {
      const st = useStore.getState();
      if (!st.scripts) return; // already static — nothing more to do
      const host = hostOf(st.navigatedAway || st.siteUrl || st.review?.url || "");
      st.toast(
        `${host}'s own scripts crashed inside the reviewer (${reason === "next-error" ? "Next.js error screen" : "page replaced"}) — showing the static render instead.`,
      );
      reloadStatic();
    };
  }, []);
  const liveEl = useRef<HTMLIFrameElement | null>(null);
  const liveCb = useCallback(
    (el: HTMLIFrameElement | null) => {
      liveEl.current = el;
      const tabShown = Boolean(useStore.getState().tabFrame);
      if (!el) {
        if (!tabShown) frame().detach();
        return;
      }
      if (!tabShown) wire(el);
    },
    [wire],
  );
  const tabCb = useCallback(
    (el: HTMLIFrameElement | null) => {
      if (el) return wire(el);
      // the tab closed: the live frame again (re-attaching a loaded document marks it ready as it is) —
      // unless another tab's copy replaces this one
      if (useStore.getState().tabFrame) return;
      if (liveEl.current) wire(liveEl.current);
      else frame().detach();
    },
    [wire],
  );

  useEffect(() => {
    window.addEventListener("redline:reload", reloadFrame);
    return () => window.removeEventListener("redline:reload", reloadFrame);
  }, []);

  // ask the server for a preview (rendered off the reviewer's tab) when missing or stale — for the
  // page the workspace was opened for; a page reached by browsing gets one when it is added
  useEffect(() => {
    if (!review || review.id !== home?.id) return;
    // a recent `thumbnail_at` without a URL is a capture the server skipped (sign-in form) — not yet
    const fresh = review.thumbnail_at && Date.now() - new Date(review.thumbnail_at).getTime() < STALE_MS;
    if (fresh) return;
    captureThumbnail(review.id).catch(() => {});
    // only once per page load
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [home?.id]);

  // the document finished loading: Auto pages settles redirects and names a page it hasn't added yet
  useEffect(() => {
    if (!frameReady) {
      readyFor.current = null;
      return;
    }
    readyFor.current = useStore.getState().review?.id ?? null;
    onFrameReady();
  }, [frameReady]);

  // The site answered the reviewed page with its sign-in form instead (a
  // redirect to /login): say so, or the first click on the password field
  // drops a comment pin. A review *of* a login page is not that.
  useEffect(() => {
    // with Auto pages the page session decides (a sign-in form is never a page of its own)
    if (!frameReady || !review || autoPages) return;
    const doc = frame().doc;
    const l = landed.current;
    // the reviewed page was asked for and a login form on another path came back
    const isLogin = Boolean(l && !navigatedAway && samePage(l.url, review.url) && !samePage(l.finalUrl, review.url) && isSignInScreen(doc));
    if (isLogin !== useStore.getState().loginPage) set({ loginPage: isLogin });
  }, [frameReady, review, navigatedAway, autoPages, set]);

  // Name the page after the site once it has loaded, the way Auto pages names
  // the pages it adds ("Gold Ring | Fixture House" is "Gold Ring") — while it
  // still has the name it got from its address. Not when what loaded is the
  // site's login form standing in for the page (a review of /account must
  // not be called "Sign in" forever), nor for a page the frame only moved to
  // inside the same document (its title may still be the previous page's).
  useEffect(() => {
    if (!frameReady || !review || navigatedAway || isPending(review) || readyFor.current !== review.id) return;
    const st = useStore.getState();
    if (st.autoPages && st.frameOwner !== review.id) return;
    const doc = frame().doc;
    const raw = doc?.title?.trim();
    if (!raw || isSignInScreen(doc)) return;
    if (review.title !== hostOf(review.url) && review.mode !== "upload") return;
    const meta = (p: string) => doc?.querySelector<HTMLMetaElement>(`meta[property="${p}"]`)?.content ?? null;
    const t = review.mode === "upload" ? raw : pageTitle({ docTitle: raw, ogSiteName: meta("og:site_name"), ogTitle: meta("og:title"), h1: doc?.querySelector("h1")?.textContent ?? null, url: review.url });
    if (t && t !== review.title) {
      const id = review.id;
      api
        .patchReview(id, { title: t })
        .then(({ review: r }) => {
          notePage(r);
          if (useStore.getState().review?.id === id) set({ review: r });
        })
        .catch(() => {});
    }
  }, [frameReady, review, navigatedAway, set]);

  // live cursor for other reviewers — from inside the iframe (browse mode,
  // where the page gets the pointer) …
  useEffect(() => {
    if (!frameReady) return;
    const doc = frame().doc;
    const win = frame().win;
    if (!doc || !win) return;
    const move = (e: MouseEvent) => RealtimeContext.current?.track({ cursor: { x: e.clientX + win.scrollX, y: e.clientY + win.scrollY } });
    const leave = () => RealtimeContext.current?.track({ cursor: null });
    doc.addEventListener("mousemove", move);
    doc.addEventListener("mouseleave", leave);
    return () => {
      doc.removeEventListener("mousemove", move);
      doc.removeEventListener("mouseleave", leave);
    };
  }, [frameReady]);
  // … and from the stage itself (comment / draw / inspect modes, where an
  // overlay sits above the page and the iframe never sees the pointer)
  const onStagePointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (!useStore.getState().frameReady) return;
      const r = stageRef.current?.getBoundingClientRect();
      if (!r) return;
      const sc = useStore.getState().scroll;
      RealtimeContext.current?.track({ cursor: { x: (e.clientX - r.left) / zoom + sc.x, y: (e.clientY - r.top) / zoom + sc.y } });
    },
    [zoom],
  );
  const onStagePointerLeave = useCallback(() => RealtimeContext.current?.track({ cursor: null }), []);

  const toPage = useCallback(
    (clientX: number, clientY: number) => {
      const r = stageRef.current?.getBoundingClientRect();
      const sc = useStore.getState().scroll;
      if (!r) return { x: 0, y: 0 };
      return { x: (clientX - r.left) / zoom + sc.x, y: (clientY - r.top) / zoom + sc.y };
    },
    [zoom],
  );
  const geom: StageGeom = { stage: stageRef, zoom, toPage };

  // wheel: scroll the page / zoom the canvas when an overlay is capturing
  const onWheel = useCallback(
    (e: React.WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const st = useStore.getState();
        const next = Math.min(3, Math.max(0.2, st.zoom * (e.deltaY < 0 ? 1.08 : 0.92)));
        st.set({ zoom: next, fitZoom: false });
        return;
      }
      if (mode !== "browse") frame().scrollBy(e.deltaX, e.deltaY);
    },
    [mode],
  );

  if (!review) return <div className="flex-1 canvas-grid" />;

  async function reviewThisPage() {
    if (!navigatedAway) return;
    try {
      if (!review?.project_id) return;
      const { review: r, existing } = await api.createReview({ project_id: review.project_id, url: navigatedAway, viewport });
      openReviewed(router, r.id, existing, review.id);
    } catch (e) {
      useStore.getState().toast((e as Error).message, "error");
    }
  }

  // Auto pages off: the project may already have the page the frame went to — open that one
  const away = !autoPages && navigatedAway && index ? resolvePage(index, pageKey(navigatedAway)) : null;
  const existingAway = away && away.id !== review.id ? away : null;
  // with Auto pages, only while the frame is the page's document (see store.frameOwner)
  const layersOn = frameReady && !navigatedAway && (!autoPages || frameOwner === review.id);

  return (
    <div
      ref={canvasRef}
      className={cn("relative flex min-w-0 flex-1 items-start justify-center", fitZoom ? "overflow-hidden" : "overflow-auto", fullscreen ? "bg-canvas" : "canvas-grid")}
      style={{ padding: pad }}
      onWheelCapture={onWheel}
      onPointerMove={onStagePointerMove}
      onPointerLeave={onStagePointerLeave}
    >
      {/* device bezel */}
      <div
        className={cn("relative shrink-0", bezel > 0 && "rounded-[38px] bg-ink shadow-[0_20px_60px_-20px_rgba(0,0,0,.5)]")}
        style={{ padding: bezel, width: viewport * zoom + bezel * 2, height: stageH * zoom + bezel * 2 }}
      >
        <div
          className={cn("relative overflow-hidden bg-white", bezel ? "rounded-[26px]" : "shadow-[0_1px_0_rgba(0,0,0,.04),0_12px_40px_-12px_rgba(28,27,24,.25)]")}
          style={{ width: viewport * zoom, height: stageH * zoom }}
        >
          {/* unscaled stage */}
          <div
            ref={stageRef}
            className="absolute left-0 top-0 origin-top-left"
            style={{ width: viewport, height: stageH, transform: `scale(${zoom})` }}
          >
            {/* The live site, or a frozen copy. Keyed by load: a context switch (Auto pages) never touches it.
                A second frame for a saved state's copy can sit beside it, keyed the same way. */}
            {target && (
              <iframe
                key={target.n}
                ref={liveCb}
                // hidden behind a tab: still loaded (scroll, an open drawer, a login), never reloaded for the tab
                title={tabFrame ? "Live page (behind the saved state)" : "Page under review"}
                aria-hidden={tabFrame ? true : undefined}
                tabIndex={tabFrame ? -1 : undefined}
                src={target.src}
                sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-modals allow-pointer-lock"
                className={cn("block h-full w-full border-0 bg-white", tabFrame && "pointer-events-none invisible absolute left-0 top-0")}
                style={{ width: viewport, height: stageH }}
              />
            )}
            {tabFrame && (
              <iframe
                key={`tab-${tabFrame.n}`}
                ref={tabCb}
                title="Page under review"
                src={tabFrame.src}
                sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-modals allow-pointer-lock"
                className="block h-full w-full border-0 bg-white"
                style={{ width: viewport, height: stageH }}
              />
            )}

            {/* overlays, in page coordinates */}
            {layersOn && (
              <>
                {/* "hide markup" hides drawings too — unless you're drawing right now */}
                {(showComments || mode === "draw") && <DrawLayer geom={geom} />}
                <InspectLayer />
                {/* the Text tool: like Browse, the page itself gets the pointer (to place the caret); the layer only draws */}
                <TextLayer geom={geom} />
              </>
            )}
            {/* in a slot of its own: a comment being written when the site moves on keeps its composer
                (only the composer, while the frame is elsewhere) and is saved to the page it was started on */}
            {(layersOn ? showComments : draftAway) && <CommentLayer geom={geom} draftOnly={!layersOn} />}
            {layersOn && (
              <>
                <CursorLayer />
                <CaptureLayer geom={geom} />
              </>
            )}

            {!frameReady && !frameError && (
              <div className="pointer-events-none absolute inset-0 bg-white">
                <div className="absolute inset-x-0 top-0 h-[3px] overflow-hidden">
                  <div className="h-full w-1/3 animate-[loading_1.1s_ease-in-out_infinite] bg-red" />
                </div>
                <style>{`@keyframes loading{0%{transform:translateX(-100%)}100%{transform:translateX(400%)}}`}</style>
                <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 text-[13px] text-ink-3">
                  Loading {loadingHost()}…
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* banners (stacked so they never overlap; above the phone panel, z-30, whose buttons it would otherwise cover) */}
      {(navigatedAway || frameError || hoverLocked || loginPage || (frozenFrom && review.mode === "frozen")) && (
        <div className="fixed left-1/2 top-16 z-40 flex -translate-x-1/2 flex-col items-center gap-2">
          {loginPage && frameReady && (
            <div className="flex w-[calc(100vw-32px)] items-center gap-3 rounded-lg glass px-3 py-2 text-[12.5px] text-ink shadow-pop hairline toast-in sm:w-auto" role="status">
              <KeyRound size={13} className="shrink-0 text-ink-2" />
              <span className="max-w-[min(460px,calc(100vw-48px))]">
                The site sent you to its sign-in page. Switch to Browse (<span className="kbd !py-0.5">V</span>) and sign in — Redline keeps the login for your account.
              </span>
              {mode !== "browse" && (
                <Button size="sm" onClick={() => useStore.getState().setMode("browse")}>
                  Browse
                </Button>
              )}
            </div>
          )}
          {hoverLocked && (
            <div className="flex items-center gap-2 rounded-full glass-dark px-3 py-1.5 text-[12.5px] text-white shadow-pop toast-in">
              <MousePointerClick size={13} className="text-red" />
              Hover state locked — menus and tooltips stay open. Comment or inspect them, then press <span className="kbd !py-0.5">H</span> to release.
              <button type="button" onClick={() => frame().lockHover(false)} className="rounded-full bg-white/15 px-2 py-0.5 text-[11.5px] hover:bg-white/25">
                Release
              </button>
            </div>
          )}
          {frozenFrom && review.mode === "frozen" && !navigatedAway && frameReady && (
            <div role="status" className="flex max-w-[calc(100vw-32px)] items-center gap-2 rounded-lg glass px-3 py-2 text-[12.5px] text-ink shadow-pop hairline toast-in">
              <Snowflake size={13} className="shrink-0 text-blue" />
              <span className="min-w-0 truncate">
                Frozen version of “{review.title}”
              </span>
              <span className="text-ink-3">·</span>
              <Button size="sm" variant="ghost" onClick={backToLive} className="shrink-0">
                <Sun size={13} /> Back to the live site
              </Button>
            </div>
          )}
          {navigatedAway && autoStop?.kind === "offsite" && (
            <div role="status" className="flex max-w-[calc(100vw-32px)] flex-wrap items-center gap-2 rounded-lg glass-dark px-3 py-2 text-[12.5px] text-white shadow-pop toast-in">
              <span className="min-w-0 max-w-[440px]">
                You&apos;ve left {hostOf(home?.url ?? "")} — Auto pages only adds pages on {hostOf(home?.url ?? "")}. Now on <span className="mono">{placeOf(navigatedAway)}</span>.
              </span>
              <Button size="sm" variant="ghost" className="!text-white hover:!bg-white/10" onClick={backToSite}>
                <ArrowLeft size={13} /> Back
              </Button>
              {autoStop.page && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    rememberSiteForBack();
                    openReviewed(router, autoStop.page!.id, true, review.id);
                  }}
                >
                  <ExternalLink size={13} /> Open “{autoStop.page.title}”
                </Button>
              )}
            </div>
          )}
          {navigatedAway && autoStop?.kind === "frozen-live" && (
            <div role="status" className="flex max-w-[calc(100vw-32px)] flex-wrap items-center gap-2 rounded-lg glass-dark px-3 py-2 text-[12.5px] text-white shadow-pop toast-in">
              <Snowflake size={13} className="shrink-0 text-white/70" />
              <span className="min-w-0 max-w-[400px]">“{autoStop.page.title}” is frozen in Redline — its comments are on the frozen version.</span>
              <Button size="sm" variant="secondary" onClick={showFrozen}>
                Show frozen version
              </Button>
            </div>
          )}
          {navigatedAway && !autoStop && (
            <div className="flex items-center gap-2 rounded-lg glass-dark px-3 py-2 text-[12.5px] text-white shadow-pop toast-in">
              <span className="max-w-[320px] truncate">
                You&apos;ve left the reviewed page — now on <span className="mono">{placeOf(navigatedAway)}</span>. Comments are hidden.
              </span>
              <Button size="sm" variant="ghost" className="!text-white hover:!bg-white/10" onClick={() => window.dispatchEvent(new CustomEvent("redline:reload"))}>
                <ArrowLeft size={13} /> Back
              </Button>
              {existingAway ? (
                <Button size="sm" variant="secondary" onClick={() => openReviewed(router, existingAway.id, true, review.id)}>
                  <ExternalLink size={13} /> Open “{existingAway.title}”
                </Button>
              ) : (
                <Button size="sm" variant="secondary" onClick={reviewThisPage}>
                  <ExternalLink size={13} /> Review this page
                </Button>
              )}
            </div>
          )}
          {frameError && (
            <div className="flex items-center gap-3 rounded-lg glass px-3 py-2 text-[12.5px] text-ink shadow-pop hairline toast-in">
              <span className="h-2 w-2 rounded-full bg-red" />
              {frameError}
              <Button size="sm" onClick={() => window.dispatchEvent(new CustomEvent("redline:reload"))}>
                Retry
              </Button>
            </div>
          )}
        </div>
      )}

      {/* full-screen controls */}
      {fullscreen && (
        <div className="fixed bottom-4 left-1/2 z-40 flex -translate-x-1/2 items-center gap-1 rounded-full glass-dark p-1 text-white shadow-pop toast-in">
          <Tip label={showComments ? "Hide comments & drawings" : "Show comments & drawings"} kbd="⇧C" side="top">
            <IconButton className="!text-white hover:!bg-white/10" onClick={() => set({ showComments: !showComments })}>
              {showComments ? <MessageCircle size={15} /> : <MessageCircleOff size={15} />}
            </IconButton>
          </Tip>
          <span className="mono px-1 text-[11px] text-white/60">{viewport} · {Math.round(zoom * 100)}%</span>
          <button
            type="button"
            onClick={() => set({ fullscreen: false })}
            className="flex h-8 items-center gap-1.5 rounded-full bg-white px-3 text-[12px] font-medium text-ink hover:bg-paper"
          >
            <Minimize2 size={13} /> Exit <span className="kbd !py-0.5">Esc</span>
          </button>
        </div>
      )}
    </div>
  );
}
