"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, ExternalLink, KeyRound, Minimize2, MessageCircle, MessageCircleOff, MousePointerClick } from "lucide-react";
import { useStore } from "@/lib/store";
import { frame } from "@/lib/frame/controller";
import { VIEWPORTS } from "@/lib/types";
import { api } from "@/lib/api";
import { cn, hostOf } from "@/lib/util";
import { captureThumbnail, STALE_MS } from "@/lib/thumbnail";
import { RealtimeContext } from "./Workspace";
import { InspectLayer } from "./layers/InspectLayer";
import { CommentLayer } from "./layers/CommentLayer";
import { DrawLayer } from "./layers/DrawLayer";
import { CursorLayer } from "./layers/CursorLayer";
import { CaptureLayer } from "./layers/CaptureLayer";
import { TextLayer } from "./layers/TextLayer";
import { Button, IconButton, Tip } from "@/components/ui/primitives";

/** iframe src for a live page; `scripts=false` asks the proxy for a static render */
export function proxySrc(url: string, scripts: boolean): string {
  return `/api/proxy?url=${encodeURIComponent(url)}${scripts ? "" : "&js=0"}`;
}

/**
 * iframe src for a frozen or uploaded page. The stored copy is cached for a
 * minute (private, max-age=60) and the review's id never changes, so the
 * URL carries the snapshot it shows: freezing again (or a teammate's
 * refreeze) loads the new copy, not the cached one.
 */
export function snapshotSrc(review: { id: string; snapshot_path: string | null; updated_at: string }): string {
  return `/api/snapshot/${review.id}?v=${encodeURIComponent(review.snapshot_path || review.updated_at)}`;
}

/** the same page: origin and path — a login sends people back with `?from=login`, a hash or a trailing slash */
function samePage(a: string, b: string): boolean {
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
  const scripts = useStore((s) => s.scripts);
  const hoverLocked = useStore((s) => s.hoverLocked);
  const set = useStore((s) => s.set);

  const stageRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  /** where the document now in the frame came from (the bridge's first message) */
  const landed = useRef<{ url: string; finalUrl: string } | null>(null);
  const [canvas, setCanvas] = useState({ w: 0, h: 0 });
  const [reloadKey, setReloadKey] = useState(0);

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

  // iframe wiring — a callback ref, because the iframe mounts only once the
  // review is in the store (an effect keyed on mount would miss it).
  const iframeCb = useCallback(
    (el: HTMLIFrameElement | null) => {
      iframeRef.current = el;
      const f = frame();
      if (!el) {
        f.detach();
        return;
      }
      f.attach(el);
      f.onNavigate = (url, newTab) => {
        if (newTab) {
          window.open(url, "_blank", "noopener");
          return;
        }
        set({ navigatedAway: url, frameReady: false, hover: null, selected: null, measureTarget: null, draft: null });
        el.src = proxySrc(url, useStore.getState().scripts);
      };
      // The frame moved on its own (a submitted form, a redirect after a
      // login): keep the banner honest. Landing back on the reviewed page —
      // the usual end of a login — brings the comments back.
      f.onDocument = (url, finalUrl, alreadyLoaded) => {
        landed.current = { url, finalUrl };
        const st = useStore.getState();
        const home = st.review?.url;
        if (!home) return;
        // a new document is starting: whatever pointed into the old one is
        // stale until it has loaded — unless this hello is late, from the
        // document that has loaded already (nothing would mark it ready again)
        if (st.frameReady && !alreadyLoaded) st.set({ frameReady: false, hover: null, selected: null, measureTarget: null });
        if (samePage(url, home) || samePage(finalUrl, home)) {
          if (st.navigatedAway) st.set({ navigatedAway: null });
          return;
        }
        if (st.navigatedAway && (samePage(st.navigatedAway, url) || samePage(st.navigatedAway, finalUrl))) return;
        st.set({ navigatedAway: finalUrl || url, draft: null });
      };
      // A browser without the Navigation API let the page leave for its real
      // origin after signing in; bring the review back (once — if the page
      // keeps leaving, a reload loop would help nobody).
      let escapedAt = 0;
      f.onEscaped = () => {
        const st = useStore.getState();
        if (!st.review || Date.now() - escapedAt < 10_000) {
          st.set({ frameReady: false, frameError: "The page left Redline and could not be brought back." });
          return;
        }
        escapedAt = Date.now();
        st.set({ navigatedAway: null, frameReady: false, frameError: null, hover: null, selected: null, measureTarget: null, draft: null });
        st.toast("The page left Redline after signing in — reloaded it here.");
        el.src = proxySrc(st.review.url, st.scripts);
      };
      f.onCrashed = (reason) => {
        const st = useStore.getState();
        if (!st.scripts) return; // already static — nothing more to do
        const host = hostOf(st.navigatedAway || st.review?.url || "");
        st.set({ scripts: false, frameReady: false, frameError: null, hover: null, selected: null, measureTarget: null });
        st.toast(
          `${host}'s own scripts crashed inside the reviewer (${reason === "next-error" ? "Next.js error screen" : "page replaced"}) — showing the static render instead.`,
        );
        // The main page reloads through the src prop; an in-frame navigation
        // has to be re-requested explicitly.
        if (st.navigatedAway) el.src = proxySrc(st.navigatedAway, false);
      };
    },
    [set],
  );

  useEffect(() => {
    const reload = () => {
      set({ frameReady: false, frameError: null, navigatedAway: null, hover: null, selected: null, measureTarget: null });
      setReloadKey((k) => k + 1);
    };
    window.addEventListener("redline:reload", reload);
    return () => window.removeEventListener("redline:reload", reload);
  }, [set]);

  // ask the server for a preview (rendered off the reviewer's tab) when missing or stale
  useEffect(() => {
    if (!review) return;
    // a recent `thumbnail_at` without a URL is a capture the server skipped (sign-in form) — not yet
    const fresh = review.thumbnail_at && Date.now() - new Date(review.thumbnail_at).getTime() < STALE_MS;
    if (fresh) return;
    captureThumbnail(review.id).catch(() => {});
    // only once per page load
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [review?.id]);

  // The site answered the reviewed page with its sign-in form instead (a
  // redirect to /login): say so, or the first click on the password field
  // drops a comment pin. A review *of* a login page is not that.
  useEffect(() => {
    if (!frameReady || !review) return;
    const doc = frame().doc;
    const l = landed.current;
    // the reviewed page was asked for and a login form on another path came back
    const isLogin = Boolean(l && !navigatedAway && samePage(l.url, review.url) && !samePage(l.finalUrl, review.url) && doc?.querySelector('input[type="password"]'));
    if (isLogin !== useStore.getState().loginPage) set({ loginPage: isLogin });
  }, [frameReady, review, navigatedAway, set]);

  // set page title into the review after load — unless what loaded is the
  // site's login form standing in for the page (a review of /account must
  // not be called "Sign in" forever)
  useEffect(() => {
    if (!frameReady || !review || navigatedAway) return;
    const doc = frame().doc;
    const t = doc?.title?.trim();
    if (doc?.querySelector('input[type="password"]')) return;
    if (t && t !== review.title && (review.title === hostOf(review.url) || review.mode === "upload")) {
      api.patchReview(review.id, { title: t }).then(({ review: r }) => set({ review: r })).catch(() => {});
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

  const src = review.mode === "live" ? proxySrc(review.url, scripts) : snapshotSrc(review);

  async function reviewThisPage() {
    if (!navigatedAway) return;
    try {
      if (!review?.project_id) return;
      const { review: r } = await api.createReview({ project_id: review.project_id, url: navigatedAway, viewport });
      router.push(`/r/${r.id}`);
    } catch (e) {
      useStore.getState().toast((e as Error).message, "error");
    }
  }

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
            <iframe
              key={reloadKey}
              ref={iframeCb}
              title="Page under review"
              src={src}
              sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-modals allow-pointer-lock"
              className="block h-full w-full border-0 bg-white"
              style={{ width: viewport, height: stageH }}
            />

            {/* overlays, in page coordinates */}
            {frameReady && !navigatedAway && (
              <>
                {/* "hide markup" hides drawings too — unless you're drawing right now */}
                {(showComments || mode === "draw") && <DrawLayer geom={geom} />}
                <InspectLayer />
                {/* the Text tool: like Browse, the page itself gets the pointer (to place the caret); the layer only draws */}
                <TextLayer geom={geom} />
                {showComments && <CommentLayer geom={geom} />}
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
                  Loading {navigatedAway ? hostOf(navigatedAway) : hostOf(review.url)}…
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* banners (stacked so they never overlap) */}
      {(navigatedAway || frameError || hoverLocked || loginPage) && (
        <div className="fixed left-1/2 top-16 z-30 flex -translate-x-1/2 flex-col items-center gap-2">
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
          {navigatedAway && (
            <div className="flex items-center gap-2 rounded-lg glass-dark px-3 py-2 text-[12.5px] text-white shadow-pop toast-in">
              <span className="max-w-[320px] truncate">
                You&apos;ve left the reviewed page — now on <span className="mono">{placeOf(navigatedAway)}</span>. Comments are hidden.
              </span>
              <Button size="sm" variant="ghost" className="!text-white hover:!bg-white/10" onClick={() => window.dispatchEvent(new CustomEvent("redline:reload"))}>
                <ArrowLeft size={13} /> Back
              </Button>
              <Button size="sm" variant="secondary" onClick={reviewThisPage}>
                <ExternalLink size={13} /> Review this page
              </Button>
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
