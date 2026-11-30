import type { DbAdapter } from "@/lib/db/adapter";
import { HttpError } from "@/lib/auth/server";
import { assertCanAddPage } from "@/lib/billing/entitlements";
import { buildTree, folderPath, nextPosition } from "@/lib/folders";
import type { Folder, Refiled, Review } from "@/lib/types";
import { hostOf, newKey, newSlug } from "@/lib/util";
import { pageIdentity, pageKey, withoutTracking, type PageIdentity } from "./key";
import { isMatchablePage } from "./kind";
import { folderPlan, movesIntoNewFolder, type FolderStep } from "./place";
import { pageTitle, type TitleSources } from "./title";

/**
 * Finds the page of an address in a project, or adds it — the one way a
 * live page comes into existence, so each address exists only once per
 * project. The add-page box, "Review this page" and Auto pages all come
 * through here; uploads and captured states don't (they have no address of
 * their own to deduplicate).
 *
 * Race-safe through `page_keys`: two reviewers adding the same address at the
 * same moment each insert a row and then claim the key; the primary key lets
 * exactly one claim through and the other request discards the page it made
 * a moment ago (nobody has seen it, nothing is on it) and answers with the
 * winner. On a database without migration 012 the dedupe still works by
 * looking at the project's pages, just not race-safe.
 */
export interface EnsureRequest {
  projectId: string;
  url: string;
  /**
   * true: Auto pages adds the page, filed in folders that follow its address
   * (lib/pages/place.ts) and named after the site's title. false: a person
   * adds it from the add-page box, in `folderId`, named `title` or the host.
   */
  auto: boolean;
  folderId?: string | null;
  /** what the page calls itself (Auto pages), or the name a person gave it */
  title?: string | Omit<TitleSources, "url"> | null;
  viewport?: number;
  user: { id: string };
  profile: { name: string };
}

export interface EnsureResult {
  review: Review;
  /** the address already had a page: that one, untouched */
  existing: boolean;
  /** where a new auto page was filed, top level first (empty at the root, and for an existing page) */
  folders: Folder[];
}

/** The page an address means when several pages share it: live before frozen, then the oldest. */
export function canonicalPage<R extends Pick<Review, "id" | "mode" | "created_at">>(pages: readonly R[]): R | null {
  const live = (r: R) => (r.mode === "live" ? 0 : 1);
  return [...pages].sort((a, b) => live(a) - live(b) || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))[0] ?? null;
}

/** Claim `key` for `review` and return whichever page owns it afterwards. */
async function claim(d: DbAdapter, projectId: string, key: string, review: Review, kind: "primary" | "alias" = "primary"): Promise<Review> {
  const owner = await d.claimPageKey({ project_id: projectId, page_key: key, review_id: review.id, kind, created_at: new Date().toISOString() });
  if (owner.review_id === review.id) return review;
  return (await d.getReview(owner.review_id)) ?? review;
}

/**
 * The page that owns `key` in the project: the claimed one, else the
 * canonical page among those whose address has that key (claiming it for
 * that page, so the next lookup is one read). Null when there is none.
 */
export async function findPage(d: DbAdapter, projectId: string, key: string, keyed: boolean): Promise<Review | null> {
  if (keyed) {
    const row = await d.getPageKey(projectId, key);
    if (row) {
      const r = await d.getReview(row.review_id);
      if (r && r.project_id === projectId && isMatchablePage(r)) return r;
      // The claim is stale: its page is gone, moved to another project, became a tab or was archived. Only
      // then is the claim dropped (a failed read throws instead of looking like "gone"); nothing else is touched.
      await d.releasePageKeys(projectId, row.review_id, key);
    }
  }
  const pick = canonicalPage((await d.listReviews(projectId)).filter((r) => isMatchablePage(r) && pageKey(r.url) === key));
  if (!pick || !keyed) return pick;
  return claim(d, projectId, key, pick);
}

export async function ensurePageFor(d: DbAdapter, req: EnsureRequest): Promise<EnsureResult> {
  const id = pageIdentity(req.url);
  if (!id) throw new HttpError(400, "Enter a valid web address, e.g. example.com");
  const support = await d.pagesSupport();
  const keyed = support.auto;
  const found = await findPage(d, req.projectId, id.key, keyed);
  if (found) return { review: found, existing: true, folders: [] };

  await assertCanAddPage(req.projectId, "live", req.user.id);
  const now = new Date().toISOString();
  const placed = req.auto ? await fileAutoPage(d, req.projectId, id, req.user.id) : null;
  const folderId = placed ? placed.folderId : (req.folderId ?? null);
  const review: Review = {
    id: newSlug(),
    project_id: req.projectId,
    // the first visit's tracking parameters don't stick to the page; everything the site may need stays
    url: withoutTracking(req.url),
    title: req.auto ? pageTitle({ ...(typeof req.title === "string" ? { docTitle: req.title } : req.title), url: req.url }) : (typeof req.title === "string" && req.title) || hostOf(req.url),
    mode: "live",
    snapshot_path: null,
    default_viewport: req.viewport || 1440,
    created_by: req.profile.name,
    created_by_id: req.user.id,
    owner_key: newKey(),
    thumbnail_url: null,
    thumbnail_at: null,
    created_at: now,
    updated_at: now,
  };
  // only what this database has: an absent key keeps the insert working before migrations 008 and 012
  if (folderId) review.folder_id = folderId;
  if (support.states) review.kind = "page";
  if (req.auto) {
    review.auto_created = true;
    review.auto_folder_id = folderId;
    review.auto_placed = true;
  }
  await d.createReview(review);
  if (keyed) {
    const owner = await claim(d, req.projectId, id.key, review);
    if (owner.id !== review.id) {
      // someone added this address at the same moment and won; the page made here a moment ago goes (it is empty)
      await d.discardEmptyReview(review.id);
      return { review: owner, existing: true, folders: [] };
    }
  }
  await d.updateProject(req.projectId, {});
  return { review, existing: false, folders: placed?.path ?? [] };
}

/**
 * Records an address that redirects to (or was rewritten into) a page, so
 * browsing straight to it later opens that page. Only a free address is
 * taken; one that already has a page keeps it. Returns the page that owns
 * the address afterwards.
 */
export async function addAlias(d: DbAdapter, projectId: string, url: string, page: Review): Promise<Review> {
  const id = pageIdentity(url);
  const own = pageIdentity(page.url);
  if (!id || !own) throw new HttpError(400, "That address can't be a page of the project.");
  if (id.host !== own.host) throw new HttpError(400, "That address is on another website than the page.");
  if (id.key === own.key) return claim(d, projectId, id.key, page);
  // a page already at that address — claimed or not yet (every page from before migration 012) — keeps it
  const there = await findPage(d, projectId, id.key, true);
  return there ?? claim(d, projectId, id.key, page, "alias");
}

/**
 * The folders a new auto page goes in, created where missing (D4). Each level
 * is looked up by its auto key first, wherever someone has moved or renamed
 * it; then a folder somebody made by hand with that name in that place is
 * taken over; only then is one created. Returns the folder the page goes in,
 * its path, the folders made here (top level first) and the section pages
 * moved into them — what a copy or move that files a page this way takes
 * back on undo (`redline_unfile`).
 */
export async function fileAutoPage(d: DbAdapter, projectId: string, id: PageIdentity, userId: string): Promise<{ folderId: string | null; path: Folder[]; created: string[]; refiled: Refiled[] }> {
  const plan = folderPlan(id);
  let folders = await d.listFolders(projectId);
  let parent: string | null = null;
  const created: string[] = [];
  const refiled: Refiled[] = [];
  for (const step of plan.chain) {
    const { folder, isNew, made } = await autoFolder(d, projectId, folders, step, parent, userId);
    // new, taken over, or made by a request a moment ago: the list now knows it as it is
    folders = [...folders.filter((f) => f.id !== folder.id), folder];
    if (made) created.push(folder.id);
    if (isNew) refiled.push(...(await fileSectionPage(d, projectId, id.host, folder, userId)));
    parent = folder.id;
  }
  // a section's own page goes inside its folder once there is one: /shop lands in "Shop"
  const own = plan.own ? folders.find((f) => f.auto_key === plan.own) : undefined;
  if (own) parent = own.id;
  return { folderId: parent, path: folderPath(buildTree(folders), parent), created, refiled };
}

/**
 * Where fileAutoPage would file a page of this address, without making
 * anything: the names of the folders, top level first — existing ones as
 * they are called now, missing ones as they would be called. For saying it
 * before it happens ("will be created in Gem House › Diamonds").
 */
export function autoPlacement(folders: readonly Folder[], id: PageIdentity): string[] {
  const plan = folderPlan(id);
  const names: string[] = [];
  let parent: string | null = null;
  let all = [...folders];
  for (const step of plan.chain) {
    const found = all.find((f) => f.auto_key === step.autoKey) ?? all.find((f) => !f.auto_key && (f.parent_id ?? null) === parent && f.name.trim().toLowerCase() === step.name.toLowerCase());
    if (!found) {
      // from here on everything is new
      names.push(...plan.chain.slice(plan.chain.indexOf(step)).map((x) => x.name));
      return names;
    }
    all = [...all.filter((f) => f.id !== found.id), { ...found, auto_key: found.auto_key ?? step.autoKey }];
    parent = found.id;
  }
  const own = plan.own ? all.find((f) => f.auto_key === plan.own) : undefined;
  if (own) parent = own.id;
  return folderPath(buildTree(all), parent).map((f) => f.name);
}

/** One level of the chain: the folder with this auto key, a same-named hand-made one here, or a new one (`made`). */
async function autoFolder(d: DbAdapter, projectId: string, folders: Folder[], step: FolderStep, parent: string | null, userId: string): Promise<{ folder: Folder; isNew: boolean; made?: boolean }> {
  const keyed = folders.find((f) => f.auto_key === step.autoKey);
  if (keyed) return { folder: keyed, isNew: false };
  const named = folders.find((f) => !f.auto_key && (f.parent_id ?? null) === parent && f.name.trim().toLowerCase() === step.name.toLowerCase());
  if (named) {
    const taken = await d.setFolderAutoKey(projectId, named.id, step.autoKey);
    if (taken) return { folder: taken, isNew: taken.id === named.id };
  }
  const now = new Date().toISOString();
  const fresh: Folder = {
    id: newSlug(),
    project_id: projectId,
    parent_id: parent,
    name: step.name,
    position: nextPosition(buildTree(folders), parent),
    created_by: userId,
    created_at: now,
    updated_at: now,
    auto_key: step.autoKey,
  };
  const created = await d.createFolder(fresh);
  return { folder: created, isNew: created.id === fresh.id, made: created.id === fresh.id };
}

/**
 * `folder` has just become the folder of its section: the section's own
 * page moves in (`/about` into "About" when `/about/team` arrives) — only a
 * page Auto pages filed and nobody moved since. Moving changes the page's
 * folder and nothing else; its comments, drawings and copy edits stay on it.
 * Logged, like everything Auto pages does to an existing page. Returns the
 * pages moved, with where they were.
 */
async function fileSectionPage(d: DbAdapter, projectId: string, host: string, folder: Folder, userId: string): Promise<Refiled[]> {
  const moved: Refiled[] = [];
  for (const r of await d.listReviews(projectId)) {
    if (!movesIntoNewFolder(r) || !isMatchablePage(r)) continue;
    const id = pageIdentity(r.url);
    if (!id || id.host !== host || folderPlan(id).own !== folder.auto_key) continue;
    await d.updateReview(r.id, { folder_id: folder.id, auto_folder_id: folder.id, auto_placed: true });
    await d.appendPageEvent({ project_id: projectId, review_id: r.id, action: "page.file", actor_id: userId, details: { from: r.folder_id ?? null, to: folder.id }, at: new Date().toISOString() });
    moved.push({ id: r.id, from: r.folder_id ?? null, auto_from: r.auto_folder_id ?? null, auto_placed: Boolean(r.auto_placed), to: folder.id });
  }
  return moved;
}
