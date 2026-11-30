/**
 * Redline bridge — injected as the first script of every proxied page.
 * Runs inside the iframe (same origin as the host app). Keeps the page
 * well-behaved inside the review canvas and reports navigation intents.
 *
 * Built to /public/bridge.js by `npm run build:bridge` (esbuild, IIFE).
 */
import { isFrameAddress, isOwnPath, isProxyMachinery } from "../lib/proxy/own-paths";

(() => {
  const w = window as Window & { __redline?: unknown };
  if (w.__redline) return;

  const script = document.currentScript as HTMLScriptElement | null;
  const originalUrl = script?.dataset.redlineUrl || "";
  const finalUrl = script?.dataset.redlineFinal || originalUrl;
  // version 2: also reports same-document moves (`location`) and title changes (`title`), and has currentUrl()
  w.__redline = { originalUrl, finalUrl, version: 2 };

  const post = (msg: Record<string, unknown>) => {
    try {
      window.parent.postMessage({ __redline: true, ...msg }, "*");
    } catch {
      /* ignore */
    }
  };

  // ── Same-origin routing ──────────────────────────────────────────────────
  // The document runs on the Redline origin (no <base>), so the site's own
  // scripts resolve relative URLs against us and absolute site URLs would hit
  // CORS. Route GET fetch()/XHR aimed at the site through the proxy. Scripts,
  // images and other elements are handled by the proxy rewrite + src/proxy.ts.
  const appOrigin = location.origin;
  let siteOrigin = "";
  try {
    siteOrigin = new URL(finalUrl).origin;
  } catch {
    /* ignore */
  }
  const proxied = (u: string): string => `${appOrigin}/api/proxy?url=${encodeURIComponent(u)}`;

  // Show the page its own path. Frameworks read window.location on start-up
  // (Next.js builds its router state from it; breadcrumbs print it), and
  // "/api/proxy?url=…" would leak into the page and cause hydration
  // mismatches. Same origin, so replaceState is allowed; src/proxy.ts routes
  // any request for that path back to the site. Only an address that is
  // exactly one of Redline's routes (a site's own /pricing or /account) is
  // left alone: as the document's address it would become the Referer of
  // every image the page's scripts add, and the middleware would take those
  // for requests from Redline's own page. A shop's /account/overview is not
  // one of them and is shown as is (see src/lib/proxy/own-paths.ts).
  try {
    const site = new URL(finalUrl);
    if (location.pathname.startsWith("/api/proxy") && !isOwnPath(site.pathname)) {
      history.replaceState(history.state, "", site.pathname + site.search + site.hash);
    }
  } catch {
    /* ignore */
  }
  // ── Same-document moves ──────────────────────────────────────────────────
  // Freezing files the page under the review's address, so the host asks
  // first when the reviewer has moved to another page inside this document
  // (a router link: pushState). Sites also move their own address with no
  // one asking — a canonical path or locale prefix on boot, mostly with
  // replaceState, sometimes pushState — and that is still the same page. So
  // only a push to another path AFTER the reviewer's first input in this
  // document counts; everything else just moves the baseline along.
  const normPath = (p: string): string => {
    let x = p;
    try {
      x = decodeURIComponent(p);
    } catch {
      /* a malformed escape: compare as it is */
    }
    return x.replace(/\/(?:index\.html?)?$/i, "") || "/";
  };
  const pathOf = (u: string | URL | null | undefined): string | null => {
    if (u == null) return null;
    try {
      return new URL(String(u), location.href).pathname;
    } catch {
      return null;
    }
  };
  let basePath = location.pathname;
  let pushedAway = false;
  let touched = false;
  const firstInput = () => {
    touched = true;
    window.removeEventListener("pointerdown", firstInput, true);
    window.removeEventListener("keydown", firstInput, true);
  };
  window.addEventListener("pointerdown", firstInput, true);
  window.addEventListener("keydown", firstInput, true);
  const nativePush = history.pushState;
  const nativeReplace = history.replaceState;
  history.pushState = function (this: History, data: unknown, unused: string, url?: string | URL | null) {
    const before = location.pathname;
    const r = nativePush.call(this, data, unused, url);
    const after = pathOf(url) ?? before;
    if (normPath(after) !== normPath(before)) {
      if (touched) pushedAway = true;
      else basePath = location.pathname;
    }
    reportLocation("push");
    return r;
  };
  history.replaceState = function (this: History, data: unknown, unused: string, url?: string | URL | null) {
    const r = nativeReplace.call(this, data, unused, url);
    // a replace is the page settling on its own address, not a move — unless the reviewer already moved away
    if (!pushedAway) basePath = location.pathname;
    reportLocation("replace");
    return r;
  };
  /** Where the reviewer has moved to inside this document (a path), or null while it still shows the page it loaded as. */
  const movedTo = (): string | null => (pushedAway && normPath(location.pathname) !== normPath(basePath) ? location.pathname : null);

  /**
   * The site address the document shows right now. Normally the site's
   * origin plus the path the page sees (see the replaceState above); a page
   * at one of Redline's own paths keeps its /api/proxy address, so its own
   * address is the one it was served for, with whatever hash it has moved to.
   */
  const currentUrl = (): string => {
    try {
      if (!siteOrigin) return finalUrl;
      if (location.pathname.startsWith("/api/")) {
        const u = new URL(finalUrl);
        u.hash = location.hash;
        return u.toString();
      }
      return siteOrigin + location.pathname + location.search + location.hash;
    } catch {
      return finalUrl;
    }
  };
  // Same-document moves for the host (Auto pages follows them to the page
  // of the new address): routers push and replace several times per click,
  // so the report waits for the end of the task and is only sent when the
  // address actually changed. `touched` tells a move the reviewer caused
  // from the site settling on its own address before anyone did anything.
  let reportedUrl = currentUrl();
  let reportTimer = 0;
  let reportKind = "";
  const reportLocation = (kind: string) => {
    reportKind = reportKind === "pop" ? reportKind : kind;
    if (reportTimer) return;
    reportTimer = window.setTimeout(() => {
      reportTimer = 0;
      const url = currentUrl();
      const how = reportKind;
      reportKind = "";
      if (url === reportedUrl) return;
      reportedUrl = url;
      post({ type: "location", url, touched, kind: how });
    }, 0);
  };
  window.addEventListener("popstate", () => reportLocation("pop"));
  window.addEventListener("hashchange", () => reportLocation("hash"));

  /** Absolute site URL for a request, or null if it should be left alone. */
  const siteUrlFor = (raw: string): string | null => {
    let u: URL;
    try {
      u = new URL(raw, document.baseURI);
    } catch {
      return null;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.origin === appOrigin) {
      // our own endpoints stay ours; anything else was meant for the site
      if (isProxyMachinery(u.pathname)) return null;
      return siteOrigin ? siteOrigin + u.pathname + u.search : null;
    }
    return u.toString();
  };

  if (siteOrigin) {
    // Every method: sites search, add to cart and talk GraphQL with POST as
    // much as they GET; the proxy forwards method, body and headers.
    const nativeFetch = window.fetch;
    window.fetch = function (input: RequestInfo | URL, init?: RequestInit) {
      try {
        const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const target = siteUrlFor(raw);
        if (target) {
          const req = input instanceof Request ? new Request(proxied(target), input) : proxied(target);
          // the site's own cookies never travel anyway; drop credential modes that would trip CORS logic
          const next: RequestInit = { ...(init || {}) };
          if (next.credentials === "include") next.credentials = "same-origin";
          if (next.mode === "no-cors") delete next.mode;
          return nativeFetch.call(window, req, next);
        }
      } catch {
        /* fall through */
      }
      return nativeFetch.call(window, input, init);
    };

    const xhrOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
      let u: string | URL = url;
      try {
        const target = siteUrlFor(String(url));
        if (target) u = proxied(target);
      } catch {
        /* ignore */
      }
      return (xhrOpen as unknown as (...a: unknown[]) => void).apply(this, [method, u, ...rest]);
    } as typeof XMLHttpRequest.prototype.open;

    if (navigator.sendBeacon) {
      const beacon = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = (url: string | URL, data?: BodyInit | null) => {
        try {
          const target = siteUrlFor(String(url));
          return beacon(target ? proxied(target) : url, data);
        } catch {
          return beacon(url, data);
        }
      };
    }

  }

  // ── Keep the page from escaping or hijacking the host origin ─────────────
  try {
    if ("serviceWorker" in navigator) {
      Object.defineProperty(navigator.serviceWorker, "register", {
        value: () => Promise.reject(new Error("blocked by Redline")),
        configurable: true,
      });
    }
  } catch {
    /* ignore */
  }
  // Blocking dialogs would freeze the review canvas.
  window.alert = (m?: unknown) => console.log("[page alert]", m);
  window.confirm = () => false;
  window.prompt = () => null;
  window.open = (url?: string | URL) => {
    if (url) post({ type: "navigate", url: new URL(String(url), finalUrl).toString(), popup: true });
    return null;
  };
  window.print = () => {};

  // Frame-busting: many scripts do `if (top !== self) top.location = self.location`.
  // The iframe sandbox blocks top navigation; we just swallow the resulting errors.
  window.addEventListener("error", (e) => {
    if (/top\.location|parent\.location/.test(String(e.message))) e.preventDefault();
  });

  // ── Navigation intents ───────────────────────────────────────────────────
  document.addEventListener(
    "click",
    (e) => {
      if (e.defaultPrevented) return;
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a) return;
      const href = a.getAttribute("href") || "";
      if (!href || href.startsWith("#") || /^(javascript|mailto|tel):/i.test(href)) return;
      let abs: string;
      try {
        abs = new URL(href, finalUrl).toString();
      } catch {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      post({ type: "navigate", url: abs, newTab: a.target === "_blank" });
    },
    true,
  );

  // Forms, in the bubble phase so the page's own handler runs first: a
  // React/Vue login form calls preventDefault() and posts with fetch(), which
  // the proxy already carries — stepping in before it would turn the form's
  // fields (the password among them) into a GET query string. GET forms
  // navigate with their fields in the query, as the browser would; POST forms
  // are submitted by the browser to the proxy, which follows the redirects
  // and answers with the next page, so the frame simply shows it.
  /**
   * Route a form that is about to be submitted. Returns true when the bridge
   * took the navigation itself (a GET form: the host loads the URL with the
   * fields in its query); otherwise the form's action now points at the
   * proxy and the browser may go ahead.
   */
  const routeForm = (form: HTMLFormElement, submitter: HTMLElement | null): boolean => {
    const method = (submitter?.getAttribute("formmethod") || form.getAttribute("method") || "get").toLowerCase();
    const action = submitter?.getAttribute("formaction") || form.getAttribute("action") || finalUrl;
    const abs = siteUrlFor(action);
    if (!abs) return false;
    if (method === "get") {
      const url = new URL(abs);
      new FormData(form).forEach((v, k) => url.searchParams.set(k, String(v)));
      post({ type: "navigate", url: url.toString() });
      return true;
    }
    // the attribute, not form.action — a field named "action" shadows that property
    form.setAttribute("action", proxied(abs));
    return false;
  };
  window.addEventListener("submit", (e) => {
    if (e.defaultPrevented) return;
    const form = e.target as HTMLFormElement;
    if (!(form instanceof HTMLFormElement)) return;
    if (routeForm(form, (e as SubmitEvent).submitter as HTMLElement | null)) e.preventDefault();
  });
  // jQuery-era logins call form.submit(), which fires no submit event
  // (requestSubmit() does, and is covered above): route it the same way
  const nativeSubmit = HTMLFormElement.prototype.submit;
  HTMLFormElement.prototype.submit = function (this: HTMLFormElement) {
    try {
      if (routeForm(this, null)) return;
    } catch {
      /* submit as is */
    }
    return nativeSubmit.call(this);
  };

  // Where a page sends itself after a script-driven login: NextAuth and
  // friends do `window.location.href = data.url` with the site's absolute
  // URL, which would carry the frame off to the real origin (and out of
  // Redline). The Navigation API sees every such navigation — location.href,
  // assign(), replace(), meta refresh — before it starts; hand it to the host,
  // which loads the page through the proxy. Browsers without the API keep the
  // previous behaviour (the host notices the frame left and reloads).
  type NavigateEvent = Event & { destination: { url: string; sameDocument: boolean }; navigationType: string; hashChange: boolean; downloadRequest: string | null; formData: FormData | null };
  const nav = (window as Window & { navigation?: EventTarget }).navigation;
  // a router built on the Navigation API moves without pushState
  nav?.addEventListener("currententrychange", () => reportLocation("push"));
  if (nav) {
    nav.addEventListener("navigate", (ev) => {
      const e = ev as NavigateEvent;
      // SPA routers push/replace state all the time: same-document, not ours
      // to touch. A form submission carries its fields as formData — the
      // submit handling above already pointed it at the proxy, and loading
      // its action as a GET here would drop the fields (the password).
      if (!e.cancelable || e.destination.sameDocument || e.navigationType === "traverse" || e.hashChange || e.downloadRequest || e.formData) return;
      // A path on our origin is the site's own path (see the replaceState
      // above); Redline's own frame addresses stay as they are — above all
      // the host moving this frame to /api/snapshot/… when the page is
      // frozen, which also fires here while this document is still alive.
      try {
        const d = new URL(e.destination.url);
        if (d.origin === appOrigin && isFrameAddress(d.pathname)) return;
      } catch {
        return;
      }
      const target = siteUrlFor(e.destination.url);
      if (!target) return;
      e.preventDefault();
      post({ type: "navigate", url: target });
    });
  }

  // ── Hover lock ───────────────────────────────────────────────────────────
  // Menus, tooltips and hover cards vanish the moment the pointer leaves for
  // the toolbar. On request from the host, pin the page's current hover state:
  // every element that is :hover / :focus-within right now gets an attribute,
  // every stylesheet rule that mentions :hover / :focus-within is cloned to
  // match that attribute, and the pointer-leave family of events no longer
  // reaches the page's scripts, so JS-driven menus stay open as well.
  const HOVER_ATTR = "data-redline-hover";
  const FOCUS_ATTR = "data-redline-focus";
  const BLOCKED = ["mouseout", "mouseleave", "pointerout", "pointerleave", "mouseover", "mouseenter", "pointerover", "pointerenter", "focusout", "blur"];
  let hoverLocked = false;
  let hoverStyle: HTMLStyleElement | null = null;
  const swallow = (e: Event) => {
    if (hoverLocked) e.stopImmediatePropagation();
  };
  BLOCKED.forEach((t) => window.addEventListener(t, swallow, true));

  /** Selectors of the cloned rules, to tell whether the held hover changes how anything looks. */
  let hoverSelectors: string[] = [];
  // `:hover` itself, not the escaped colon of a class name (Tailwind's `.md\:hover\:bg-x`)
  const HOVER_RE = /(?<!\\):hover(?![\w-])/g;
  const FOCUS_RE = /(?<!\\):focus-within(?![\w-])/g;
  const mentionsHover = (sel: string) => /(?<!\\):(?:hover|focus-within)(?![\w-])/.test(sel);
  const swapHover = (sel: string) => sel.replace(HOVER_RE, `[${HOVER_ATTR}]`).replace(FOCUS_RE, `[${FOCUS_ATTR}]`);

  /** Split a selector list at its top-level commas (not those inside :is(…), [attr="a,b"] or strings). */
  const splitList = (sel: string): string[] => {
    const out: string[] = [];
    let depth = 0;
    let quote = "";
    let cur = "";
    for (let i = 0; i < sel.length; i++) {
      const c = sel[i];
      if (c === "\\") {
        cur += c + (sel[i + 1] ?? "");
        i++;
        continue;
      }
      if (quote) {
        cur += c;
        if (c === quote) quote = "";
        continue;
      }
      if (c === '"' || c === "'") quote = c;
      else if (c === "(" || c === "[") depth++;
      else if (c === ")" || c === "]") depth--;
      else if (c === "," && depth === 0) {
        out.push(cur.trim());
        cur = "";
        continue;
      }
      cur += c;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };

  /**
   * The full selector of a nested style rule (`.card { &:hover { … } }`):
   * `&` stands for the parent — as `:is(parent)` when that is a list or has
   * combinators — and a nested selector without `&` is relative to it.
   */
  const nestSelector = (sel: string, parent: string | null): string => {
    if (parent === null) return sel;
    const p = /[\s>+~,]/.test(parent) ? `:is(${parent})` : parent;
    return splitList(sel)
      .map((part) => (/(?<!\\)&/.test(part) ? part.replace(/(?<!\\)&/g, p) : `${p} ${part}`))
      .join(", ");
  };

  /**
   * Every stylesheet rule that mentions :hover / :focus-within, cloned to
   * match the lock's attributes — nested rules included (Tailwind v4 writes
   * `.hover\:x{&:hover{@media (hover:hover){…}}}`), inside the same @media,
   * @supports, @container, @scope and @layer as the original so it wins and
   * loses exactly where the real hover would.
   */
  const cloneHoverRules = (): string => {
    const out: string[] = [];
    hoverSelectors = [];
    const emit = (sel: string, style: CSSStyleDeclaration, wrap: (css: string) => string) => {
      if (!style.length || !mentionsHover(sel)) return;
      const next = swapHover(sel);
      out.push(wrap(`${next}{${style.cssText}}`));
      hoverSelectors.push(next);
    };
    const walk = (rules: CSSRuleList, parent: string | null, wrap: (css: string) => string) => {
      for (const rule of Array.from(rules)) {
        const kind = rule.constructor.name;
        if (rule instanceof CSSStyleRule) {
          if (!rule.selectorText) continue;
          const sel = nestSelector(rule.selectorText, parent);
          emit(sel, rule.style, wrap);
          if (rule.cssRules?.length) walk(rule.cssRules, sel, wrap);
        } else if (kind === "CSSNestedDeclarations") {
          // declarations after (or inside an @media within) a nested rule belong to the parent selector
          if (parent !== null) emit(parent, (rule as CSSRule & { style: CSSStyleDeclaration }).style, wrap);
        } else if (rule instanceof CSSMediaRule) {
          walk(rule.cssRules, parent, (css) => wrap(`@media ${rule.conditionText}{${css}}`));
        } else if (rule instanceof CSSSupportsRule) {
          walk(rule.cssRules, parent, (css) => wrap(`@supports ${rule.conditionText}{${css}}`));
        } else if (kind === "CSSContainerRule") {
          walk((rule as CSSGroupingRule).cssRules, parent, (css) => wrap(`@container ${(rule as CSSGroupingRule & { conditionText: string }).conditionText}{${css}}`));
        } else if (kind === "CSSLayerBlockRule") {
          // a named layer can be added to (and keeps the cascade); an anonymous one can't be re-entered
          const name = (rule as CSSGroupingRule & { name: string }).name;
          walk((rule as CSSGroupingRule).cssRules, parent, name ? (css) => wrap(`@layer ${name}{${css}}`) : wrap);
        } else if (kind === "CSSScopeRule") {
          const r = rule as CSSGroupingRule & { start: string | null; end: string | null };
          const prelude = `${r.start ? `(${r.start})` : ""}${r.end ? ` to (${r.end})` : ""}`;
          walk(r.cssRules, null, (css) => wrap(`@scope ${prelude}{${css}}`));
        } else if (rule instanceof CSSImportRule) {
          try {
            const media = rule.media?.mediaText;
            if (rule.styleSheet) walk(rule.styleSheet.cssRules, parent, media ? (css) => wrap(`@media ${media}{${css}}`) : wrap);
          } catch {
            /* cross-origin import */
          }
        }
      }
    };
    for (const sheet of Array.from(document.styleSheets)) {
      // our own lock (and one a frozen copy has baked in) holds no :hover rules
      if ((sheet.ownerNode as Element | null)?.hasAttribute?.("data-redline-hover-lock")) continue;
      try {
        walk(sheet.cssRules, null, (css) => css);
      } catch {
        /* cross-origin sheet */
      }
    }
    return out.join("\n");
  };

  /**
   * How many of the page's own :hover and :focus-within rules apply to what
   * is held right now — 0 hover when the pointer merely rests on plain text,
   * so the host only says "with what you were hovering" when something
   * actually looks different. (JS-driven menus are in the DOM already and
   * need no rule.)
   */
  const styledCounts = (): { hover: number; focus: number } => {
    let hover = 0;
    let focus = 0;
    for (const sel of hoverSelectors) {
      // pseudo-elements can't be queried; the element they hang on can
      const q = sel.replace(/::?(?:before|after|placeholder|marker|selection|first-line|first-letter|backdrop)\b/g, "");
      try {
        if (!document.querySelector(q)) continue;
        if (q.includes(`[${HOVER_ATTR}]`)) hover++;
        if (q.includes(`[${FOCUS_ATTR}]`)) focus++;
      } catch {
        /* a selector this browser can't query */
      }
    }
    return { hover, focus };
  };

  /**
   * The attributes this lock put on (and only those come off again): a
   * frozen copy carries the hover it was frozen with as the same
   * attributes, and H, H again in it must leave that alone.
   */
  let lockMarks: Array<[Element, string]> = [];
  // `quiet` is the host capturing the page (Freeze, a saved state): it holds
  // the hover for a moment without the "Hover state locked" banner the H key shows.
  const lockHover = (quiet = false) => {
    if (hoverLocked) return;
    hoverLocked = true;
    lockMarks = [];
    const mark = (el: Element, attr: string) => {
      if (el.hasAttribute(attr)) return;
      el.setAttribute(attr, "");
      lockMarks.push([el, attr]);
    };
    document.querySelectorAll(":hover").forEach((el) => mark(el, HOVER_ATTR));
    document.querySelectorAll(":focus-within").forEach((el) => mark(el, FOCUS_ATTR));
    hoverStyle = document.createElement("style");
    hoverStyle.setAttribute("data-redline-hover-lock", "1");
    hoverStyle.textContent = cloneHoverRules();
    document.head.appendChild(hoverStyle);
    if (!quiet) post({ type: "hover-locked", count: lockMarks.filter(([, a]) => a === HOVER_ATTR).length });
  };
  const unlockHover = (quiet = false) => {
    if (!hoverLocked) return;
    hoverLocked = false;
    hoverStyle?.remove();
    hoverStyle = null;
    for (const [el, attr] of lockMarks) el.removeAttribute(attr);
    lockMarks = [];
    if (!quiet) post({ type: "hover-unlocked" });
  };
  // Synchronous hooks for the host (same origin): Freeze holds whatever the
  // pointer is on while it scrolls the page to load lazy images and
  // serializes it, so the frozen copy shows the hovered card, menu or button
  // exactly as the reviewer saw it. holdHover says how many hover and focus
  // rules the hold (or an H lock already in place) keeps in effect, and
  // whether it took the hold itself — only then does the host release it.
  Object.assign(w.__redline as object, {
    holdHover: (): { hover: number; focus: number; took: boolean } => {
      const took = !hoverLocked;
      lockHover(true);
      return { ...styledCounts(), took };
    },
    releaseHover: (): void => unlockHover(true),
    movedTo,
    currentUrl,
  });
  window.addEventListener("message", (e) => {
    if (e.source !== window.parent) return;
    const d = e.data as { __redline?: boolean; type?: string } | null;
    if (!d || !d.__redline) return;
    if (d.type === "hover-lock") lockHover();
    if (d.type === "hover-unlock") unlockHover();
  });

  // ── Crash detection ──────────────────────────────────────────────────────
  // If a client-side framework still throws after hydration and replaces the
  // whole document with an error screen (Next.js: <html id="__next_error__">),
  // the server-rendered markup was fine — the host reloads with scripts
  // stripped so the reviewer at least gets the static render.
  //
  // A replaced <html> alone is NOT a crash: React recovers from a hydration
  // mismatch (e.g. prices rendered in a different currency for our server's
  // location) by re-rendering the whole tree client-side, which swaps the root
  // element for a fresh, fully working one. Only treat it as a crash when the
  // new document is an error page or has lost almost all of its content.
  let reported = false;
  let root0 = document.documentElement;
  let textLen0 = 0;
  const textLen = () => (document.body?.textContent || "").replace(/\s+/g, " ").length;
  const check = () => {
    if (reported) return;
    const root = document.documentElement;
    const nextError = root.id === "__next_error__" || !!document.getElementById("__next_error__");
    const replaced = root !== root0 || !root.hasAttribute("data-redline");
    if (nextError) {
      reported = true;
      post({ type: "crashed", reason: "next-error" });
      return;
    }
    if (replaced) {
      const len = textLen();
      if (len < 200 || len < textLen0 * 0.25) {
        reported = true;
        post({ type: "crashed", reason: "document-replaced" });
        return;
      }
      // recovered by a client re-render: adopt the new root and carry on
      root.setAttribute("data-redline", "1");
      root0 = root;
      textLen0 = Math.max(textLen0, len);
    }
  };
  const start = Date.now();
  const timer = window.setInterval(() => {
    check();
    if (reported || Date.now() - start > 20_000) window.clearInterval(timer);
  }, 250);

  // Let the host know we're alive as early as possible, and again when ready.
  post({ type: "bridge-hello", url: originalUrl, finalUrl });
  window.addEventListener("DOMContentLoaded", () => {
    textLen0 = textLen();
    post({ type: "dom-ready", title: document.title });
  });
  window.addEventListener("load", () => {
    post({ type: "load", title: document.title });
    check();
  });

  // Client-rendered sites rename the document after a route change (often
  // a moment later); the host names a page it hasn't added yet after it.
  let reportedTitle = "";
  const reportTitle = () => {
    const t = document.title;
    if (t === reportedTitle) return;
    reportedTitle = t;
    post({ type: "title", title: t });
  };
  const watchTitle = () => {
    reportTitle();
    new MutationObserver(reportTitle).observe(document.head || document.documentElement, { subtree: true, childList: true, characterData: true });
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", watchTitle);
  else watchTitle();
})();
