"use client";

import { useStore } from "@/lib/store";
import type { Anchor } from "@/lib/types";
import { boxModel, buildSelector, pageRect, pathLabel, resolveSelector, targetAt, type Rect } from "./dom";

/**
 * Owns the review iframe. Because the proxied page is same-origin we can talk
 * to its DOM directly; the bridge script only reports navigation intents.
 */
export class FrameController {
  iframe: HTMLIFrameElement | null = null;
  private cleanup: Array<() => void> = [];
  private docCleanup: Array<() => void> = [];
  private raf = 0;
  private mutationTimer = 0;
  /** a navigation the page asked for: a link (`newTab` for target=_blank), a GET form, `location.href`, or `window.open` (`popup`) */
  onNavigate: ((url: string, how: "here" | "new-tab" | "popup") => void) | null = null;
  /**
   * The document moved to another address without loading a new one (a
   * single-page app's router, a hash route, Back inside it). `touched`: the
   * reviewer had used the page by then; before that it is the site settling
   * on its own address. `kind`: push, replace, pop or hash.
   */
  onLocation: ((url: string, touched: boolean, kind: string) => void) | null = null;
  /** the document's title changed (client-rendered sites rename it after a route change) */
  onTitle: ((title: string) => void) | null = null;
  /**
   * A proxied document started in the frame (the bridge's first message) —
   * including ones the host never asked for: a form the browser submitted, a
   * redirect after a login. `url` is what was requested, `finalUrl` where the
   * site answered from.
   */
  onDocument: ((url: string, finalUrl: string, alreadyLoaded: boolean) => void) | null = null;
  /** the document handleLoad last marked ready */
  private readyDoc: Document | null = null;
  /** the frame landed on a document we can't reach (another origin, e.g. a site that sent itself home after a login) */
  onEscaped: (() => void) | null = null;
  /** overlay elements that must move with the page (translated by -scroll) */
  private followers = new Set<HTMLElement>();
  /** the page's own scripts destroyed the document (see bridge.ts) */
  onCrashed: ((reason: string) => void) | null = null;

  attach(iframe: HTMLIFrameElement) {
    this.detach();
    this.iframe = iframe;
    const onLoad = () => this.handleLoad();
    iframe.addEventListener("load", onLoad);
    const onMsg = (e: MessageEvent) => {
      const d = e.data;
      if (!d || !d.__redline) return;
      if (e.source !== iframe.contentWindow) return;
      if (d.type === "navigate") this.onNavigate?.(d.url, d.popup ? "popup" : d.newTab ? "new-tab" : "here");
      if (d.type === "bridge-hello") this.onDocument?.(String(d.url || ""), String(d.finalUrl || d.url || ""), this.isReadyDocument());
      if (d.type === "location" && typeof d.url === "string") this.onLocation?.(d.url, Boolean(d.touched), String(d.kind || ""));
      if (d.type === "title" && typeof d.title === "string") this.onTitle?.(d.title);
      if (d.type === "crashed") this.onCrashed?.(String(d.reason || ""));
      if (d.type === "hover-locked") {
        useStore.getState().set({ hoverLocked: true });
        if (!d.count)
          useStore.getState().toast("Nothing is hovered right now. Switch to Browse (V), hover the menu or element, press H to lock it, then comment or inspect it.");
      }
      if (d.type === "hover-unlocked") useStore.getState().set({ hoverLocked: false });
    };
    window.addEventListener("message", onMsg);
    this.cleanup.push(() => iframe.removeEventListener("load", onLoad), () => window.removeEventListener("message", onMsg));
    // If the proxied document is already loaded (e.g. fast cache), initialise now.
    const doc = iframe.contentDocument;
    const root = doc?.documentElement;
    if (doc?.readyState === "complete" && root && (root.hasAttribute("data-redline") || root.hasAttribute("data-redline-error"))) {
      this.handleLoad();
    }
  }

  /**
   * Whether a bridge hello comes from the document already marked ready. A
   * small or cached page can fire its load event (handleLoad) before its
   * hello is delivered; that late hello is not "a new document is starting".
   * Every navigation brings a new Document object, so identity is enough —
   * also for frozen copies stored with an older bridge.
   */
  private isReadyDocument(): boolean {
    const doc = this.doc;
    return Boolean(doc && doc === this.readyDoc && doc.readyState === "complete");
  }

  detach() {
    this.cleanDoc();
    this.cleanup.forEach((f) => f());
    this.cleanup = [];
    this.iframe = null;
    cancelAnimationFrame(this.raf);
    clearTimeout(this.mutationTimer);
  }

  get doc(): Document | null {
    try {
      return this.iframe?.contentDocument ?? null;
    } catch {
      return null;
    }
  }
  get win(): Window | null {
    try {
      return this.iframe?.contentWindow ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Drop the listeners on the previous document (navigation / reload) — each
   * in its own try: once the frame is cross-origin, even removeEventListener
   * on the old window throws, and the escape in handleLoad must still run.
   */
  private cleanDoc() {
    this.docCleanup.forEach((f) => {
      try {
        f();
      } catch {
        /* the old window is gone */
      }
    });
    this.docCleanup = [];
    // the outgoing document's debounced layout report must not run against the next one
    clearTimeout(this.mutationTimer);
    this.readyDoc = null;
  }

  private handleLoad() {
    this.cleanDoc();
    const doc = this.doc;
    const win = this.win;
    const st = useStore.getState();
    if (!doc || !win) {
      // A window we can't look into is a cross-origin document: the page left
      // the proxy (a browser without the Navigation API let a post-login
      // `location.href = "https://site/…"` through). The host brings it back.
      // a scroll meant for the frozen copy is not for whatever loaded instead
      this.pendingScroll = null;
      if (this.iframe?.contentWindow && this.onEscaped) {
        this.onEscaped();
        return;
      }
      st.set({ frameReady: false, frameError: "The page could not be accessed." });
      return;
    }
    if (doc.documentElement?.getAttribute("data-redline-error")) {
      this.pendingScroll = null;
      st.set({ frameReady: false, frameError: doc.title || "The page could not be loaded." });
      return;
    }
    const restore = this.pendingScroll;
    this.pendingScroll = null;
    if (restore) win.scrollTo(restore.x, restore.y);
    this.readyDoc = doc;
    st.set({ frameReady: true, frameError: null, hoverLocked: false, scroll: { x: win.scrollX, y: win.scrollY } });
    this.reportSize();

    // Overlays follow the page synchronously, inside the scroll event itself
    // (before the browser paints); React state follows a frame later for the
    // logic that needs it. A non-passive wheel listener keeps wheel scrolling
    // on the main thread so the page and the overlays move in the same frame
    // instead of the compositor moving the page one frame ahead.
    const onScroll = () => {
      this.applyScroll(win.scrollX, win.scrollY);
      cancelAnimationFrame(this.raf);
      this.raf = requestAnimationFrame(() => {
        useStore.getState().set({ scroll: { x: win.scrollX, y: win.scrollY } });
      });
    };
    win.addEventListener("scroll", onScroll, { passive: true });
    const onWheel = () => {};
    doc.addEventListener("wheel", onWheel, { passive: false });
    this.applyScroll(win.scrollX, win.scrollY);

    const ro = new ResizeObserver(() => this.reportSize());
    ro.observe(doc.documentElement);
    if (doc.body) ro.observe(doc.body);

    const mo = new MutationObserver(() => {
      clearTimeout(this.mutationTimer);
      this.mutationTimer = window.setTimeout(() => {
        this.reportSize();
        useStore.getState().set({ layoutTick: useStore.getState().layoutTick + 1 });
      }, 150);
    });
    mo.observe(doc.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "hidden", "open"] });

    // Keyboard events inside the frame should still drive our shortcuts —
    // except what is typed into the page's own fields: forwarded events carry
    // no target, so the shortcut handler can't tell "," in a search box from
    // the Settings shortcut. Modifier keys still pass so deep-select tracks
    // them; Escape leaves the field, like in Redline's own inputs.
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = Boolean(t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable));
      if (typing && e.key === "Escape" && e.type === "keydown") t?.blur();
      if (typing && e.key !== "Control" && e.key !== "Meta") return;
      const clone = new KeyboardEvent(e.type, e);
      window.dispatchEvent(clone);
    };
    doc.addEventListener("keydown", onKey);
    doc.addEventListener("keyup", onKey);

    // Fonts may finish after load; re-anchor once they settle.
    doc.fonts?.ready.then(() => this.reportSize()).catch(() => {});

    this.docCleanup.push(
      () => win.removeEventListener("scroll", onScroll),
      () => doc.removeEventListener("wheel", onWheel),
      () => ro.disconnect(),
      () => mo.disconnect(),
      () => doc.removeEventListener("keydown", onKey),
      () => doc.removeEventListener("keyup", onKey),
    );
  }

  /** Register an overlay element positioned in page coordinates. Returns the unregister function. */
  follow(el: HTMLElement): () => void {
    this.followers.add(el);
    const win = this.win;
    const x = win?.scrollX ?? useStore.getState().scroll.x;
    const y = win?.scrollY ?? useStore.getState().scroll.y;
    el.style.transform = `translate(${-x}px, ${-y}px)`;
    return () => {
      this.followers.delete(el);
    };
  }

  private applyScroll(x: number, y: number) {
    const t = `translate(${-x}px, ${-y}px)`;
    this.followers.forEach((el) => {
      el.style.transform = t;
    });
  }

  private reportSize() {
    const doc = this.doc;
    if (!doc?.documentElement) return;
    const h = Math.max(
      doc.documentElement.scrollHeight,
      doc.body?.scrollHeight ?? 0,
      doc.documentElement.clientHeight,
    );
    const w = Math.max(doc.documentElement.scrollWidth, doc.documentElement.clientWidth);
    const st = useStore.getState();
    if (st.docSize.w !== w || st.docSize.h !== h) st.set({ docSize: { w, h }, layoutTick: st.layoutTick + 1 });
  }

  /** Convert host client coords → iframe viewport coords, given the frame's on-screen rect and zoom. */
  toViewport(clientX: number, clientY: number, frameRect: DOMRect, zoom: number) {
    return { vx: (clientX - frameRect.left) / zoom, vy: (clientY - frameRect.top) / zoom };
  }

  elementAtViewport(vx: number, vy: number, deep: boolean): Element | null {
    const doc = this.doc;
    if (!doc) return null;
    return targetAt(doc, vx, vy, deep);
  }

  elementAtPage(px: number, py: number, deep: boolean): Element | null {
    const win = this.win;
    if (!win) return null;
    return this.elementAtViewport(px - win.scrollX, py - win.scrollY, deep);
  }

  hoverInfo(el: Element) {
    return { rect: pageRect(el), label: pathLabel(el, 3), box: boxModel(el) };
  }

  anchorFor(px: number, py: number, region: Rect | null, deep = false): Anchor {
    const el = this.elementAtPage(px, py, deep);
    if (!el || el === this.doc?.body || el === this.doc?.documentElement) {
      return { selector: null, fx: 0, fy: 0, px, py, region, element_label: null };
    }
    const r = pageRect(el);
    return {
      selector: buildSelector(el),
      fx: r.w ? (px - r.x) / r.w : 0,
      fy: r.h ? (py - r.y) / r.h : 0,
      px,
      py,
      region,
      element_label: pathLabel(el, 3),
    };
  }

  /** Where a pin should be drawn now (page coords). `detached` when its element is gone. */
  resolveAnchor(a: Anchor): { x: number; y: number; detached: boolean; rect: Rect | null } {
    const doc = this.doc;
    // region comments are absolute on the page by design
    if (!doc || a.region) return { x: a.px, y: a.py, detached: false, rect: null };
    const el = resolveSelector(doc, a.selector);
    if (!el) return { x: a.px, y: a.py, detached: Boolean(a.selector), rect: null };
    const r = pageRect(el);
    if (r.w === 0 && r.h === 0) return { x: a.px, y: a.py, detached: true, rect: null };
    return { x: r.x + a.fx * r.w, y: r.y + a.fy * r.h, detached: false, rect: r };
  }

  /** Pin / release the page's current hover state (see bridge.ts). */
  lockHover(on: boolean) {
    try {
      this.win?.postMessage({ __redline: true, type: on ? "hover-lock" : "hover-unlock" }, "*");
    } catch {
      /* ignore */
    }
  }

  scrollBy(dx: number, dy: number) {
    this.win?.scrollBy(dx, dy);
  }

  scrollToPage(y: number, x?: number) {
    const win = this.win;
    if (!win) return;
    const vh = win.innerHeight;
    win.scrollTo({ top: Math.max(0, y - vh / 2), left: x != null ? Math.max(0, x - win.innerWidth / 2) : win.scrollX, behavior: "smooth" });
  }

  /** The bridge's synchronous hooks in the document now in the frame (see bridge.ts), if it has them. */
  private get hooks(): BridgeHooks | null {
    try {
      return (this.win as (Window & { __redline?: BridgeHooks }) | null)?.__redline ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Holds the page's current hover/focus state (the card or menu under the
   * pointer) for a capture, without the "hover locked" banner — or keeps an
   * H lock already in place. Says how many of the page's :hover and
   * :focus-within rules apply to what is held (hover 0 = nothing looks
   * hovered) and whether this call took the hold: release it only then.
   */
  holdHover(): HoverHold {
    try {
      const h = this.hooks?.holdHover?.();
      if (h) return h;
    } catch {
      /* the document is gone */
    }
    return { hover: 0, focus: 0, took: false };
  }

  releaseHover() {
    try {
      this.hooks?.releaseHover?.();
    } catch {
      /* the document is gone */
    }
  }

  /**
   * The path the reviewer has moved to inside the document now in the frame
   * (a router link they clicked: pushState onto another path), or null while
   * it still shows the page it loaded as. The site moving its own address
   * (a canonical path or locale prefix on boot) doesn't count; see bridge.ts.
   */
  movedTo(): string | null {
    try {
      return this.hooks?.movedTo?.() ?? null;
    } catch {
      return null;
    }
  }

  /**
   * The site address the live document shows right now (bridge version 2),
   * or null for a frozen copy, an upload, or a document without the hook.
   * Authoritative at the moment of a markup, even if a location message was
   * missed.
   */
  currentUrl(): string | null {
    try {
      if (this.doc?.location.pathname.startsWith("/api/snapshot")) return null;
      return this.hooks?.currentUrl?.() ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Load `src` into the frame — the one place the frame is ever pointed
   * anywhere. Each load gets a fresh <iframe> (Stage keys it by
   * `frameTarget.n`): a new frame's first document adds no entry to the
   * browser's history, so Back and Forward are the host's to manage (see
   * lib/pages/session.ts), and switching the page being reviewed never
   * reloads the site.
   */
  load(src: string) {
    const st = useStore.getState();
    // a live load leaves any saved state's tab (the live frame is the one shown again)
    st.set({ frameTarget: { src, n: (st.frameTarget?.n ?? 0) + 1 }, tabFrame: null, frameReady: false, frameError: null, hoverLocked: false, hover: null, selected: null, measureTarget: null });
  }

  /**
   * Show a saved state's frozen copy in the second frame (a tab of the
   * page): the live frame keeps its document, hidden, for when the page's own
   * tab is picked again (`hideTab`).
   */
  showTab(src: string) {
    const st = useStore.getState();
    st.set({ tabFrame: { src, n: (st.tabFrame?.n ?? 0) + 1 }, frameReady: false, frameError: null, hoverLocked: false, hover: null, selected: null, measureTarget: null });
  }

  /** Back to the live frame, still loaded: Stage attaches it again, and its document is ready as it was. */
  hideTab() {
    useStore.getState().set({ tabFrame: null, frameReady: false, hover: null, selected: null, measureTarget: null });
  }

  /** Scroll position to restore once the next document has loaded (a page frozen halfway down opens there). */
  private pendingScroll: { x: number; y: number } | null = null;
  scrollAfterLoad(pos: { x: number; y: number }) {
    this.pendingScroll = pos;
  }

  /** Scroll all the way down (and back) so lazy content renders before a freeze. */
  async warmUp() {
    const win = this.win;
    const doc = this.doc;
    if (!win || !doc) return;
    const start = { x: win.scrollX, y: win.scrollY };
    const step = Math.max(400, win.innerHeight * 0.8);
    let y = 0;
    const max = () => doc.documentElement?.scrollHeight ?? 0;
    while (y < max() && y < 60000) {
      win.scrollTo(start.x, y);
      await new Promise((r) => setTimeout(r, 90));
      y += step;
    }
    win.scrollTo(start.x, start.y);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** What the bridge's holdHover reports (see bridge.ts). */
export interface HoverHold {
  hover: number;
  focus: number;
  took: boolean;
}

interface BridgeHooks {
  holdHover?: () => HoverHold;
  releaseHover?: () => void;
  movedTo?: () => string | null;
  currentUrl?: () => string;
}

let singleton: FrameController | null = null;
export function frame(): FrameController {
  if (!singleton) singleton = new FrameController();
  return singleton;
}
