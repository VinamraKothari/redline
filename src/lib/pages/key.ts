/**
 * Page identity: which addresses are "the same page" of a project. Pure — no
 * DOM, no Node — so the server, the workspace and the tests share one rule.
 * Stored URLs are never rewritten; a key is worked out from `reviews.url`
 * whenever it is needed, and `page_keys` only remembers who claimed which key.
 *
 * The owner's decisions behind the rules (docs/auto-pages.md):
 *  - the exact host is part of the key (D1), so `staging.x.com/a` and
 *    `x.com/a` are different pages; only a leading `www.` is ignored, and so
 *    are the scheme and the default ports;
 *  - everything after "?" is ignored, always (D2) — sorting, filters,
 *    tracking and pagination never split a page;
 *  - a hash route (`#/orders`, `#!/orders`) is a page of its own, because a
 *    single-page app shows a different screen there; a plain `#anchor` is not.
 *
 * Changing these rules changes which existing pages match: bump KEY_VERSION
 * and re-claim the keys if that ever happens.
 */
export const KEY_VERSION = 1;

export interface PageIdentity {
  /** lower-case host without a leading `www.` or a default port, e.g. `shop.x.com`, `localhost:3999` */
  host: string;
  /** the normalized path, `/` for the root; case kept */
  path: string;
  /** the hash route without its `#` / `#!`, e.g. `/orders/7`; null when there is none */
  route: string | null;
  /** `host + path` (+ `#` + route) — what `page_keys.page_key` holds */
  key: string;
  /** the decoded segments of the path, then of the hash route — what folders are made from */
  segments: string[];
}

/** File names that are their folder's page: `/shop/index.html` is `/shop`. */
const INDEX_FILE = /^(index\.html?|index\.php|default\.aspx?)$/i;

/** A segment as it appears in a key: decoded, with the few characters a key gives meaning to escaped. */
const escapeSegment = (s: string) => s.replace(/[%/?#\s]/g, (c) => encodeURIComponent(c));

function decodeSegment(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    // a stray "%" that isn't an escape: keep the segment as written
    return s;
  }
}

/** Path → its non-empty decoded segments, without a trailing index file. */
function segmentsOf(path: string): string[] {
  const segs = path.split("/").filter(Boolean).map(decodeSegment).filter(Boolean);
  if (segs.length && INDEX_FILE.test(segs[segs.length - 1])) segs.pop();
  return segs;
}

/** `www.x.com:443` → `x.com`; `localhost:3999` stays. */
export function normalHost(hostname: string, port = ""): string {
  const h = hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  return port && port !== "80" && port !== "443" ? `${h}:${port}` : h;
}

/**
 * The identity of a page address, or null for anything that is not a web
 * page Redline could match: uploads (`upload://…`), `about:`, `data:`, mail
 * links, garbage.
 */
export function pageIdentity(url: string): PageIdentity | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = normalHost(u.hostname, u.port);
  if (!host) return null;
  const pathSegs = segmentsOf(u.pathname);
  const path = "/" + pathSegs.map(escapeSegment).join("/");
  // `#/a`, `#!/a` — the screen of a single-page app; its own "?" is ignored like the page's
  const hash = /^#!?(\/.*)$/.exec(u.hash);
  const routeSegs = hash ? segmentsOf(hash[1].split("?")[0]) : [];
  const route = routeSegs.length ? "/" + routeSegs.map(escapeSegment).join("/") : null;
  return { host, path, route, key: host + path + (route ? "#" + route : ""), segments: [...pathSegs, ...routeSegs] };
}

/** Just the key; null when the address is not a matchable page. */
export function pageKey(url: string): string | null {
  return pageIdentity(url)?.key ?? null;
}

/** Same host, as page identity sees it (`www.` and the scheme ignored). False when either isn't a web page. */
export function sameHost(a: string, b: string): boolean {
  const x = pageIdentity(a);
  const y = pageIdentity(b);
  return Boolean(x && y && x.host === y.host);
}

/**
 * Click-tracking parameters: what an ad, a newsletter or an analytics tool
 * appended to the address. They never change what the page shows. (`ref` is
 * left alone: some sites use it for content.)
 */
const TRACKING = /^(utm_.+|fbclid|gclid|dclid|gbraid|wbraid|msclkid|yclid|igshid|mc_cid|mc_eid|_ga|_gl|_hsenc|_hsmi)$/i;

/** The decoded name of one `name=value` part of a query string. */
function paramName(part: string): string {
  const name = part.split("=")[0].replace(/\+/g, " ");
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/**
 * The address a new page is stored with: the one visited, minus tracking
 * parameters — the first visit's `?utm_source=…` shouldn't stick to the page
 * forever. Every other parameter stays (the site may need it to render the
 * page), and so does the hash. Anything that isn't a web address comes back
 * as it was.
 */
export function withoutTracking(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.search) return url;
  // the kept parameters exactly as written — re-encoding would turn `a%20b` into `a+b`
  const parts = u.search.slice(1).split("&");
  const kept = parts.filter((part) => !TRACKING.test(paramName(part)));
  if (kept.length === parts.length) return url;
  u.search = kept.join("&");
  return u.toString();
}
