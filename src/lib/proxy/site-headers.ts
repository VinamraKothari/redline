/**
 * A site's own extra request headers, e.g. the secret header a staging site's
 * access gate accepts instead of its code page. Server-only setting:
 *
 *   REDLINE_SITE_HEADERS={"staging.example.com":{"x-site-access":"<token>"}}
 *
 * Sent only to that exact host (no subdomains), only over https (plain http
 * only to localhost), and never to the browser. Unset or malformed: nothing.
 */
type Table = Map<string, Record<string, string>>;

const LOOPBACK = new Set(["localhost", "127.0.0.1"]);
const norm = (h: string) => h.trim().toLowerCase().replace(/\.$/, "");

let cache: { raw: string | undefined; table: Table } | null = null;

function table(): Table {
  const raw = process.env.REDLINE_SITE_HEADERS;
  if (cache && cache.raw === raw) return cache.table;
  const t: Table = new Map();
  try {
    for (const [host, headers] of Object.entries(JSON.parse(raw || "{}") as Record<string, Record<string, unknown>>)) {
      const h: Record<string, string> = {};
      for (const [k, v] of Object.entries(headers ?? {})) {
        if (typeof v !== "string" || /[\r\n]/.test(v)) throw new Error("bad header");
        h[k.toLowerCase()] = v;
      }
      t.set(norm(host), h);
    }
  } catch {
    console.warn("[redline] REDLINE_SITE_HEADERS is not valid; no site headers are sent.");
    t.clear();
  }
  cache = { raw, table: t };
  return t;
}

export const hasSiteHeaders = (): boolean => table().size > 0;

/** The headers for this URL's host, or null. Judge every redirect hop on its own. */
export function siteHeadersFor(url: URL | string): Record<string, string> | null {
  let u: URL;
  try {
    u = typeof url === "string" ? new URL(url) : url;
  } catch {
    return null;
  }
  const host = norm(u.hostname);
  const headers = table().get(host);
  if (!headers) return null;
  return u.protocol === "https:" || (u.protocol === "http:" && LOOPBACK.has(host)) ? headers : null;
}
