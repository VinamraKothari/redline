import type { DbAdapter, PagesSupport } from "@/lib/db/adapter";
import { buildTree, folderPath } from "@/lib/folders";
import type { Review, Role } from "@/lib/types";
import { pageKey } from "./key";
import { isMatchablePage } from "./kind";
import { adoptLegacyStates } from "./states";

/** One page of the project as the workspace resolves addresses against it (GET /api/projects/[id]/pages). */
export interface PageIndexRow {
  id: string;
  url: string;
  title: string;
  /** lib/pages/key.ts#pageKey of `url`; null for an upload */
  key: string | null;
  /** may this row be "the page at its address"? false for uploads, saved states and captures from before tabs */
  matchable: boolean;
  folder_id: string | null;
  /** folder names from the top level down; empty at the root */
  folder_path: string[];
  mode: Review["mode"];
  /** the frozen copy a frozen page shows (the workspace opens it when browsing reaches the page) */
  snapshot_path: string | null;
  default_viewport: number;
  created_by_id: string | null;
  kind: "page" | "state" | null;
  parent_review_id: string | null;
  auto_created: boolean;
  /** unresolved threads on it (the tab strip's badges) */
  open: number;
  thumbnail_url: string | null;
  created_at: string;
  updated_at: string;
}

/** A folder as the workspace needs it to say where a page it hasn't added yet would go (placePreview in lib/pages/resolve.ts). */
export interface PageIndexFolder {
  id: string;
  name: string;
  parent_id: string | null;
  position: number;
  created_at: string;
  auto_key: string | null;
}

export interface PageIndex {
  project: { id: string; name: string };
  /** the project's switch (off until an admin turns it on; always off before migration 012) */
  auto_pages: boolean;
  /** what the database supports: before migration 012 both are false and the feature stays hidden */
  features: PagesSupport;
  /** every page of the project except archived ones, newest first — states included, with their page */
  pages: PageIndexRow[];
  /** claimed addresses and aliases → the page that owns them; resolve these first */
  keys: Record<string, string>;
  folders: PageIndexFolder[];
}

/**
 * The project's pages with their addresses' keys — after turning saved
 * states from before tabs into tabs when an editor or admin asks
 * (adoptLegacyStates is idempotent, so this is a place it runs whenever the
 * index is built; a viewer's request changes nothing).
 */
export async function pageIndex(d: DbAdapter, projectId: string, actorId: string, role: Role): Promise<PageIndex> {
  const [project, features, folders, listed, counts] = await Promise.all([d.getProject(projectId), d.pagesSupport(), d.listFolders(projectId), d.listReviews(projectId), d.countOpenThreads(projectId)]);
  const [reviews, keys] = await Promise.all([role === "view" ? listed : adoptLegacyStates(d, projectId, listed, actorId), features.auto ? d.listPageKeys(projectId) : Promise.resolve([])]);
  const tree = buildTree(folders);
  return {
    project: { id: projectId, name: project?.name ?? "" },
    auto_pages: Boolean(features.auto && project?.auto_pages),
    features,
    pages: reviews.map((r) => ({
      id: r.id,
      url: r.url,
      title: r.title,
      key: pageKey(r.url),
      matchable: isMatchablePage(r),
      folder_id: r.folder_id ?? null,
      folder_path: folderPath(tree, r.folder_id ?? null).map((f) => f.name),
      mode: r.mode,
      snapshot_path: r.snapshot_path,
      default_viewport: r.default_viewport,
      created_by_id: r.created_by_id,
      kind: r.kind ?? null,
      parent_review_id: r.parent_review_id ?? null,
      auto_created: Boolean(r.auto_created),
      open: counts[r.id]?.open ?? 0,
      thumbnail_url: r.thumbnail_url,
      created_at: r.created_at,
      updated_at: r.updated_at,
    })),
    keys: Object.fromEntries(keys.map((k) => [k.page_key, k.review_id])),
    folders: folders.map((f) => ({ id: f.id, name: f.name, parent_id: f.parent_id ?? null, position: f.position, created_at: f.created_at, auto_key: f.auto_key ?? null })),
  };
}
