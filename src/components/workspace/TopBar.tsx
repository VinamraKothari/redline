"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Camera, ChevronDown, Code2, GitCompareArrows, KeyRound, LogOut, Maximize2, Minus, Monitor, Plus, Share2, Smartphone, Snowflake, Sun, Tablet, RotateCw, Wand2 } from "lucide-react";
import { Logo } from "@/components/Logo";
import { AccountMenu } from "@/components/home/AccountMenu";
import { Avatar, IconButton, Menu, MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger, Segmented, Tip, Button } from "@/components/ui/primitives";
import { isPending, useStore, type TextView } from "@/lib/store";
import { withOriginal } from "@/lib/text-edits/sync";
import { VIEWPORTS } from "@/lib/types";
import { api } from "@/lib/api";
import { openReviewed } from "@/lib/pages/open-reviewed";
import { ensurePage, quietError } from "@/lib/pages/ensure-client";
import { canAddPages, pageInFrame, setAutoPages, stillOn, toggleScripts } from "@/lib/pages/session";
import { frame } from "@/lib/frame/controller";
import { serializeDocument } from "@/lib/frame/dom";
import { proxySrc, snapshotSrc } from "@/lib/frame/sources";
import { forgetSiteSession, useSiteSessionSync } from "@/lib/site-session";
import { cn } from "@/lib/util";
import { RealtimeContext } from "@/lib/realtime";
import { ShareDialog } from "./ShareDialog";
import { CaptureStateDialog } from "./CaptureStateDialog";
import { FigmaCompareDialog } from "./FigmaCompareDialog";
import { PageSwitcher } from "./PageSwitcher";
import { AddressField } from "./AddressField";
import { DuplicateChip } from "./DuplicateChip";

const KIND_ICON = { desktop: Monitor, tablet: Tablet, mobile: Smartphone } as const;

export function TopBar() {
  const router = useRouter();
  const review = useStore((s) => s.review);
  const viewport = useStore((s) => s.viewport);
  const zoom = useStore((s) => s.zoom);
  const fitZoom = useStore((s) => s.fitZoom);
  const viewers = useStore((s) => s.viewers);
  const viewer = useStore((s) => s.viewer);
  const viewOnly = useStore((s) => s.viewOnly);
  const scripts = useStore((s) => s.scripts);
  const navigatedAway = useStore((s) => s.navigatedAway);
  /** Auto pages paused on another website or on the live site of a frozen page */
  const paused = useStore((s) => Boolean(s.autoStop));
  const set = useStore((s) => s.set);
  const [share, setShare] = useState(false);
  const [captureState, setCaptureState] = useState(false);
  const [figmaOpen, setFigmaOpen] = useState(false);
  const [freezing, setFreezing] = useState(false);
  /** a freeze or unfreeze is under way: the keyboard path has no disabled button to stop a second ⇧F */
  const freezeBusy = useRef(false);
  /** ⇧P took a hold of the page's hover when the dialog opened (released when it closes) */
  const captureHold = useRef(false);
  const captureOpen = useRef(false);
  captureOpen.current = captureState;

  /**
   * Open or close "Save this state as a tab". From the keyboard (⇧P)
   * the pointer is still on the page as the dialog opens: hold what it
   * hovers before the dialog covers the page, so the saved state has the
   * open menu or hovered card; let go when the dialog closes. (The toolbar
   * button has the pointer on itself — nothing on the page is hovered.)
   */
  function setCapture(open: boolean, fromKeyboard = false) {
    const f = frame();
    if (open && fromKeyboard && !captureHold.current) {
      const st = useStore.getState();
      if (st.frameReady && !st.navigatedAway) captureHold.current = f.holdHover().took;
    }
    if (!open && captureHold.current) {
      captureHold.current = false;
      f.releaseHover();
    }
    setCaptureState(open);
    // the tab strip shows while a tab is being saved, with the new tab to come
    useStore.getState().set({ savingState: open });
  }

  const vp = VIEWPORTS.find((v) => v.width === viewport);
  const VpIcon = vp ? KIND_ICON[vp.kind] : Monitor;
  const others = useMemo(() => {
    const seen = new Set<string>();
    return viewers.filter((v) => {
      const id = v.user_id || v.key;
      if (id === viewer.user_id || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }, [viewers, viewer.user_id]);

  // keyboard shortcuts dispatch these (see useShortcuts)
  useEffect(() => {
    const share = () => setShare((o) => !o);
    const capture = () => setCapture(!captureOpen.current, true);
    // the strip's "+" (the pointer is on the button: nothing on the page is hovered to hold)
    const captureButton = () => setCapture(true);
    const figma = () => setFigmaOpen((o) => !o);
    const freeze = () => void toggleFreeze();
    const scriptsToggle = () => toggleScripts();
    window.addEventListener("redline:share", share);
    window.addEventListener("redline:capture-state", capture);
    window.addEventListener("redline:capture-state-button", captureButton);
    window.addEventListener("redline:figma", figma);
    window.addEventListener("redline:freeze", freeze);
    window.addEventListener("redline:scripts", scriptsToggle);
    return () => {
      window.removeEventListener("redline:share", share);
      window.removeEventListener("redline:capture-state", capture);
      window.removeEventListener("redline:capture-state-button", captureButton);
      window.removeEventListener("redline:figma", figma);
      window.removeEventListener("redline:freeze", freeze);
      window.removeEventListener("redline:scripts", scriptsToggle);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [review?.id, review?.mode]);

  /** `anyway`: the reviewer saw the "address changed" warning and freezes all the same. */
  async function toggleFreeze(anyway = false) {
    // a saved state (tab) is frozen for good: freezing works on "Page"
    if (!review || review.mode === "upload" || review.kind === "state" || freezeBusy.current) return;
    freezeBusy.current = true;
    try {
      if (review.mode === "frozen") await unfreeze(review.id);
      else await freezeHere(review.id, review.url, anyway);
    } finally {
      freezeBusy.current = false;
    }
  }

  /** The frame is about to swap documents: nothing may read the outgoing one as the next (see CommentLayer's page width). */
  const leaveFrame = () => set({ frameReady: false, hover: null, selected: null, measureTarget: null });

  async function unfreeze(id: string) {
    const st = useStore.getState();
    const f = frame();
    // the live page opens where the frozen copy was scrolled to, as a freeze does the other way round
    const scroll = { x: f.win?.scrollX ?? 0, y: f.win?.scrollY ?? 0 };
    try {
      const { review: r } = await api.patchReview(id, { mode: "live" });
      f.scrollAfterLoad(scroll);
      leaveFrame();
      set({ review: r, frozenFrom: null });
      f.load(proxySrc(r.url, st.scripts));
      RealtimeContext.current?.announceReview();
      st.toast("Back to the live page.", "success");
    } catch (e) {
      st.toast((e as Error).message, "error");
    }
  }

  /** "Review this page" from the refusal toast: the same as the banner's button (Stage). */
  async function reviewPage(target: string) {
    const st = useStore.getState();
    if (!st.review?.project_id) return;
    try {
      const { review: r, existing } = await api.createReview({ project_id: st.review.project_id, url: target, viewport: st.viewport });
      openReviewed(router, r.id, existing, st.review.id);
    } catch (e) {
      st.toast((e as Error).message, "error");
    }
  }

  async function freezeHere(id: string, url: string, anyway: boolean) {
    const st = useStore.getState();
    const f = frame();
    // With Auto pages the page on screen is the page in the frame — except on another website, or
    // the live site of a page that is frozen already (the banner says which)
    if (st.autoPages && st.navigatedAway) {
      st.toast(st.autoStop?.kind === "frozen-live" ? "This page is frozen already — “Show frozen version” opens it." : "This address is on another website, so it can't be frozen here.", "error");
      return;
    }
    // The review's address stays the same when it's frozen, so freezing a
    // page the reviewer clicked through to would file it under the wrong
    // one. That is another document (the banner says so): refuse.
    const away = st.navigatedAway;
    if (away) {
      st.toast("You've clicked through to another page. Go Back to freeze this one, or use “Review this page” to freeze that one.", "error", {
        label: "Review this page",
        onClick: () => void reviewPage(away),
      });
      return;
    }
    // Moved inside the same document by the site's router after the
    // reviewer clicked something: likely another page, but the signal is
    // softer — ask, and let them freeze it anyway.
    const moved = st.frameReady && !anyway && !st.autoPages ? f.movedTo() : null;
    if (moved) {
      st.toast(`This page's address changed to ${moved} since it loaded. Freeze it anyway, or press R to reload the reviewed page first.`, "info", {
        label: "Freeze anyway",
        onClick: () => void toggleFreeze(true),
      });
      return;
    }
    const doc = f.doc;
    if (!doc || !st.frameReady) {
      st.toast("The page hasn't loaded yet.", "error");
      return;
    }
    // the page frozen is the one whose document the frame shows now (Auto pages: decided for its address)
    const bound = pageInFrame();
    if (!bound || bound.id !== id) {
      st.toast("The page is still loading — try again in a moment.", "error");
      return;
    }
    // a page Auto pages hasn't added yet is added first, and frozen as that page
    let page = { id, url };
    if (isPending(bound)) {
      try {
        page = await ensurePage(bound);
      } catch (e) {
        if (!quietError(e)) st.toast((e as Error).message, "error");
        return;
      }
    }
    setFreezing(true);
    // Freeze what the reviewer sees: hold the hovered card, open menu or
    // focused field before warmUp scrolls the page (which would move the
    // pointer's target) — or keep the H lock already in place.
    const held = f.holdHover();
    const scroll = { x: f.win?.scrollX ?? 0, y: f.win?.scrollY ?? 0 };
    const capturing = st.toast("Capturing the page…");
    let html: string;
    try {
      await f.warmUp();
      // copy edits stay in Redline: the frozen page is the site's own copy
      html = withOriginal(() => serializeDocument(doc, page.url));
    } catch (e) {
      setFreezing(false);
      st.dismissToast(capturing);
      st.toast((e as Error).message, "error");
      return;
    } finally {
      if (held.took) f.releaseHover();
    }
    try {
      // the site moved on to another page while it was captured: that capture is of no page
      if (!stillOn(page.id)) throw new Error("The page changed while it was captured — nothing was frozen.");
      const { review: r } = await api.freeze(page.id, html);
      f.scrollAfterLoad(scroll);
      leaveFrame();
      // browsing pauses on the frozen copy; "Back to the live site" carries on (Auto pages)
      set({ review: r, frozenFrom: useStore.getState().autoPages ? useStore.getState().siteUrl : null });
      f.load(snapshotSrc(r));
      RealtimeContext.current?.announceReview();
      st.dismissToast(capturing);
      st.toast(held.hover > 0 ? "Frozen with what you were hovering. Everyone now sees this exact version." : "Frozen. Everyone now sees this exact version.", "success");
    } catch (e) {
      st.dismissToast(capturing);
      st.toast((e as Error).message, "error");
    } finally {
      setFreezing(false);
    }
  }

  return (
    <header className="relative z-20 flex h-12 shrink-0 items-center gap-2 border-b border-line bg-paper px-3">
      <Logo compact />
      <div className="mx-1 h-5 w-px bg-line max-sm:hidden" />

      {/* title + url (on a phone the title keeps some room before the controls) */}
      <div className="flex min-w-0 items-center gap-2 max-sm:min-w-[84px] max-sm:shrink">
        <PageSwitcher />
        {review && !review.url.startsWith("upload://") && <AddressField />}
        {review && isPending(review) && !navigatedAway && <PendingChip />}
        <DuplicateChip />
        {review?.mode === "live" && <SiteLogin />}
        {review?.mode === "frozen" && !paused && review.kind !== "state" && (
          <span className="inline-flex items-center gap-1 rounded-full bg-blue-soft px-2 py-0.5 text-[11px] font-medium text-blue">
            <Snowflake size={11} /> Frozen
          </span>
        )}
        {/* a tab of the page (StateTabs): a picture of one state of it, not the page frozen */}
        {review?.kind === "state" && !paused && (
          <span data-testid="state-chip" className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-blue-soft px-2 py-0.5 text-[11px] font-medium text-blue">
            <Camera size={11} /> Saved state
          </span>
        )}
        {review?.mode === "upload" && (
          <span className="rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-ink-2">Uploaded file</span>
        )}
      </div>

      <div className="flex-1" />

      <AutoPagesToggle />
      <TextViewSwitch />

      {/* viewport */}
      <Menu>
        <MenuTrigger asChild>
          <button
            type="button"
            className="flex h-8 items-center gap-1.5 rounded-md px-2 text-[12.5px] font-medium text-ink hover:bg-hover"
            title="Viewport width"
          >
            <VpIcon size={14} className="text-ink-2" />
            <span className="mono max-sm:hidden">{viewport}</span>
            <ChevronDown size={13} className="text-ink-3" />
          </button>
        </MenuTrigger>
        <MenuContent align="end">
          <MenuLabel>Viewport</MenuLabel>
          {VIEWPORTS.map((v) => {
            const I = KIND_ICON[v.kind];
            return (
              <MenuItem key={v.width} onSelect={() => set({ viewport: v.width, fitZoom: true, selected: null, hover: null, measureTarget: null })}>
                <I size={13} className="text-ink-2" />
                <span className="flex-1">{v.label.split(" · ")[0]}</span>
                <span className={cn("mono text-[11.5px]", v.width === viewport ? "text-ink" : "text-ink-3")}>{v.width}</span>
              </MenuItem>
            );
          })}
        </MenuContent>
      </Menu>

      {/* zoom */}
      <div className="hidden h-8 items-center rounded-md bg-hover/70 px-0.5 sm:flex">
        <Tip label="Zoom out" kbd="⌘−" side="bottom">
          <IconButton size="sm" onClick={() => set({ zoom: Math.max(0.2, zoom / 1.2), fitZoom: false })}>
            <Minus size={13} />
          </IconButton>
        </Tip>
        <button
          type="button"
          onClick={() => set({ fitZoom: !fitZoom, zoom: fitZoom ? 1 : zoom })}
          className="mono w-12 text-center text-[11.5px] text-ink-2 hover:text-ink"
          title={fitZoom ? "Fit to canvas (click for 100%)" : "Click to fit"}
        >
          {Math.round(zoom * 100)}%
        </button>
        <Tip label="Zoom in" kbd="⌘+" side="bottom">
          <IconButton size="sm" onClick={() => set({ zoom: Math.min(3, zoom * 1.2), fitZoom: false })}>
            <Plus size={13} />
          </IconButton>
        </Tip>
      </div>

      <Tip label={useStore.getState().autoPages ? "Reload this page of the site" : "Reload page"} kbd="R" side="bottom">
        <IconButton className="max-sm:hidden" onClick={() => window.dispatchEvent(new CustomEvent("redline:reload"))}>
          <RotateCw size={15} />
        </IconButton>
      </Tip>

      {review?.mode === "live" && (
        <Tip
          label={scripts ? "Site scripts: on — click for a static render (server HTML + CSS only)" : "Site scripts: off (static render) — click to run the page's JavaScript"}
          kbd="⇧J"
          side="bottom"
        >
          <IconButton
            active={!scripts}
            aria-label={scripts ? "Site scripts: on" : "Site scripts: off"}
            className="max-sm:hidden"
            onClick={toggleScripts}
          >
            <Code2 size={15} />
          </IconButton>
        </Tip>
      )}

      {/* presence — other people (one avatar per account, however many tabs they have open) */}
      {others.length > 0 && (
        <div className="ml-1 flex items-center -space-x-1.5">
          {others.slice(0, 5).map((v) => (
            <Avatar key={v.user_id || v.key} name={v.name} color={v.color} src={v.avatar_url} size={24} className="ring-2 ring-paper" />
          ))}
          {others.length > 5 && <span className="pl-2 text-[11px] text-ink-3">+{others.length - 5}</span>}
        </div>
      )}

      <div className="mx-1 h-5 w-px bg-line max-sm:hidden" />

      {/* nothing to freeze or unfreeze while the frame shows no page of the project (another website, the live site of a frozen page) */}
      {!viewOnly && review && review.mode !== "upload" && review.kind !== "state" && !paused && (
        <Tip label={review.mode === "frozen" ? "Unfreeze — go back to the live page" : "Freeze — capture this exact version for everyone"} kbd="⇧F" side="bottom">
          <IconButton className="max-sm:hidden" onClick={() => void toggleFreeze()} disabled={freezing} active={review.mode === "frozen"}>
            {review.mode === "frozen" ? <Sun size={15} /> : <Snowflake size={15} />}
          </IconButton>
        </Tip>
      )}

      {!viewOnly && review && (
        <Tip label="Compare with Figma — every difference becomes a developer comment" kbd="⇧G" side="bottom">
          <IconButton className="max-sm:hidden" onClick={() => setFigmaOpen(true)} aria-label="Compare with Figma">
            <GitCompareArrows size={15} />
          </IconButton>
        </Tip>
      )}

      {!viewOnly && review && (
        <Tip label={review.mode === "upload" ? "Save this state as a new page — open drawer, dialog or locked menu, kept for everyone" : "Save this state as a tab — open drawer, dialog or hovered card, kept for everyone"} kbd="⇧P" side="bottom">
          <IconButton className="max-sm:hidden" onClick={() => setCapture(true)} aria-label={review.mode === "upload" ? "Save this state as a new page" : "Save this state as a tab"}>
            <Camera size={15} />
          </IconButton>
        </Tip>
      )}

      <Tip label="Full screen preview" kbd="F" side="bottom">
        <IconButton className="max-sm:hidden" onClick={() => set({ fullscreen: true })}>
          <Maximize2 size={15} />
        </IconButton>
      </Tip>

      <Tip label="Share & export" kbd="⇧S" side="bottom">
        <Button variant="primary" onClick={() => setShare(true)} className="ml-1 max-sm:px-2" aria-label="Share">
          <Share2 size={13} /> <span className="max-sm:hidden">Share</span>
        </Button>
      </Tip>
      <ShareDialog open={share} onOpenChange={setShare} />
      <CaptureStateDialog open={captureState} onOpenChange={(o) => setCapture(o)} />
      <FigmaCompareDialog open={figmaOpen} onOpenChange={setFigmaOpen} />
      <div className="ml-1">
        <AccountMenu size={26} />
      </div>
    </header>
  );
}

/**
 * A page Auto pages reached that the project doesn't have yet: it is added
 * with the first comment, drawing or copy change — or now, with "Add now".
 */
function PendingChip() {
  const [busy, setBusy] = useState(false);
  const editor = canAddPages();
  async function add() {
    setBusy(true);
    try {
      await ensurePage();
    } catch (e) {
      if (!quietError(e)) useStore.getState().toast((e as Error).message, "error");
    } finally {
      setBusy(false);
    }
  }
  return (
    <span className="flex shrink-0 items-center gap-1">
      <Tip label={editor ? "This address isn't a page of the project yet. Your first comment, drawing or copy change adds it — or add it now." : "This address isn't a page of the project yet. An editor adds it by commenting on it."} side="bottom">
        {/* on the narrowest phones an editor's "Add" says it all, and the page's name keeps the room */}
        <span data-testid="pending-chip" tabIndex={0} className={cn("whitespace-nowrap rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-ink-2 outline-none", editor && "max-[400px]:hidden")}>
          <span className="max-sm:hidden">Not in the project yet</span>
          {/* phones: the short form, so viewers get the cue too and "Add now" doesn't stand alone */}
          <span className="sm:hidden">New</span>
        </span>
      </Tip>
      {editor && (
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => void add()} className="h-6 px-2 text-[11.5px]">
          {busy ? (
            "Adding…"
          ) : (
            <>
              <span className="max-[400px]:hidden">Add now</span>
              <span className="min-[401px]:hidden">Add</span>
            </>
          )}
        </Button>
      )}
    </span>
  );
}

const AUTO_TIP = "Auto pages — browse the site; a page is added to the project the first time someone comments on it, filed in folders that follow its address.";

/**
 * The project's Auto pages switch in the top bar (D3): admins flip it for
 * everyone (⇧A); editors and viewers see its state, read-only. Hidden
 * until the database has migration 012.
 */
function AutoPagesToggle() {
  const on = useStore((s) => s.autoPages);
  const available = useStore((s) => Boolean(s.pageIndex?.features.auto));
  const admin = useStore((s) => s.home?.role === "admin" && !s.viewOnly);
  if (!available) return null;
  if (!admin) {
    return (
      <Tip label={<span className="block max-w-[260px] whitespace-normal leading-snug">{AUTO_TIP} Set by a project admin.</span>} side="bottom">
        <span data-testid="auto-pages-state" tabIndex={0} className="flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2 text-[12px] text-ink-2 outline-none max-md:hidden">
          <Wand2 size={13} className="text-ink-3" /> Auto pages: {on ? "on" : "off"}
        </span>
      </Tip>
    );
  }
  return (
    <>
      {/* phones: the same switch as an icon */}
      <Tip label={on ? "Auto pages: on" : "Auto pages: off"} kbd="⇧A" side="bottom">
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label="Auto pages"
          onClick={() => void setAutoPages(!on)}
          className={cn("flex h-8 w-8 shrink-0 items-center justify-center rounded-md md:hidden", on ? "bg-ink text-white" : "text-ink-2 hover:bg-hover")}
        >
          <Wand2 size={15} />
        </button>
      </Tip>
      <Tip label={<span className="block max-w-[260px] whitespace-normal leading-snug">{AUTO_TIP}</span>} kbd="⇧A" side="bottom">
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label="Auto pages"
          onClick={() => void setAutoPages(!on)}
          className="flex h-8 shrink-0 items-center gap-2 rounded-md px-2 text-[12px] font-medium text-ink hover:bg-hover max-md:hidden"
        >
          <span aria-hidden className={cn("relative h-[14px] w-[24px] shrink-0 rounded-full transition-colors", on ? "bg-ink" : "bg-line-strong")}>
            <span className={cn("absolute top-[2px] h-[10px] w-[10px] rounded-full bg-panel shadow-sm transition-[left]", on ? "left-[12px]" : "left-[2px]")} />
          </span>
          Auto pages
        </button>
      </Tip>
    </>
  );
}

const VIEW_OPTIONS: { value: TextView; label: string; title: string }[] = [
  { value: "original", label: "Original", title: "The page as it is — copy changes hidden" },
  { value: "edited", label: "Edited", title: "The new copy, exactly as the site would show it" },
  { value: "changes", label: "Changes", title: "Track changes: new copy highlighted, removed copy struck through" },
];

/**
 * Original · Edited · Changes — how copy edits show on the page. Visible once
 * the page has copy changes, or while the Text tool is on.
 */
function TextViewSwitch() {
  const count = useStore((s) => s.textEdits.length);
  const mode = useStore((s) => s.mode);
  const view = useStore((s) => s.textView);
  const setView = useStore((s) => s.setTextView);
  if (!count && mode !== "text") return null;
  return (
    <div className="flex items-center gap-2" data-text-view={view}>
      <span className="hidden items-center gap-1.5 whitespace-nowrap text-[12px] text-ink-2 lg:inline-flex" aria-live="polite">
        <span className="h-1.5 w-1.5 rounded-full bg-copy" />
        <span className="num">{count}</span> copy change{count === 1 ? "" : "s"}
      </span>
      <Tip label="How copy changes show on the page" kbd="⇧T" side="bottom">
        <div role="group" aria-label="Copy view" className="hidden md:block">
          <Segmented value={view} onChange={setView} options={VIEW_OPTIONS} />
        </div>
      </Tip>
      {/* narrow screens: the active view, the others in a menu — the page title keeps its room */}
      <Menu>
        <MenuTrigger asChild>
          <button
            type="button"
            aria-label={`Copy view: ${VIEW_OPTIONS.find((o) => o.value === view)?.label}`}
            className="flex h-8 items-center gap-1 rounded-md px-1.5 text-[12px] font-medium text-ink hover:bg-hover md:hidden"
          >
            <span className="h-1.5 w-1.5 rounded-full bg-copy" />
            {VIEW_OPTIONS.find((o) => o.value === view)?.label}
            <ChevronDown size={12} className="text-ink-3" />
          </button>
        </MenuTrigger>
        <MenuContent align="end">
          <MenuLabel>Copy changes ({count})</MenuLabel>
          {VIEW_OPTIONS.map((o) => (
            <MenuItem key={o.value} onSelect={() => setView(o.value)}>
              <span className="w-3 text-copy">{view === o.value ? "•" : ""}</span>
              <span className="flex flex-col">
                <span>{o.label}</span>
                <span className="text-[11px] text-ink-3">{o.title}</span>
              </span>
            </MenuItem>
          ))}
        </MenuContent>
      </Menu>
      <div className="mx-0.5 h-5 w-px bg-line max-sm:hidden" />
    </div>
  );
}

/**
 * "Signed in to <site>": a login landed on the reviewed site for this
 * account (someone signed in there in Browse mode); "Forget login" drops it.
 * Cookies the site set without a login are not announced here — nearly every
 * site sets some — but the page menu offers "Forget session" for them. Hidden
 * on narrow screens like the host link next to it.
 */
function SiteLogin() {
  useSiteSessionSync();
  const session = useStore((s) => s.siteSession);
  if (!session?.signedIn) return null;
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          className="hidden h-6 shrink-0 items-center gap-1 rounded-full bg-hover px-2 text-[11px] font-medium text-ink-2 hover:text-ink md:inline-flex"
          title={`Redline keeps your login on ${session.site} for this account`}
          aria-label={`Signed in to ${session.site}`}
        >
          <KeyRound size={11} className="text-green" />
          <span className="max-w-[160px] truncate">Signed in to {session.site}</span>
          <ChevronDown size={11} className="text-ink-3" />
        </button>
      </MenuTrigger>
      <MenuContent align="start" className="w-[260px]">
        <MenuLabel>Login on {session.site}</MenuLabel>
        <div className="px-2 pb-1.5 text-[11.5px] leading-snug text-ink-3">Kept for your Redline account only — teammates sign in themselves.</div>
        <MenuSeparator />
        <MenuItem onSelect={forgetSiteSession}>
          <LogOut size={13} className="text-ink-2" /> Forget login
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
