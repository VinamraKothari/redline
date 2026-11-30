import { pageIdentity } from "./key";
import { humanize, isIdLike } from "./place";

/**
 * A page's name in Redline, as the site names it: the document title
 * without the site's name. "Gold Ring | Fixture House" with
 * `og:site_name` "Fixture House" is "Gold Ring". Pure; the caller reads the
 * inputs from the page. People can rename the page as usual afterwards.
 */
export interface TitleSources {
  /** document.title */
  docTitle?: string | null;
  /** <meta property="og:title"> */
  ogTitle?: string | null;
  /** <meta property="og:site_name"> */
  ogSiteName?: string | null;
  /** the first <h1>'s text */
  h1?: string | null;
  url: string;
}

/** Longest page title Redline stores (the rename field's limit too). */
export const TITLE_MAX = 200;

/** The separators sites put between the page and the site name. */
const SEPARATORS = / \| | – | — | - | · | » | :: /;

/** For comparing names: lower case, no spaces or punctuation ("Gem House" = "gemhouse"). */
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9À-￿]+/g, "");

const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

/** `www.gem-house.co.uk` → "gemhouse": the part of the host a site is usually called by. */
function brandOf(host: string): string {
  const labels = host.split(":")[0].split(".");
  const name = labels.length > 2 && labels[labels.length - 2].length <= 3 ? labels[labels.length - 3] : labels.length > 1 ? labels[labels.length - 2] : labels[0];
  return squash(name ?? "");
}

export function pageTitle(src: TitleSources): string {
  const id = pageIdentity(src.url);
  const site = new Set([squash(clean(src.ogSiteName)), id ? brandOf(id.host) : ""].filter(Boolean));
  const doc = clean(src.docTitle);
  const parts = doc
    .split(SEPARATORS)
    .map((p) => p.trim())
    .filter((p) => p && !site.has(squash(p)));
  const pick = (title: string) => title.slice(0, TITLE_MAX);
  if (parts.length) return pick(parts[0]);
  // The root's other names are usually a slogan or the site's name again: it is "Home".
  if (!id || !id.segments.length) return id ? "Home" : pick(doc || src.url);
  for (const fallback of [src.ogTitle, src.h1]) {
    const t = clean(fallback);
    if (t && !site.has(squash(t))) return pick(t);
  }
  const last = [...id.segments].reverse().find((s) => !isIdLike(s)) ?? id.segments[id.segments.length - 1];
  return pick(humanize(last.replace(/\.[a-z0-9]{2,5}$/i, "")) || id.host);
}
