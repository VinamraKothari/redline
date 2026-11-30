/* ─── Domain types shared by server, client and storage adapters ─────────── */

export type ReviewMode = "live" | "frozen" | "upload";

/** Project membership roles, least to most powerful. */
export type Role = "view" | "edit" | "admin";
export const ROLE_RANK: Record<Role, number> = { view: 0, edit: 1, admin: 2 };
export const ROLE_LABEL: Record<Role, string> = { view: "Can view", edit: "Can edit", admin: "Admin" };

/** A signed-in Google account. */
export interface Profile {
  id: string; // auth user id (uuid)
  email: string;
  name: string;
  avatar_url: string | null;
  color: string;
  created_at: string;
  updated_at: string;
  /** set on the profile /api/me returns (never stored): may open the admin area */
  is_admin?: boolean;
}

/** Per-account preferences (stored as JSON; every field optional so old rows keep working). */
export interface UserSettings {
  /** "Compare with Figma": categories of developer comments to show (see lib/figma/categories); missing = all */
  devCategories?: string[];
  /** severities of developer comments to show; missing = all */
  devSeverities?: ("high" | "medium" | "low")[];
}

/** The account's paid plan, mirrored from Stripe by the webhook. One row per user. */
export interface Subscription {
  user_id: string;
  plan: "free" | "pro" | "team";
  /** Stripe subscription status (active, trialing, past_due, canceled, …); "none" when never subscribed */
  status: string;
  interval: "month" | "year" | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  price_id: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  updated_at: string;
  /** where the plan came from: Stripe, an admin's manual grant, or a redeemed code */
  source?: "stripe" | "manual" | "code";
  note?: string | null;
  granted_by?: string | null;
  /** manual grants and codes end here; Stripe rows use current_period_end */
  expires_at?: string | null;
}

/** A redeemable code that grants a paid plan for a number of months without a card. */
export interface GrantCode {
  code: string;
  plan: "pro" | "team";
  months: number;
  max_uses: number;
  uses: number;
  active: boolean;
  expires_at: string | null;
  note: string | null;
  created_by: string | null;
  created_at: string;
}

/** One line of the admin audit log. */
export interface AuditEntry {
  id?: number;
  actor_id: string | null;
  action: string;
  target_user_id: string | null;
  details: Record<string, unknown>;
  at: string;
}

/** A row of the admin's user list: the profile plus what the billing tables know. */
export interface AdminUserRow {
  profile: Profile;
  subscription: Subscription | null;
  is_admin: boolean;
  /** shares a project with an admin (complimentary Team) */
  collaborator: boolean;
  projects_owned: number;
  memberships: number;
}

export interface Project {
  id: string; // short slug used in URLs
  name: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  /**
   * Auto pages (migration 012), switched by an admin for the whole project:
   * reviewers browse the site and pages are added as they comment. Missing
   * (before the migration, or an older local row) = off.
   */
  auto_pages?: boolean;
}

/**
 * A folder inside a project. Folders nest to any depth through `parent_id`;
 * pages point at a folder with `folder_id`, and a page without one sits at
 * the project root.
 */
export interface Folder {
  id: string;
  project_id: string;
  /**
   * the folder this one sits in; missing or null = top level of the project
   * (optional so the local store and Supabase before migration 011 keep working)
   */
  parent_id?: string | null;
  name: string;
  /** manual order among the folders of the same parent; ties broken by created_at */
  position: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  /**
   * Set on folders Auto pages files pages into (migration 012): the
   * lower-cased address section the folder stands for, e.g. `/shop/rings`
   * (see lib/pages/place.ts). It stays with the folder when it is renamed
   * or moved, so the next page of that section still lands in it.
   */
  auto_key?: string | null;
}

/** `page_keys` (migration 012): which page of a project owns an address, so it exists only once. */
export interface PageKeyRow {
  project_id: string;
  /** lib/pages/key.ts#pageKey of the address */
  page_key: string;
  review_id: string;
  /** "primary": the page's own address; "alias": an address that redirects to it */
  kind: "primary" | "alias";
  created_at: string;
}

/**
 * `page_events` (migration 012): what Auto pages did to existing pages on its
 * own or on request — a saved state turned into a tab (`state.adopt`), made a
 * tab or a separate page again by someone (`state.attach`, `state.detach`), a
 * tab saved with ⇧P (`state.create`) or deleted (`state.delete`, with its
 * counts), a
 * section's page moved into the folder made for its section (`page.file`),
 * a page merged into another or that merge undone (`page.merge`,
 * `page.unmerge`, on both pages' projects) and a merged page deleted for good
 * from "Moved away" (`page.purge`) — so every such change can be traced and
 * undone.
 */
export interface PageEvent {
  id?: number;
  project_id: string;
  review_id: string;
  action: "state.adopt" | "state.attach" | "state.detach" | "state.create" | "state.delete" | "page.file" | "page.merge" | "page.unmerge" | "page.purge" | "page.copy" | "page.uncopy" | "page.move" | "page.unmove";
  actor_id: string | null;
  details: Record<string, unknown>;
  at: string;
}

/**
 * One cookie a reviewed site set, kept by the proxy for one Redline account
 * (see lib/proxy/cookies.ts). `domain` is lower-case without a leading dot;
 * `expires` is epoch ms, null for a session cookie.
 */
export interface SiteCookie {
  name: string;
  value: string;
  domain: string;
  hostOnly: boolean;
  path: string;
  expires: number | null;
  secure: boolean;
  httpOnly: boolean;
  /**
   * Set while answering a successful write (a login form or API call,
   * including the redirects that follow it) — a session, most likely. CSRF
   * and tracking cookies arrive on plain GETs and don't count as "signed in".
   */
  auth?: boolean;
}

/** How a site's cookies sit in storage: plain, or AES-GCM sealed when REDLINE_SITE_SESSION_KEY is set. */
export type StoredSiteCookies = SiteCookie[] | { enc: string };

/** A site the account has signed in to through the proxy. */
export interface SiteSession {
  site: string;
  updated_at: string;
}

/** Unresolved thread roots of a page, split into people's comments and generated developer comments. */
export interface OpenThreadCount {
  open: number;
  dev: number;
}

export interface ProjectMember {
  project_id: string;
  user_id: string;
  role: Role;
  created_at: string;
  /** joined for display */
  profile?: Pick<Profile, "id" | "email" | "name" | "avatar_url" | "color">;
}

export interface ProjectInvite {
  id: string;
  project_id: string;
  email: string;
  role: Role;
  invited_by: string;
  created_at: string;
  accepted_at: string | null;
}

export interface Review {
  id: string; // short slug used in URLs
  project_id: string | null;
  /** folder inside the project; missing or null = project root (optional so rows from before migration 008 keep working) */
  folder_id?: string | null;
  url: string;
  title: string;
  mode: ReviewMode;
  /** storage path of a frozen / uploaded HTML snapshot */
  snapshot_path: string | null;
  default_viewport: number;
  /** display name of the creator (denormalised) */
  created_by: string;
  created_by_id: string | null;
  /** legacy secret from the pre-login era; unused now */
  owner_key: string;
  /** small JPEG preview of the page, captured in the reviewer */
  thumbnail_url: string | null;
  thumbnail_at: string | null;
  created_at: string;
  updated_at: string;
  /*
   * Migration 012 (Auto pages). All optional: rows from before it, and a
   * database without it, simply don't have them.
   */
  /** "page", or "state": a saved state shown as a tab of `parent_review_id`; null/missing = from before tabs */
  kind?: "page" | "state" | null;
  /** the page this saved state belongs to (only with kind "state") */
  parent_review_id?: string | null;
  /** added by Auto pages rather than by a person */
  auto_created?: boolean;
  /** the folder Auto pages filed it in */
  auto_folder_id?: string | null;
  /**
   * still where Auto pages put it: set only by auto placement, cleared by any
   * other change of its folder (a person moving it, its folder deleted)
   */
  auto_placed?: boolean;
  /** set when the page was tucked away (merged into another); hidden from the project */
  archived_at?: string | null;
  /** the page it was merged into, while archived (see lib/pages/merge.ts) */
  merged_into?: string | null;
}

/** Everything needed to put a pin back where it was. */
export interface Anchor {
  /** robust CSS path to the element the pin was dropped on */
  selector: string | null;
  /** offset inside that element, as a fraction of its box (0..1) */
  fx: number;
  fy: number;
  /** absolute page coordinates at the time of creation (fallback) */
  px: number;
  py: number;
  /** optional region (drag-to-comment) in page coordinates */
  region?: { x: number; y: number; w: number; h: number } | null;
  /** human readable element path, e.g. "main › section.hero › h1" */
  element_label?: string | null;
  /** the thread applies to every viewport in this band (px, inclusive); absent = only `viewport_width` */
  viewports?: { min: number; max: number } | null;
  /** present on developer comments generated by "Compare with Figma" */
  dev?: DevMeta | null;
}

/** What a generated developer comment knows about the difference it reports. */
export interface DevMeta {
  rule: string;
  severity: "high" | "medium" | "low";
  figmaId: string;
  figmaName: string;
  expected: string;
  actual: string;
  fingerprint: string;
  /** the Figma link the run used */
  figmaUrl: string;
  /** ISO time of the run */
  run: string;
}

export interface Attachment {
  id: string;
  name: string;
  url: string; // data: URL or storage URL
  w?: number;
  h?: number;
  /** "video" for screen recordings; images have no kind */
  kind?: "image" | "video";
  /** seconds, recordings only */
  duration?: number;
  /** bytes, recordings only */
  size?: number;
}

export interface Comment {
  id: string;
  review_id: string;
  parent_id: string | null; // null = thread root
  author_id: string | null;
  author_name: string;
  author_color: string;
  /** optional short title for the thread (becomes the Jira summary) */
  title: string | null;
  body: string;
  anchor: Anchor | null; // only on thread roots
  viewport_width: number;
  resolved: boolean;
  reactions: Record<string, string[]>; // emoji -> author names
  attachments: Attachment[];
  edited_at: string | null;
  created_at: string;
}

export type ShapeType =
  | "pen"
  | "highlighter"
  | "line"
  | "arrow"
  | "rect"
  | "ellipse"
  | "text";

export interface ShapeStyle {
  stroke: string;
  width: number; // px
  opacity: number; // 0..1
  fill?: string | null;
  fontSize?: number;
}

export interface Shape {
  id: string;
  review_id: string;
  viewport_width: number;
  type: ShapeType;
  /** pen/highlighter: points; others: geometry */
  data: {
    points?: number[][]; // [x, y, pressure]
    x?: number;
    y?: number;
    w?: number;
    h?: number;
    x2?: number;
    y2?: number;
    text?: string;
  };
  style: ShapeStyle;
  author_id: string | null;
  author_name: string;
  z: number;
  created_at: string;
  updated_at: string;
}

export interface Viewer {
  user_id: string;
  name: string;
  color: string;
  avatar_url?: string | null;
  key: string; // per-tab session key
  cursor?: { x: number; y: number } | null;
  viewport_width?: number;
}

export const VIEWPORTS: { label: string; width: number; kind: "desktop" | "tablet" | "mobile" }[] = [
  { label: "Desktop · 1920", width: 1920, kind: "desktop" },
  { label: "Desktop · 1440", width: 1440, kind: "desktop" },
  { label: "Tablet · 1024", width: 1024, kind: "tablet" },
  { label: "Tablet · 768", width: 768, kind: "tablet" },
  { label: "Phone · 430", width: 430, kind: "mobile" },
  { label: "Phone · 390", width: 390, kind: "mobile" },
  { label: "Phone · 375", width: 375, kind: "mobile" },
];

export const AUTHOR_COLORS = [
  "#e2342b", "#2c6cf6", "#1f9d55", "#d98b0b", "#8b5cf6",
  "#0e9aa7", "#d63384", "#6b7d2f", "#b05a1a", "#4a5568",
];

/**
 * A change to the copy of one text block on a reviewed page ("Copy" tab).
 * Edits live only in Redline — the reviewed site is never touched — and are
 * re-applied in the frame on every load. One edit per (review, selector):
 * saving the same block again updates the row and keeps the `before_*`
 * captured on the first save. Both htmls are sanitized inline HTML (see
 * lib/text-edits/sanitize.ts); the `*_text` fields are their normalized text,
 * which is what the reviewer compares with the live page to tell whether the
 * site already ships the new copy.
 */
export interface TextEdit {
  id: string;
  review_id: string;
  /** buildSelector() of the edited block */
  selector: string;
  /** human location, e.g. "the heading “Login”" (≤ 140 chars) */
  label: string;
  before_html: string;
  before_text: string;
  after_html: string;
  after_text: string;
  /** where the edit was made (informational; edits apply at every viewport) */
  viewport_width: number;
  status: TextEditStatus;
  note: string | null;
  author_id: string | null;
  author_name: string;
  author_color: string;
  created_at: string;
  updated_at: string;
}

/** What is stored. "Live on the site", "Out of date" and "Not found" are worked out in the frame on load. */
export type TextEditStatus = "open" | "done";

/**
 * `page_merges` (migration 012): one merge of a page into another, with the
 * exact rows it moved, so undo puts back exactly those (lib/pages/merge.ts).
 */
export interface PageMerge {
  id: string;
  source_id: string;
  target_id: string;
  source_project: string;
  target_project: string;
  actor_id: string | null;
  /**
   * A merge's moved ids; a page moved to another project (source = target)
   * has `relocate` here instead; empty for a copy.
   */
  moved: MergeMoved & Partial<RelocateLog>;
  created_at: string;
  undone_at: string | null;
  undone_by?: string | null;
  /** what undo put back (only once undone) */
  undone?: MergeUndone | null;
  /**
   * Migration 013: "move" (a merge, or a page moved to another project) or
   * "copy" (copies of a page's markup put on another page, listed in
   * `copied`). Rows from before 013 are moves.
   */
  mode?: "move" | "copy";
  copied?: CopyLog | null;
}

/** What one copy made, by id: exactly what "Remove copies" may delete (with each row's fingerprint when made). */
export interface CopyLog {
  comments: { id: string; from: string; sig: string }[];
  /** the copied thread roots */
  roots: string[];
  shapes: { id: string; from: string; sig: string }[];
  text_edits: { id: string; from: string; sig: string }[];
  /** the source's copy edits not copied: the target already changes the same text block */
  conflicts: string[];
  /** copies of the source's saved states, as tabs of the target */
  states: { id: string; from: string }[];
  /** the target page was made by this copy (the project had no page at the address) */
  page_created: boolean;
  /** folders made to file that page, top level first */
  folders_created: string[];
  /** section pages that filing moved into one of those folders, and where they were */
  refiled?: Refiled[];
  keys_added: { project_id: string; page_key: string }[];
  include_dev: boolean;
}

/**
 * A section page that filing a copied or moved page moved into a new folder
 * (`/shop` into "Shop" when `/shop/rings` came): where it was, so undo can
 * put it back while it is still where it was put.
 */
export interface Refiled {
  id: string;
  from: string | null;
  auto_from: string | null;
  auto_placed: boolean;
  to: string;
}

/** A page moved to another project: where it was, so "Undo move" puts it back. */
export interface RelocateLog {
  relocate: { folder_id: string | null; auto_folder_id: string | null; auto_placed: boolean };
  tabs: { id: string; folder_id: string | null }[];
  keys_dropped: { project_id: string; page_key: string; kind: "primary" | "alias" }[];
  keys_added: { project_id: string; page_key: string }[];
  folders_created: string[];
  refiled?: Refiled[];
}

/** What a merge moved from the source onto the target, by id. */
export interface MergeMoved {
  /** every moved comment: thread roots and their replies */
  comments: string[];
  /** the moved thread roots (a reply added on the target later goes back with its thread) */
  roots: string[];
  shapes: string[];
  text_edits: string[];
  /** copy edits that stayed on the source: the target already had an edit of the same text block */
  conflicts: string[];
  /** saved states (tabs) now on the target, with the project and folder they had */
  states: { id: string; project_id: string | null; folder_id: string | null }[];
  /** address claims that now point at the target, with the kind they had */
  keys: { project_id: string; page_key: string; kind: "primary" | "alias" }[];
  /** claims of the source in another project than the target's, removed (a cross-project merge) */
  keys_dropped: { project_id: string; page_key: string; kind: "primary" | "alias" }[];
  /** claims made for the target: the source's own address, when nobody had claimed it */
  keys_added: { project_id: string; page_key: string }[];
  /** people whose read marks of the moved threads were merged into the target's */
  reads: string[];
  include_dev: boolean;
}

/** What an undo moved back from the target onto the source. */
export interface MergeUndone {
  /** what went back (a merge), or was deleted (copies) */
  comments: string[];
  shapes: string[];
  text_edits: string[];
  /** saved states that went back, or copies of them deleted; a page moved back to its project: its tabs */
  states: string[];
  /** "Remove copies": the page the copy had made was removed too */
  page_removed?: boolean;
  /** a page moved back to its project: the folder it went back in (null: the root, its folder was deleted since) */
  folder_id?: string | null;
  /**
   * A page moved back: what people had added to it in the other project since
   * the move, which stayed there on a new page at the same address.
   */
  stayed?: { page: string; comments: string[]; shapes: string[]; text_edits: string[]; states: string[] } | null;
}
