import { buildTree, folderPath } from "../folders";
import type { PublicReview } from "../review";
import type { Role } from "../types";
import { pageIdentity } from "./key";
import type { PageIndex, PageIndexFolder, PageIndexRow } from "./listing";
import { folderPlan } from "./place";

/**
 * The workspace's side of page identity (pure, so the tests share it): which
 * page of the index an address means, what a page reached by browsing looks
 * like before the full row has loaded, where a page that isn't in the
 * project yet would be filed, and what the address field's input means.
 * The server decides for real (lib/pages/ensure.ts); this only has to agree
 * with it closely enough to show the right pins without a request.
 */

/**
 * The page at `key`: the one that claimed it (or an alias of it), else the
 * one the server would pick among pages with that address — live before
 * frozen, then the oldest. A page in `prefer` (the page the reviewer opened
 * or is on) wins whenever it is one of those, so opening one of two
 * duplicates never jumps to the other.
 */
export function resolvePage(
  index: Pick<PageIndex, "pages" | "keys">,
  key: string | null,
  prefer: readonly (string | null | undefined)[] = [],
  opts: { aliases?: boolean } = {},
): PageIndexRow | null {
  if (!key) return null;
  const rows = index.pages.filter((r) => r.matchable && r.key === key);
  const preferred = rows.find((r) => prefer.includes(r.id));
  if (preferred) return preferred;
  // `aliases: false`: only a page at this very address (a sign-in screen is never another address of a page)
  const owner = index.keys[key];
  if (opts.aliases === false && owner && !rows.some((r) => r.id === owner)) return canonical(rows);
  const claimed = owner ? index.pages.find((r) => r.id === owner && r.matchable) : undefined;
  if (claimed) return claimed;
  return canonical(rows);
}

/** Among pages with the same address: live before frozen, then the oldest (as the server picks). */
function canonical(rows: PageIndexRow[]): PageIndexRow | null {
  const live = (r: PageIndexRow) => (r.mode === "live" ? 0 : 1);
  return [...rows].sort((a, b) => live(a) - live(b) || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))[0] ?? null;
}

/** What the workspace shows for a page of the index until its full row has loaded. */
export function reviewFromRow(row: PageIndexRow, project: { id: string; role: Role }, meId: string | null): PublicReview {
  return {
    id: row.id,
    project_id: project.id,
    folder_id: row.folder_id,
    url: row.url,
    title: row.title,
    mode: row.mode,
    snapshot_path: row.snapshot_path,
    default_viewport: row.default_viewport,
    created_by: "",
    created_by_id: row.created_by_id,
    thumbnail_url: row.thumbnail_url,
    // a page reached by browsing never asks for a preview (only a page opened directly or just added does)
    thumbnail_at: row.updated_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    kind: row.kind,
    parent_review_id: row.parent_review_id,
    auto_created: row.auto_created,
    role: project.role,
    is_owner: project.role === "admin" || (Boolean(meId) && row.created_by_id === meId),
  };
}

/** A page the project doesn't have yet, at `url`, named `title`. */
export function pendingReview(url: string, title: string, project: { id: string; role: Role }, viewport: number): PublicReview & { pending: { key: string } } {
  const key = pageIdentity(url)?.key ?? url;
  const now = new Date().toISOString();
  return {
    id: `pending:${key}`,
    project_id: project.id,
    folder_id: null,
    url,
    title,
    mode: "live",
    snapshot_path: null,
    default_viewport: viewport,
    created_by: "",
    created_by_id: null,
    thumbnail_url: null,
    thumbnail_at: null,
    created_at: now,
    updated_at: now,
    role: project.role,
    is_owner: false,
    pending: { key },
  };
}

/**
 * The folder names a page at `url` would be filed in, top level first —
 * as lib/pages/ensure.ts files it: each section's folder by its auto key,
 * wherever someone has moved it, new ones under the last one found, and a
 * section's own page inside its folder when that exists. An approximation
 * for "Your first comment adds this page to …"; the server decides.
 */
export function placePreview(folders: readonly PageIndexFolder[], url: string): string[] {
  const id = pageIdentity(url);
  if (!id) return [];
  const plan = folderPlan(id);
  const tree = buildTree(folders);
  const byKey = (k: string) => folders.find((f) => f.auto_key === k);
  const own = plan.own ? byKey(plan.own) : undefined;
  if (own) return folderPath(tree, own.id).map((f) => f.name);
  let names: string[] = [];
  for (const step of plan.chain) {
    const there = byKey(step.autoKey);
    names = there ? folderPath(tree, there.id).map((f) => f.name) : [...names, step.name];
  }
  return names;
}

/** File names that look like a host's last label but are pages: `index.html`, `about.php`. */
const PAGE_FILE = /\.(?:html?|php|aspx?|jsp|cgi)$/i;

/**
 * What the reviewer typed into the address field, as a site address:
 * a full URL as it is, `/shop/rings` and `shop/rings` on the current
 * site's origin, `example.com/x` as a host. Null for nothing usable.
 */
export function resolveAddress(input: string, current: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      const u = new URL(raw);
      return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
    }
    // `mailto:`, `javascript:` and friends are no page (`localhost:3999` is a host and its port)
    if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(raw)) return null;
    const first = raw.split(/[/?#]/)[0];
    const looksLikeHost = /^localhost(?::\d+)?$/i.test(first) || (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?$/i.test(first) && /\.[a-z]{2,24}(?::\d+)?$/i.test(first) && !PAGE_FILE.test(first));
    if (looksLikeHost && !raw.startsWith("/")) return new URL(`${new URL(current).protocol}//${raw}`).toString();
    return new URL(raw.startsWith("/") || raw.startsWith("?") || raw.startsWith("#") ? raw : `/${raw}`, current).toString();
  } catch {
    return null;
  }
}
