import type { DeepDeleteScope, FolderTree } from "@/lib/folders";
import type { AdminUserRow, AuditEntry, Comment, Folder, GrantCode, OpenThreadCount, PageEvent, PageKeyRow, PageMerge, Profile, Project, ProjectInvite, ProjectMember, Refiled, Review, Role, Shape, SiteSession, StoredSiteCookies, Subscription, TextEdit, UserSettings } from "@/lib/types";

/** What migration 012 made possible, per part: Auto pages (keys, auto folders, the switch), saved states as tabs, and merging pages. */
export interface PagesSupport {
  auto: boolean;
  states: boolean;
  merge: boolean;
  /** migration 013: copying markup, and moving a page to another project with undo */
  copy: boolean;
}

/**
 * One merge, as the server asks for it after checking who may do it and
 * that the two pages fit (lib/pages/merge.ts). The storage re-checks what can
 * change meanwhile — both pages still there, neither archived nor a saved
 * state — with both rows locked, and refuses with a MergeConflict.
 */
export interface MergeRequest {
  id: string;
  source: string;
  target: string;
  actorId: string;
  includeDev: boolean;
  /** lib/pages/key.ts#pageKey of the source's and the target's addresses (null for uploads) */
  sourceKey: string | null;
  targetKey: string | null;
}

/** What the storage found changed under a merge or an undo; the route answers 409 with the message lib/pages/merge.ts has for it. */
export class MergeConflict extends Error {
  constructor(
    public reason: "missing" | "archived" | "state" | "same" | "undone" | "not-archived" | "target-archived" | "not-set-up" | "busy" | "changed" | "moved-on",
    /** with "changed": what changed since a copy, e.g. `replied=3,comments=0,drawings=1,copy=0,states=0` */
    public detail?: string,
  ) {
    super(`merge refused: ${reason}${detail ? ` (${detail})` : ""}`);
  }
}

/** Copies of one page's markup onto another (migration 013's `redline_copy_markup`); the source is only read. */
export interface CopyRequest {
  id: string;
  source: string;
  target: string;
  /** the page to create first (the project had none at the address), with `id` = target */
  newPage: Review | null;
  actorId: string;
  includeDev: boolean;
  /** copy the source's saved states as tabs of the target */
  includeStates: boolean;
  sourceKey: string | null;
  targetKey: string | null;
  /** how the new page was filed: folders made for it, section pages moved into them (undone with the copies) */
  filing: Filing;
}

/** What filing a page by its address did in the project (lib/pages/ensure.ts#fileAutoPage), so undo can take it back. */
export interface Filing {
  folders: string[];
  refiled: Refiled[];
}

/** A page moving to another project (`redline_relocate_page`), filed in `folderId`. */
export interface RelocateRequest {
  id: string;
  page: string;
  toProject: string;
  folderId: string | null;
  /** filed by its address, as Auto pages would (sets auto_folder_id / auto_placed) */
  auto: boolean;
  actorId: string;
  pageKey: string | null;
  filing: Filing;
}

/**
 * Storage adapter. Two implementations:
 *  - Supabase (production) — selected when SUPABASE env vars are set
 *  - Local JSON file (development fallback) — zero setup
 */
export interface DbAdapter {
  /* identity */
  getProfile(id: string): Promise<Profile | null>;
  getProfilesByIds(ids: string[]): Promise<Profile[]>;
  /** the account signed in with this e-mail (case-insensitive), if any */
  getProfileByEmail(email: string): Promise<Profile | null>;
  upsertProfile(p: Profile): Promise<Profile>;
  /** per-account preferences (own table, so a missing migration only affects settings) */
  getSettings(userId: string): Promise<UserSettings>;
  putSettings(userId: string, settings: UserSettings): Promise<void>;

  /* billing (mirrored from Stripe) */
  getSubscription(userId: string): Promise<Subscription | null>;
  getSubscriptionByCustomer(stripeCustomerId: string): Promise<Subscription | null>;
  upsertSubscription(s: Subscription): Promise<Subscription>;
  /** how many "Compare with Figma" runs the account made since `sinceIso` */
  countFigmaRuns(userId: string, sinceIso: string): Promise<number>;
  recordFigmaRun(userId: string, reviewId: string, atIso: string): Promise<void>;

  /* admin */
  isAdmin(userId: string): Promise<boolean>;
  listAdmins(): Promise<Profile[]>;
  setAdmin(userId: string, admin: boolean, note?: string): Promise<void>;
  /** members of any project an admin owns (excluding the admins themselves) */
  isAdminCollaborator(userId: string): Promise<boolean>;
  /** paged user list for the admin area; `query` matches name or e-mail */
  listUsers(opts: { query?: string; limit?: number; offset?: number }): Promise<{ rows: AdminUserRow[]; total: number }>;
  deleteSubscription(userId: string): Promise<void>;
  getGrantCode(code: string): Promise<GrantCode | null>;
  listGrantCodes(): Promise<GrantCode[]>;
  upsertGrantCode(c: GrantCode): Promise<GrantCode>;
  /** records a redemption and bumps `uses` atomically; false when already redeemed by this user, used up, inactive or expired */
  redeemGrantCode(code: string, userId: string, atIso: string): Promise<boolean>;
  appendAudit(e: AuditEntry): Promise<void>;
  listAudit(opts: { limit?: number; targetUserId?: string }): Promise<AuditEntry[]>;
  /** removes the account and everything it owns (profile row cascades; the auth user too on Supabase) */
  deleteAccount(userId: string): Promise<void>;

  /* projects & membership */
  createProject(p: Project, owner: string): Promise<Project>;
  getProject(id: string): Promise<Project | null>;
  updateProject(id: string, patch: Partial<Project>): Promise<Project | null>;
  deleteProject(id: string): Promise<void>;
  /** `review_count`: the project's pages — not saved states (tabs) or archived (merged) pages */
  listProjectsFor(userId: string): Promise<(Project & { role: Role; review_count: number; preview_urls: string[] })[]>;
  /**
   * The project's pages, newest first, saved states included. Archived
   * (merged) pages are left out unless `archived: true` — only what lists or
   * undoes merges needs them.
   */
  listReviews(projectId: string, opts?: { archived?: boolean }): Promise<Review[]>;
  memberRole(projectId: string, userId: string): Promise<Role | null>;
  listMembers(projectId: string): Promise<ProjectMember[]>;
  setMember(projectId: string, userId: string, role: Role): Promise<void>;
  removeMember(projectId: string, userId: string): Promise<void>;
  listInvites(projectId: string): Promise<ProjectInvite[]>;
  upsertInvite(i: ProjectInvite): Promise<ProjectInvite>;
  deleteInvite(id: string): Promise<void>;
  /** turn pending invites for this e-mail into memberships */
  claimInvites(userId: string, email: string): Promise<void>;

  /*
   * folders (migration 008), nested through parent_id (migration 011). On
   * Supabase every read tolerates the missing table or column (no folders /
   * all top-level); a write that needs parent_id before 011 says so.
   */
  /** every folder of the project, at any depth, ordered by position, then created_at */
  listFolders(projectId: string): Promise<Folder[]>;
  getFolder(id: string): Promise<Folder | null>;
  /**
   * A folder with an `auto_key` that another folder of the project already
   * holds is not created: that folder comes back instead (the unique index
   * of migration 012), so two pages arriving at once share one folder.
   */
  createFolder(f: Folder): Promise<Folder>;
  /** a `parent_id` that would put the folder inside itself or a descendant is refused (throws) */
  updateFolder(id: string, patch: Partial<Folder>): Promise<Folder | null>;
  /**
   * Deletes the folder and keeps what was in it: its subfolders and pages move
   * up to its parent (the project root for a top-level folder), the folders
   * after the ones already there. No page is deleted. `tree` is the project's
   * folders as the caller just read them, so the adapter needn't read again.
   */
  deleteFolder(id: string, tree: FolderTree): Promise<void>;
  /**
   * "Delete everything inside", limited to the scope the caller checked: those
   * pages go exactly as `deleteReview` deletes one (comments, drawings, copy
   * edits with it), then those folders, deepest first. A page or folder that
   * arrived inside after the check moves up to `scope.parent` instead of being
   * deleted. Returns what was removed.
   */
  deleteFolderTree(scope: DeepDeleteScope): Promise<{ folders: number; pages: number }>;
  /** how many comments (threads and replies, resolved or not) the given pages have */
  countComments(reviewIds: string[]): Promise<number>;
  /**
   * Unresolved thread roots of every page in the project, keyed by review id
   * and split into people's threads (`open`) and generated developer threads
   * (`dev`, "Compare with Figma"). Pages without open threads are absent.
   */
  countOpenThreads(projectId: string): Promise<Record<string, OpenThreadCount>>;

  /*
   * Auto pages (migration 012). On Supabase, `pagesSupport` says whether the
   * migration has run; nothing below is called before it has, except
   * `releasePageKeys`, which then does nothing.
   */
  pagesSupport(): Promise<PagesSupport>;
  listPageKeys(projectId: string): Promise<PageKeyRow[]>;
  getPageKey(projectId: string, key: string): Promise<PageKeyRow | null>;
  /** inserts the claim unless the key is taken, and returns whichever row owns the key afterwards */
  claimPageKey(row: PageKeyRow): Promise<PageKeyRow>;
  /** drops the review's claims in the project (only `key`'s, when given) — the page itself is untouched */
  releasePageKeys(projectId: string, reviewId: string, key?: string): Promise<void>;
  /**
   * Gives an existing folder an auto key (a folder someone made by hand
   * becomes the one Auto pages files into), unless it already has one; when
   * another folder of the project holds the key, that one comes back.
   */
  setFolderAutoKey(projectId: string, folderId: string, autoKey: string): Promise<Folder | null>;
  /**
   * Makes a page a saved state of `parent` (kind "state") or a separate page
   * again (parent null, kind back to what it was): those two columns and nothing else, not
   * even `updated_at`. With `expect`, only while the row still has that kind
   * and parent; null when it didn't (someone else got there first).
   */
  setReviewParent(id: string, parent: string | null, kind: Review["kind"], expect?: { kind: Review["kind"]; parent: string | null }): Promise<Review | null>;
  /**
   * Deletes a page this request created a moment earlier, before anyone saw
   * it — the loser of two simultaneous creations of the same address — and
   * only while nothing at all hangs off it (no comment, drawing, copy edit or
   * read state). Returns whether it went.
   */
  discardEmptyReview(id: string): Promise<boolean>;
  appendPageEvent(e: PageEvent): Promise<void>;
  /**
   * Merging pages (migration 012's `redline_merge_pages`): in one
   * transaction, moves the source's comments (developer ones only with
   * `includeDev`), drawings, copy edits (unless the target has the same
   * block), saved states, address claims and read marks onto the target,
   * archives the source (`archived_at`, `merged_into`), and records exactly
   * what moved in `page_merges` and `page_events`. Nothing is deleted.
   */
  mergePages(req: MergeRequest): Promise<PageMerge>;
  /**
   * Undoes a merge (`redline_unmerge_pages`): the source is a page again and
   * gets back exactly the logged rows still on the target, plus replies added
   * since to its threads; anything else added to the target stays there.
   */
  unmergePages(mergeId: string, actorId: string): Promise<PageMerge>;
  getMerge(id: string): Promise<PageMerge | null>;
  /** the merges whose source is in the project and that weren't undone, newest first */
  listMerges(projectId: string): Promise<PageMerge[]>;
  /*
   * Copy or move (migration 013). `copyMarkup` puts copies of the source's
   * markup on the target (creating it from `newPage` first) and never writes
   * to the source; `uncopyMarkup` deletes exactly those copies while they are
   * unchanged (MergeConflict "changed" otherwise). `relocatePage` moves a page
   * (its row, tabs and address) to another project; `unrelocatePage` puts it
   * back. Each is one transaction and logged in page_merges / page_events.
   */
  copyMarkup(req: CopyRequest): Promise<PageMerge>;
  uncopyMarkup(mergeId: string, actorId: string): Promise<PageMerge>;
  relocatePage(req: RelocateRequest): Promise<PageMerge>;
  unrelocatePage(mergeId: string, actorId: string): Promise<PageMerge>;
  /** what came into the project and wasn't undone (copies, merges and moves whose target is in it), newest first */
  listMergesInto(projectId: string): Promise<PageMerge[]>;
  /** the moves of this page to other projects that weren't undone, newest first */
  listMovesOf(reviewId: string): Promise<PageMerge[]>;
  /** how many of the project's pages are merged pages (archived), for the "Moved away (n)" link */
  countMergedPages(projectId: string): Promise<number>;
  /** oldest first; only those of `reviewIds` when given */
  listPageEvents(projectId: string, reviewIds?: string[]): Promise<PageEvent[]>;

  createReview(r: Review): Promise<Review>;
  /** null only when there is no such page; a failed read throws */
  getReview(id: string): Promise<Review | null>;
  updateReview(id: string, patch: Partial<Review>): Promise<Review | null>;
  deleteReview(id: string): Promise<void>;

  listComments(reviewId: string): Promise<Comment[]>;
  getComment(id: string): Promise<Comment | null>;
  createComment(c: Comment): Promise<Comment>;
  /** inserts many comments in one go (developer comments from a comparison run) */
  createComments(cs: Comment[]): Promise<Comment[]>;
  updateComment(id: string, patch: Partial<Comment>): Promise<Comment | null>;
  deleteComment(id: string): Promise<void>;
  /** deletes a thread root and all replies */
  deleteThread(rootId: string): Promise<void>;

  listShapes(reviewId: string): Promise<Shape[]>;
  getShape(id: string): Promise<Shape | null>;
  upsertShape(s: Shape): Promise<Shape>;
  updateShape(id: string, patch: Partial<Shape>): Promise<Shape | null>;
  deleteShape(id: string): Promise<void>;
  deleteShapes(reviewId: string, viewport: number | null): Promise<void>;

  /**
   * Copy edits (migration 010), one per (review, selector), oldest first. On
   * Supabase every read tolerates the missing table (no edits); writes fail
   * with "Text edits are not set up yet — run migration 010 first."
   */
  listTextEdits(reviewId: string): Promise<TextEdit[]>;
  getTextEdit(id: string): Promise<TextEdit | null>;
  getTextEditBySelector(reviewId: string, selector: string): Promise<TextEdit | null>;
  /** insert or replace by id; another row of the same (review, selector) is replaced too */
  upsertTextEdit(e: TextEdit): Promise<TextEdit>;
  updateTextEdit(id: string, patch: Partial<TextEdit>): Promise<TextEdit | null>;
  deleteTextEdit(id: string): Promise<void>;
  /** deletes every edit of the review and returns the deleted rows (for undo) */
  deleteTextEdits(reviewId: string): Promise<TextEdit[]>;
  /** puts previously deleted rows back as they were (ids, authors, times) */
  insertTextEdits(rows: TextEdit[]): Promise<TextEdit[]>;

  /**
   * Site sessions (migration 009): the cookies a reviewed site set for one
   * account, keyed by the site (see lib/proxy/cookies.ts#siteKeyOf). On
   * Supabase every read tolerates the missing table; writes warn once.
   */
  getSiteCookies(userId: string, site: string): Promise<{ cookies: StoredSiteCookies; updated_at: string } | null>;
  putSiteCookies(userId: string, site: string, cookies: StoredSiteCookies): Promise<void>;
  deleteSiteCookies(userId: string, site: string): Promise<void>;
  listSiteSessions(userId: string): Promise<SiteSession[]>;

  /** per-user read state of a review's threads (thread id -> ISO read time, "!" + time = marked unread) */
  getReads(userId: string, reviewId: string): Promise<Record<string, string>>;
  putReads(userId: string, reviewId: string, reads: Record<string, string>): Promise<void>;

  putSnapshot(path: string, html: string): Promise<void>;
  getSnapshot(path: string): Promise<string | null>;

  /** page preview images; returns the public URL to store on the review */
  putThumbnail(reviewId: string, bytes: Uint8Array, contentType: string): Promise<string>;
  getThumbnail(reviewId: string): Promise<{ bytes: Uint8Array; contentType: string } | null>;

  /**
   * Generic files. Public files (comment attachments, Jira screenshots) get a
   * permanent URL anyone can open; private files (PNG exports) are read back
   * through a short-lived signed URL.
   */
  putPublicFile(path: string, bytes: Uint8Array, contentType: string): Promise<string>;
  /**
   * Where the browser can PUT a large public file itself (recordings are
   * bigger than a serverless request body may be). Returns the upload target
   * and the URL the file will have once it is there.
   */
  createPublicUpload(path: string, contentType: string): Promise<{ uploadUrl: string; headers: Record<string, string>; url: string }>;
  putPrivateFile(path: string, bytes: Uint8Array, contentType: string): Promise<void>;
  privateFileUrl(path: string, ttlSeconds: number): Promise<string>;
  /** local adapter only: read a stored file back (served by /api/files) */
  getFile(kind: "public" | "private", path: string): Promise<{ bytes: Uint8Array; contentType: string } | null>;
}
