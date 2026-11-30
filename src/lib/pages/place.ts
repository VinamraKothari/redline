import { FOLDER_NAME_MAX } from "../folders";
import type { PageIdentity } from "./key";

/**
 * Where an automatically added page goes (the owner's decision D4): its
 * address becomes the folder path. `/shop/rings/gold-ring` is filed in
 * Shop › Rings; a section's own page goes INSIDE its folder once that folder
 * exists (`/shop` lands in "Shop"). Pure; ensure.ts creates the folders.
 *
 * Folder identity is the lower-cased path prefix (`folders.auto_key`), not
 * the name or the place, so a folder someone renamed or moved keeps
 * receiving its pages. Only path segments that read like a section become
 * folders: ids, hashes and one-letter prefixes are skipped (`/p/12345` stays
 * at the root), and the chain stops at three levels.
 */

/** Deepest auto folder: `/a/b/c/d/e` is filed in A › B › C. */
export const MAX_DEPTH = 3;

/** One folder of the chain, top level first. */
export interface FolderStep {
  /** `folders.auto_key`: the lower-cased path of the sections up to this one, e.g. `/shop/rings` */
  autoKey: string;
  /** the name a new folder gets ("Rings"); an existing one keeps whatever it is called now */
  name: string;
}

export interface Placement {
  /** the folders the page goes in, top level first; empty = the project root */
  chain: FolderStep[];
  /**
   * The auto key of the page's own section (`/shop` for the page `/shop`),
   * or null when the page can't have one (the root, an id-like last segment,
   * a chain already at MAX_DEPTH). When a folder with this key exists the
   * page goes inside it; when one is created later, the page moves in.
   */
  own: string | null;
}

/** ISO 639-1: a two-letter segment that is one of these is a language (`/de/…`), not an abbreviation to skip. */
const LANGUAGES = new Set(
  (
    "aa ab ae af ak am an ar as av ay az ba be bg bh bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv " +
    "ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my " +
    "na nb nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr " +
    "ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu"
  ).split(" "),
);
/** `en`, `de-ch`, `pt_BR` */
const LOCALE = /^([a-z]{2})(?:[-_][a-z]{2})?$/i;

/** Segments that name one thing rather than a section: numbers, uuids, hashes, very long slugs, one- or two-letter codes that aren't languages. */
export function isIdLike(segment: string): boolean {
  const s = segment.toLowerCase();
  if (/^\d+$/.test(s)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s)) return true;
  if (/^[0-9a-f]{8,}$/.test(s) && /\d/.test(s)) return true;
  if (s.length > 40) return true;
  return s.length <= 2 && !LANGUAGES.has(s);
}

/** A language segment as a folder name: `de` → "DE", `pt_br` → "PT-BR"; null when it isn't one. */
function languageName(segment: string): string | null {
  const m = LOCALE.exec(segment);
  return m && LANGUAGES.has(m[1].toLowerCase()) ? segment.toUpperCase().replace("_", "-") : null;
}

/** `gold-ring` → "Gold ring", `about_us` → "About us". */
export function humanize(segment: string): string {
  const s = segment.replace(/[-_+]+/g, " ").replace(/\s+/g, " ").trim();
  return (s.charAt(0).toUpperCase() + s.slice(1)).slice(0, FOLDER_NAME_MAX);
}

/** The folder chain of a page and the key of its own section. */
export function folderPlan(id: Pick<PageIdentity, "segments">): Placement {
  const segs = id.segments;
  if (!segs.length) return { chain: [], own: null };
  const sections = segs.slice(0, -1).filter((s) => !isIdLike(s));
  const chain: FolderStep[] = [];
  let key = "";
  for (const [i, s] of sections.slice(0, MAX_DEPTH).entries()) {
    key += "/" + s.toLowerCase();
    chain.push({ autoKey: key, name: (i === 0 && languageName(s)) || humanize(s) });
  }
  const last = segs[segs.length - 1];
  // deeper sections collapsed into the third folder: this page can't have a folder of its own
  const room = sections.length < MAX_DEPTH;
  return { chain, own: room && !isIdLike(last) ? key + "/" + last.toLowerCase() : null };
}

/**
 * A new auto folder takes in its section's page — `/about` moves into the
 * new "About" folder when `/about/team` arrives — but only a page the
 * feature filed itself and whose folder nothing else has changed since:
 * `auto_placed` (cleared by every move a person makes and by a folder
 * deleted around it), and still in the folder auto placement chose. A page
 * a person created or moved is never touched — also not one moved away and
 * back to where it was.
 */
export function movesIntoNewFolder(page: { auto_placed?: boolean; folder_id?: string | null; auto_folder_id?: string | null }): boolean {
  return Boolean(page.auto_placed) && (page.folder_id ?? null) === (page.auto_folder_id ?? null);
}
