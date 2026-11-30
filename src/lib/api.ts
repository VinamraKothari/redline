"use client";

import type { Anchor, Attachment, Comment, Folder, GrantCode, OpenThreadCount, PageMerge, Profile, Project, ProjectInvite, ProjectMember, Role, Shape, Subscription, TextEdit } from "./types";
import type { PublicReview } from "./review";
import type { Interval, PlanId } from "./billing/plans";
import type { PlanSource } from "./billing/entitlements";
import type { AdminStats, AdminUserDetail, AdminUserList, AuditView, PromoList } from "./admin/types";
import type { NewPromo, Promo } from "./admin/stripe-promos";
import type { PagesSupport } from "./db/adapter";
import type { PageIndex } from "./pages/listing";
import type { MergedPage, MergePreview } from "./pages/merge";
import type { Arrival, Destination, MovedAway, TransferMode, TransferPlan, TransferResult, TransferTo } from "./pages/transfer";
import { MERGED_AWAY_EVENT, type MergedAway } from "./pages/merge-carry";

/** Body of a copy-edit save (`api.textEdits.put`). */
export interface TextEditPut {
  selector: string;
  label: string;
  before_html: string;
  after_html: string;
  viewport_width: number;
  note?: string | null;
}

export type ProjectSummary = Project & { role: Role; review_count: number; preview_urls: string[] };

/** `GET /api/projects/[id]/folders/[fid]`: the folder, where it is, and everything inside it at any depth. */
export interface FolderSummary {
  folder: Folder;
  /** from the top level down to the folder itself */
  path: Folder[];
  /** subfolders at any depth, pages in them all, and the comments (threads and replies) on those pages */
  counts: { folders: number; pages: number; comments: number };
  /** may the caller choose "Delete everything inside"? */
  canDeleteContents: boolean;
  /** why not, when they may not */
  reason: string | null;
}

/** What a 402 from the API carries, and what the upgrade dialog receives via the `redline:paywall` event. */
export interface PaywallDetail {
  plan: Exclude<PlanId, "free">;
  feature: string;
  message: string;
  /** false when the limit belongs to someone else's project — the owner has to upgrade, not the caller */
  owner: boolean;
  ownerName?: string;
}

/**
 * The subscription as the browser sees it: no Stripe ids. `source` and `until`
 * describe the *effective* plan (an admin's collaborator with a lapsed Stripe
 * row is "collaborator", not "stripe"); `paying` says whether Stripe bills
 * this account, so "Manage billing" can still be offered.
 */
export type SubscriptionSummary = Pick<Subscription, "plan" | "status" | "interval" | "current_period_end" | "cancel_at_period_end"> & { paying: boolean; source: PlanSource; until: string | null };

export interface BillingStatus {
  plan: PlanId;
  /** where the plan comes from — see PlanSource */
  source: PlanSource;
  /** when it ends or renews; null for no end date */
  until: string | null;
  subscription: SubscriptionSummary | null;
  usage: { projects: number; figmaRunsThisMonth: number };
  stripeEnabled: boolean;
}

/** Thrown for a 402 after the upgrade dialog has been opened, so callers can skip their own error toast. */
export class PaywallRejected extends Error {
  name = "PaywallRejected";
}

const RETRY_STATUS = new Set([408, 425, 429, 502, 503, 504]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function friendly(status: number): string {
  if (status === 413) return "That's too large to send (limit ~4 MB). Try a smaller image.";
  if (status === 504 || status === 502 || status === 503) return "The server took too long to answer — please try again.";
  if (status === 429) return "Too many requests at once — please wait a moment.";
  if (status === 401) return "Your session has expired — sign in again.";
  if (status === 403) return "You don't have permission to do that.";
  if (status === 402) return "This needs a paid plan.";
  if (status === 404) return "That no longer exists.";
  return `Request failed (${status})`;
}

/**
 * fetch + JSON with retries: transient network errors and gateway/rate-limit
 * responses are retried with a short back-off (two extra attempts), so a
 * blip never surfaces as an error to someone in the middle of a review.
 * Exported for the few callers that build their own request body
 * (render-client, recorder) so every 402 reaches the upgrade dialog.
 */
export async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { "content-type": "application/json", ...(init.headers as Record<string, string>) };
  let attempt = 0;
  for (;;) {
    let res: Response;
    try {
      res = await fetch(url, { ...init, headers, credentials: "same-origin" });
    } catch (e) {
      if (attempt < 2 && typeof navigator !== "undefined" && navigator.onLine !== false) {
        attempt++;
        await sleep(400 * attempt * attempt);
        continue;
      }
      throw new Error("No connection — check your network and try again.");
    }
    if (RETRY_STATUS.has(res.status) && attempt < 2) {
      attempt++;
      await sleep(500 * attempt * attempt);
      continue;
    }
    const data = (await res.json().catch(() => ({}))) as T & { error?: string; upgrade?: boolean; plan?: PaywallDetail["plan"]; feature?: string; owner?: boolean; ownerName?: string };
    if (res.status === 401 && typeof window !== "undefined") {
      // session gone: back to sign-in, then straight back here
      window.location.href = `/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
    }
    if (res.status === 410 && typeof window !== "undefined") followMerge({ ...(data as unknown as Omit<MergedAway, "write">), write: (init.method ?? "GET") !== "GET" });
    if (res.status === 402 && data.upgrade && typeof window !== "undefined") {
      // a plan limit: whichever screen we're on, the upgrade dialog takes it from here
      const detail: PaywallDetail = { plan: data.plan || "pro", feature: data.feature || "", message: data.error || friendly(402), owner: data.owner !== false, ownerName: data.ownerName };
      window.dispatchEvent(new CustomEvent<PaywallDetail>("redline:paywall", { detail }));
      throw new PaywallRejected(detail.message);
    }
    if (!res.ok) throw new Error(data.error || friendly(res.status));
    return data;
  }
}

/** POST a JSON body, gzip-compressed in the browser when it is big (page snapshots). */
async function postJson<T>(url: string, body: unknown): Promise<T> {
  const json = JSON.stringify(body);
  if (typeof CompressionStream !== "undefined" && json.length > 200_000) {
    try {
      const gz = await new Response(new Blob([json]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
      return await call<T>(url, { method: "POST", headers: { "content-type": "application/octet-stream", "x-redline-gzip": "1" }, body: gz });
    } catch {
      /* fall through to plain JSON */
    }
  }
  return call<T>(url, { method: "POST", body: json });
}

export const api = {
  /* identity */
  me() {
    return call<{ user: Profile }>("/api/me", { cache: "no-store" });
  },

  /* projects */
  listProjects() {
    return call<{ projects: ProjectSummary[] }>("/api/projects", { cache: "no-store" });
  },
  createProject(name: string) {
    return call<{ project: ProjectSummary }>("/api/projects", { method: "POST", body: JSON.stringify({ name }) });
  },
  loadProject(id: string) {
    return call<{
      project: Project & { role: Role };
      /** what the database supports (migration 012): the Auto pages switch shows only with `auto` */
      features: PagesSupport;
      /** the tabs that were saved states from before tabs, turned into tabs (for the project page's one-time note) */
      adopted_states: string[];
      /** every page, saved states (tabs) included — they point at their page with `parent_review_id` */
      reviews: PublicReview[];
      folders: Folder[];
      /** unresolved threads per review id; pages with none are absent */
      counts: Record<string, OpenThreadCount>;
      members: ProjectMember[];
      invites: ProjectInvite[];
      /** "Moved away (n)": pages merged into others, and pages moved to other projects; 0 before migration 012 */
      moved_away: number;
      /** "Brought in (n)": what was copied, merged or moved into this project from elsewhere */
      brought_in: number;
    }>(`/api/projects/${id}`, { cache: "no-store" });
  },
  renameProject(id: string, name: string) {
    return call<{ project: Project }>(`/api/projects/${id}`, { method: "PATCH", body: JSON.stringify({ name }) });
  },
  /** Auto pages on or off for everyone in the project (admins only) */
  setAutoPages(id: string, on: boolean) {
    return call<{ project: Project }>(`/api/projects/${id}`, { method: "PATCH", body: JSON.stringify({ auto_pages: on }) });
  },

  /* page identity (see docs/auto-pages.md) */
  pages: {
    /** every page of the project with the key of its address, its folder path and kind, plus claimed addresses and the switch */
    index(projectId: string) {
      return call<PageIndex>(`/api/projects/${projectId}/pages`, { cache: "no-store" });
    },
    /** the page of `url`, added (and filed in folders that follow its address) when there is none; needs Auto pages on, and `url` on the host of `start` (where the review started) */
    ensure(projectId: string, body: { url: string; start: string; title?: string; site_name?: string; og_title?: string; h1?: string; viewport?: number }) {
      return call<{ review: PublicReview; existing: boolean; folders: { id: string; name: string }[] }>(`/api/projects/${projectId}/pages/ensure`, { method: "POST", body: JSON.stringify(body) });
    },
    /** `url` (a redirect target, a rewritten address) is another address of page `reviewId` */
    alias(projectId: string, url: string, reviewId: string) {
      return call<{ review_id: string; claimed: boolean }>(`/api/projects/${projectId}/pages/alias`, { method: "POST", body: JSON.stringify({ url, review_id: reviewId }) });
    },
  },
  deleteProject(id: string) {
    return call<{ ok: true }>(`/api/projects/${id}`, { method: "DELETE" });
  },
  invite(projectId: string, email: string, role: Role) {
    return call<{ member: ProjectMember | null; invite: ProjectInvite | null }>(`/api/projects/${projectId}/members`, {
      method: "POST",
      body: JSON.stringify({ email, role }),
    });
  },
  setRole(projectId: string, userId: string, role: Role) {
    return call<{ ok: true }>(`/api/projects/${projectId}/members`, { method: "PATCH", body: JSON.stringify({ user_id: userId, role }) });
  },
  removeMember(projectId: string, userId: string) {
    return call<{ ok: true }>(`/api/projects/${projectId}/members?user_id=${encodeURIComponent(userId)}`, { method: "DELETE" });
  },
  cancelInvite(projectId: string, inviteId: string) {
    return call<{ ok: true }>(`/api/projects/${projectId}/members?invite=${encodeURIComponent(inviteId)}`, { method: "DELETE" });
  },

  /* folders */
  /** a folder inside `parentId` (null or missing = the top level of the project) */
  createFolder(projectId: string, name: string, parentId: string | null = null) {
    return call<{ folder: Folder }>(`/api/projects/${projectId}/folders`, { method: "POST", body: JSON.stringify({ name, parent_id: parentId }) });
  },
  renameFolder(projectId: string, folderId: string, name: string) {
    return call<{ folder: Folder }>(`/api/projects/${projectId}/folders/${folderId}`, { method: "PATCH", body: JSON.stringify({ name }) });
  },
  /** put a folder inside another folder of its project; null = the top level. Refused (400) into itself or one of its own folders. */
  moveFolder(projectId: string, folderId: string, parentId: string | null) {
    return call<{ folder: Folder }>(`/api/projects/${projectId}/folders/${folderId}`, { method: "PATCH", body: JSON.stringify({ parent_id: parentId }) });
  },
  /** what deleting the folder would touch, and whether the caller may delete everything inside */
  folderSummary(projectId: string, folderId: string) {
    return call<FolderSummary>(`/api/projects/${projectId}/folders/${folderId}`, { cache: "no-store" });
  },
  /** "move" keeps the contents (they go up one level); "delete" deletes every page inside, at any depth */
  deleteFolder(projectId: string, folderId: string, contents: "move" | "delete" = "move") {
    return call<{ ok: true; folders: number; pages: number }>(`/api/projects/${projectId}/folders/${folderId}?contents=${contents}`, { method: "DELETE" });
  },
  /** put a page in a folder of its project; null = back to the root */
  moveToFolder(reviewId: string, folderId: string | null) {
    return api.patchReview(reviewId, { folder_id: folderId });
  },

  /* reviews */
  /** `existing`: the project already had a page for this address, and that page came back untouched */
  /** `parent_review_id` (frozen): a saved state, a tab of that page */
  createReview(body: { project_id: string; folder_id?: string | null; url?: string; viewport?: number; mode?: "live" | "upload" | "frozen"; html?: string; title?: string; parent_review_id?: string }) {
    return postJson<{ review: PublicReview; existing: boolean }>("/api/reviews", body);
  },
  loadReview(id: string) {
    return call<{ review: PublicReview; comments: Comment[]; shapes: Shape[] }>(`/api/reviews/${id}`, { cache: "no-store" });
  },
  /** `duplicate_of`: after a move to another project, the page that project already had at this address */
  patchReview(id: string, patch: Partial<PublicReview>) {
    return call<{ review: PublicReview; duplicate_of?: string }>(`/api/reviews/${id}`, { method: "PATCH", body: JSON.stringify(patch) });
  },
  /** `states`: a page's saved states (tabs) become separate pages ("keep", the default) or go with it ("delete") */
  deleteReview(id: string, states?: "keep" | "delete") {
    return call<{ ok: true; states?: number }>(`/api/reviews/${id}${states ? `?states=${states}` : ""}`, { method: "DELETE" });
  },

  listComments(id: string) {
    return call<{ comments: Comment[] }>(`/api/reviews/${id}/comments`, { cache: "no-store" });
  },
  createComment(
    reviewId: string,
    body: {
      parent_id?: string | null;
      title?: string | null;
      body: string;
      anchor?: Anchor | null;
      viewport_width: number;
      attachments?: Attachment[];
    },
  ) {
    return call<{ comment: Comment }>(`/api/reviews/${reviewId}/comments`, { method: "POST", body: JSON.stringify(body) });
  },
  editComment(id: string, body: string) {
    return call<{ comment: Comment }>(`/api/comments/${id}`, { method: "PATCH", body: JSON.stringify({ action: "edit", body }) });
  },
  setViewports(id: string, viewports: { min: number; max: number } | null) {
    return call<{ comment: Comment }>(`/api/comments/${id}`, { method: "PATCH", body: JSON.stringify({ action: "viewports", viewports }) });
  },
  retitleComment(id: string, title: string) {
    return call<{ comment: Comment }>(`/api/comments/${id}`, { method: "PATCH", body: JSON.stringify({ action: "title", title }) });
  },
  resolveComment(id: string, resolved: boolean) {
    return call<{ comment: Comment }>(`/api/comments/${id}`, { method: "PATCH", body: JSON.stringify({ action: "resolve", resolved }) });
  },
  react(id: string, emoji: string) {
    return call<{ comment: Comment }>(`/api/comments/${id}`, { method: "PATCH", body: JSON.stringify({ action: "react", emoji }) });
  },
  moveComment(id: string, anchor: Anchor) {
    return call<{ comment: Comment }>(`/api/comments/${id}`, { method: "PATCH", body: JSON.stringify({ action: "move", anchor }) });
  },
  deleteComment(id: string) {
    return call<{ ok: true }>(`/api/comments/${id}`, { method: "DELETE" });
  },

  listShapes(id: string) {
    return call<{ shapes: Shape[] }>(`/api/reviews/${id}/shapes`, { cache: "no-store" });
  },
  putShape(reviewId: string, shape: Shape) {
    return call<{ shape: Shape }>(`/api/reviews/${reviewId}/shapes`, { method: "PUT", body: JSON.stringify(shape) });
  },
  patchShape(id: string, patch: Partial<Shape>) {
    return call<{ shape: Shape }>(`/api/shapes/${id}`, { method: "PATCH", body: JSON.stringify(patch) });
  },
  deleteShape(id: string) {
    return call<{ ok: true }>(`/api/shapes/${id}`, { method: "DELETE" });
  },
  clearShapes(reviewId: string, viewport: number | null) {
    const q = viewport ? `?viewport=${viewport}` : "?all=1";
    return call<{ ok: true }>(`/api/reviews/${reviewId}/shapes${q}`, { method: "DELETE" });
  },

  /* copy edits (see docs/text-edits.md) */
  textEdits: {
    list(reviewId: string) {
      return call<{ edits: TextEdit[] }>(`/api/reviews/${reviewId}/text-edits`, { cache: "no-store" });
    },
    /** save one block's copy; `{ deleted }` when it equals the original again (a reset) */
    put(reviewId: string, body: TextEditPut) {
      return call<{ edit: TextEdit } | { deleted: string | null }>(`/api/reviews/${reviewId}/text-edits`, { method: "PUT", body: JSON.stringify(body) });
    },
    patch(reviewId: string, id: string, body: { status?: TextEdit["status"]; note?: string | null; after_html?: string }) {
      return call<{ edit: TextEdit } | { deleted: string }>(`/api/reviews/${reviewId}/text-edits/${id}`, { method: "PATCH", body: JSON.stringify(body) });
    },
    /** reset one block to its original; the deleted row comes back with an undo `token` (valid 24 h) */
    remove(reviewId: string, id: string) {
      return call<{ ok: true; edit: TextEdit; token: string }>(`/api/reviews/${reviewId}/text-edits/${id}`, { method: "DELETE" });
    },
    /** restore every block of the page; the deleted rows come back with one undo token each (`tokens[i]` for `edits[i]`) */
    removeAll(reviewId: string) {
      return call<{ ok: true; edits: TextEdit[]; tokens: string[] }>(`/api/reviews/${reviewId}/text-edits`, { method: "DELETE" });
    },
    /**
     * Undo of remove/removeAll: hand back their tokens (at most 200) and the
     * rows return as they were. Ids of rows whose block got a newer edit, or
     * whose copy equals the original, come back in `skipped`.
     */
    restore(reviewId: string, tokens: string[]) {
      return call<{ edits: TextEdit[]; skipped: string[] }>(`/api/reviews/${reviewId}/text-edits/restore`, { method: "POST", body: JSON.stringify({ tokens }) });
    },
  },

  getReads(reviewId: string) {
    return call<{ reads: Record<string, string> }>(`/api/reviews/${reviewId}/reads`, { cache: "no-store" });
  },
  putReads(reviewId: string, reads: Record<string, string>) {
    return call<{ reads: Record<string, string> }>(`/api/reviews/${reviewId}/reads`, { method: "PUT", body: JSON.stringify({ reads }) });
  },
  /** is this account signed in to the reviewed site (`signedIn`), or does the proxy keep any of its cookies at all (`kept`)? */
  siteSession(url: string) {
    return call<{ site: string; signedIn: boolean; kept: boolean; updated_at: string | null }>(`/api/proxy/session?url=${encodeURIComponent(url)}`, { cache: "no-store" });
  },
  forgetSiteSession(url: string) {
    return call<{ site: string; signedIn: false; kept: false }>(`/api/proxy/session?url=${encodeURIComponent(url)}`, { method: "DELETE" });
  },
  figmaStatus() {
    return call<{ configured: boolean }>("/api/figma", { cache: "no-store" });
  },
  figmaCompare(reviewId: string, figmaUrl: string, snapshot: unknown, viewport: number) {
    return postJson<{ figma: { fileKey: string; nodeId: string; name: string; width: number; height: number }; findings: number; created: number; kept: number; removed: number; summary: string; comments: Comment[] }>(
      `/api/reviews/${reviewId}/figma-compare`,
      { figmaUrl, snapshot, viewport },
    );
  },
  freeze(reviewId: string, html: string) {
    return postJson<{ review: PublicReview }>(`/api/reviews/${reviewId}/freeze`, { html });
  },
  createRecordingUpload(reviewId: string, type: string, size: number) {
    return call<{ id: string; uploadUrl: string; headers: Record<string, string>; url: string }>(`/api/reviews/${reviewId}/recordings`, { method: "POST", body: JSON.stringify({ type, size }) });
  },
  /** may the caller attach a screen recording here? (402 → upgrade dialog) */
  canRecord(reviewId: string) {
    return call<{ ok: true }>(`/api/reviews/${reviewId}/recordings`, { cache: "no-store" });
  },

  /* billing */
  billing: {
    status() {
      return call<BillingStatus>("/api/billing/status", { cache: "no-store" });
    },
    checkout(plan: Exclude<PlanId, "free">, interval: Interval) {
      return call<{ url: string }>("/api/billing/checkout", { method: "POST", body: JSON.stringify({ plan, interval }) });
    },
    portal() {
      return call<{ url: string }>("/api/billing/portal", { method: "POST" });
    },
    /** a plan without a card; answers with the new status (same shape as `status()`) */
    redeem(code: string) {
      return call<BillingStatus>("/api/billing/redeem", { method: "POST", body: JSON.stringify({ code }) });
    },
  },

  /* admin area — every call is 403 for non-admins */
  admin: {
    stats() {
      return call<AdminStats>("/api/admin/stats", { cache: "no-store" });
    },
    users(opts: { query?: string; offset?: number; limit?: number } = {}) {
      const q = new URLSearchParams();
      if (opts.query) q.set("query", opts.query);
      if (opts.offset) q.set("offset", String(opts.offset));
      if (opts.limit) q.set("limit", String(opts.limit));
      const qs = q.toString();
      return call<AdminUserList>(`/api/admin/users${qs ? `?${qs}` : ""}`, { cache: "no-store" });
    },
    user(id: string) {
      return call<AdminUserDetail>(`/api/admin/users/${encodeURIComponent(id)}`, { cache: "no-store" });
    },
    /** `months` null = no end date; plan "free" takes a grant away; mode "extend" adds the months to the running grant */
    setPlan(id: string, body: { plan: PlanId; months: number | null; note: string; mode?: "replace" | "extend" }) {
      return call<AdminUserDetail>(`/api/admin/users/${encodeURIComponent(id)}/plan`, { method: "POST", body: JSON.stringify(body) });
    },
    setAdmin(id: string, admin: boolean) {
      return call<AdminUserDetail>(`/api/admin/users/${encodeURIComponent(id)}/admin`, { method: "POST", body: JSON.stringify({ admin }) });
    },
    codes() {
      return call<{ codes: GrantCode[] }>("/api/admin/codes", { cache: "no-store" });
    },
    createCode(body: { code?: string; plan: Exclude<PlanId, "free">; months: number; max_uses: number; expires_at?: string | null; note?: string }) {
      return call<{ code: GrantCode }>("/api/admin/codes", { method: "POST", body: JSON.stringify(body) });
    },
    setCodeActive(code: string, active: boolean) {
      return call<{ code: GrantCode }>(`/api/admin/codes/${encodeURIComponent(code)}`, { method: "POST", body: JSON.stringify({ active }) });
    },
    audit(opts: { target?: string; limit?: number } = {}) {
      const q = new URLSearchParams();
      if (opts.target) q.set("target", opts.target);
      if (opts.limit) q.set("limit", String(opts.limit));
      const qs = q.toString();
      return call<{ entries: AuditView[] }>(`/api/admin/audit${qs ? `?${qs}` : ""}`, { cache: "no-store" });
    },
    promos() {
      return call<PromoList>("/api/admin/stripe/coupons", { cache: "no-store" });
    },
    createPromo(body: NewPromo) {
      return call<{ promo: Promo }>("/api/admin/stripe/coupons", { method: "POST", body: JSON.stringify(body) });
    },
    setPromoActive(id: string, active: boolean) {
      return call<{ promo: Promo }>(`/api/admin/stripe/coupons/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify({ active }) });
    },
  },
};

/**
 * A page the workspace works with was merged into another (the API answers
 * 410 for it): the workspace takes it from here (components/workspace/
 * MergeFollow — for the page on screen it goes there at once, or first lets
 * the person finish what they are writing). Only a workspace hears it (its
 * address is `/r/<the page on screen, or the last one>`); any other screen
 * just shows the error.
 */
export function followMerge(data: MergedAway) {
  if (!data.review_id || !window.location.pathname.startsWith("/r/")) return;
  window.dispatchEvent(new CustomEvent<MergedAway>(MERGED_AWAY_EVENT, { detail: data }));
}

/* merging pages (see docs/auto-pages.md, "Merge") */
export const mergeApi = {
  /** what merging `reviewId` into `into` would move; refusals come back as errors */
  preview(reviewId: string, into: string) {
    return call<MergePreview>(`/api/reviews/${reviewId}/merge?into=${encodeURIComponent(into)}`, { cache: "no-store" });
  },
  /** `confirm` is needed when the addresses differ */
  merge(reviewId: string, into: string, opts: { includeDev: boolean; confirm: boolean }) {
    return call<{ merge: { id: string } }>(`/api/reviews/${reviewId}/merge`, { method: "POST", body: JSON.stringify({ into, include_dev: opts.includeDev, confirm: opts.confirm }) });
  },
  /** undoes a merge, a copy ("Remove copies") or a move to another project */
  undo(mergeId: string) {
    return call<{ merge: PageMerge }>(`/api/merges/${mergeId}/undo`, { method: "POST" });
  },
  /** the project's "Moved away": merged pages, and pages moved to other projects */
  list(projectId: string) {
    return call<{ pages: MergedPage[]; moved: MovedAway[] }>(`/api/projects/${projectId}/merges`, { cache: "no-store" });
  },
  /** the project's "Brought in" */
  broughtIn(projectId: string) {
    return call<{ arrivals: Arrival[] }>(`/api/projects/${projectId}/merges?dir=in`, { cache: "no-store" });
  },
  /** what was copied or moved onto a page (empty for viewers) */
  arrivals(reviewId: string) {
    return call<{ arrivals: Arrival[] }>(`/api/reviews/${reviewId}/arrivals`, { cache: "no-store" });
  },
};

/** "Copy or move to…" (lib/pages/transfer.ts) */
export const transferApi = {
  destinations(reviewId: string) {
    return call<{ projects: Destination[] }>(`/api/reviews/${reviewId}/transfer`, { cache: "no-store" });
  },
  plan(reviewId: string, dest: TransferTo) {
    const q = "page" in dest ? `page=${encodeURIComponent(dest.page)}` : `to=${encodeURIComponent(dest.project)}`;
    return call<TransferPlan>(`/api/reviews/${reviewId}/transfer?${q}`, { cache: "no-store" });
  },
  /** `confirm`: a picked page at another address, after its warning */
  run(reviewId: string, dest: TransferTo, mode: TransferMode, opts: { includeDev: boolean; confirm: boolean }) {
    const to = "page" in dest ? { page: dest.page } : { to: dest.project };
    return call<TransferResult>(`/api/reviews/${reviewId}/transfer`, { method: "POST", body: JSON.stringify({ ...to, mode, include_dev: opts.includeDev, confirm: opts.confirm }) });
  },
};
