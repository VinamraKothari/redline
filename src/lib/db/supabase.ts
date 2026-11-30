import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { MergeConflict, type DbAdapter, type PagesSupport } from "./adapter";
import { supabaseSecret } from "./index";
import { SUPABASE_URL } from "@/lib/supabase-config";
import type { AdminUserRow, AuditEntry, Comment, Folder, GrantCode, OpenThreadCount, PageEvent, PageKeyRow, PageMerge, Profile, Project, ProjectInvite, ProjectMember, Review, Role, Shape, SiteSession, StoredSiteCookies, Subscription, TextEdit, UserSettings } from "@/lib/types";
import { isDevComment } from "@/lib/figma/dev";
import { FolderWriteError, NESTED_NOT_SET_UP, reparentPlan } from "@/lib/folders";

const BUCKET = "snapshots";
const THUMBS = "thumbnails";
const RANK: Record<Role, number> = { view: 0, edit: 1, admin: 2 };
/**
 * Postgres / PostgREST saying the `folders` table or the `folder_id` column is
 * not there: migration 008 hasn't run yet. Deliberately narrow — a constraint
 * violation that happens to name the table is a real error.
 */
const missingFolders = (message: string) => /(relation|table) ["']public\.folders["']|column .*folder_id.* does not exist|'folder_id' column .*schema cache/i.test(message);
const FOLDERS_NOT_SET_UP = "Folders are not set up yet — run migration 008 first.";
/**
 * The `folders.parent_id` column (migration 011) isn't there yet. Until then
 * every folder reads as top-level (the rows simply have no parent_id) and only
 * a write that names a parent fails, with NESTED_NOT_SET_UP.
 */
const missingParent = (message: string) => /column .*parent_id.* does not exist|'parent_id' column .*schema cache/i.test(message);
/**
 * A failed folder write, as the routes should answer it: a missing migration
 * (409, say which), a refusal by the migration-011 trigger (check_violation,
 * or its "no such parent" foreign_key_violation: 400 with its message), or a
 * real error.
 */
function folderWriteError(error: { message: string; code?: string }): Error {
  if (missingFolders(error.message)) return new FolderWriteError(FOLDERS_NOT_SET_UP, 409);
  if (missingParent(error.message)) return new FolderWriteError(NESTED_NOT_SET_UP, 409);
  if (error.code === "23514" || error.code === "23503") return new FolderWriteError(error.message, 400);
  return new Error(error.message);
}
/** PostgREST puts `in(...)` lists in the URL, so long id lists go in slices of this many. */
const SLICE = 100;
const slices = <T>(list: T[]) => Array.from({ length: Math.ceil(list.length / SLICE) }, (_, i) => list.slice(i * SLICE, (i + 1) * SLICE));
/** The `site_sessions` table (migration 009) isn't there yet. */
const missingSiteSessions = (message: string) => /(relation|table) ["']?public\.site_sessions["']?|site_sessions.*schema cache/i.test(message);
let warnedSiteSessions = false;
/** The `text_edits` table (migration 010) isn't there yet. As narrow as `missingFolders`. */
const missingTextEdits = (message: string) => /(relation|table) ["']?public\.text_edits["']?|text_edits.*schema cache/i.test(message);
const TEXT_EDITS_NOT_SET_UP = "Text edits are not set up yet — run migration 010 first.";
/** Reads see "no edits" until migration 010 has run; writes say what to do. */
function readTextEdits<T>(res: { data: T | null; error: { message: string } | null }, none: T): T {
  if (res.error) {
    if (missingTextEdits(res.error.message)) return none;
    throw new Error(res.error.message);
  }
  return res.data ?? none;
}
function writeTextEdits<T>(res: { data: T | null; error: { message: string } | null }): T {
  if (res.error) throw new Error(missingTextEdits(res.error.message) ? TEXT_EDITS_NOT_SET_UP : res.error.message);
  return res.data as T;
}

/**
 * Something migration 012 adds isn't there yet: one of its tables or columns.
 * As narrow as `missingFolders`, so a real failure still surfaces.
 */
const missing012 = (message: string) =>
  /(relation|table) ["']?public\.(page_keys|page_events|page_merges)["']?|(page_keys|page_events|page_merges).*schema cache|column .*(auto_key|auto_pages|auto_created|auto_placed|auto_folder_id|archived_at|merged_into|parent_review_id|kind|undone_by).* does not exist|'(auto_key|auto_pages|auto_created|auto_placed|auto_folder_id|archived_at|merged_into|parent_review_id|kind|undone_by)' column .*schema cache/i.test(message);
/** Something migration 013 adds isn't there yet (page_merges.mode / copied, or its functions). */
const missing013 = (message: string) => /column .*(mode|copied).* does not exist|'(mode|copied)' column .*schema cache|redline_(un)?(copy_markup|relocate_page)/i.test(message);
/**
 * What `redline_merge_pages` / `redline_unmerge_pages` (migration 012) said:
 * a refusal they raise as `redline:merge:<reason>` once both rows are locked
 * (something changed since the route checked), or the functions not being
 * there at all (PostgREST's "Could not find the function").
 */
function mergeError(error: { message: string; code?: string }): Error {
  const refused = /redline:merge:([a-z-]+)/.exec(error.message);
  if (refused) return new MergeConflict(refused[1] as MergeConflict["reason"]);
  // "Remove copies" found copies somebody worked on since (migration 013), with how many of each
  const changed = /redline:copy:changed:([a-z=0-9,]+)/.exec(error.message);
  if (changed) return new MergeConflict("changed", changed[1]);
  // a write to one of the pages that raced the merge (a copy edit of the same block, a deadlock): nothing happened
  if (error.code === "23505" || error.code === "40P01") return new MergeConflict("busy");
  if (/redline_(un)?merge_pages|could not find the function/i.test(error.message) || missing012(error.message) || missing013(error.message)) return new MergeConflict("not-set-up");
  return new Error(error.message);
}
/** A unique or primary key said no: someone else got there first. */
const duplicate = (error: { code?: string } | null) => error?.code === "23505";
/**
 * The new columns of a review, left out of an insert while they hold their
 * defaults, so creating a page keeps working on a database without
 * migration 012 (the same way folder_id is left out before 008).
 */
function reviewRow(r: Review): Partial<Review> {
  const row: Partial<Review> = { ...r };
  for (const k of ["kind", "parent_review_id", "auto_folder_id", "archived_at", "merged_into"] as const) if (row[k] == null) delete row[k];
  if (!row.auto_created) delete row.auto_created;
  if (!row.auto_placed) delete row.auto_placed;
  return row;
}
/**
 * Pages a folder delete is about to move are no longer where Auto pages put
 * them (`auto_placed`, migration 012 — nothing to clear before it).
 */
async function unplace(q: PromiseLike<{ error: { message: string } | null }>) {
  const { error } = await q;
  if (error && !missing012(error.message)) throw new Error(error.message);
}
/** pagesSupport, once known: true sticks; false is asked again after a minute, so running the migration needs no restart. */
let support: { value: PagesSupport; at: number } | null = null;
const PROBE_AGAIN_MS = 60_000;

let client: SupabaseClient | null = null;
function sb(): SupabaseClient {
  if (client) return client;
  const url = SUPABASE_URL;
  const key = supabaseSecret()!;
  client = createClient(url, key, { auth: { persistSession: false } });
  return client;
}

function must<T>(res: { data: T | null; error: { message: string } | null }): T {
  if (res.error) throw new Error(res.error.message);
  return res.data as T;
}

/** How pages are deleted — one, or a folder's contents in slices: the review rows go, everything hanging off them by its cascade. */
async function deleteReviewRows(ids: string[]) {
  must(await sb().from("reviews").delete().in("id", ids));
}

export const supabaseDb: DbAdapter = {
  /* identity */
  async getProfile(id) {
    const { data } = await sb().from("profiles").select().eq("id", id).maybeSingle<Profile>();
    return data ?? null;
  },
  async getProfilesByIds(ids) {
    if (!ids.length) return [];
    return must(await sb().from("profiles").select().in("id", ids).returns<Profile[]>());
  },
  async getProfileByEmail(email) {
    const { data } = await sb().from("profiles").select().ilike("email", email).limit(1).maybeSingle<Profile>();
    return data ?? null;
  },
  async upsertProfile(p) {
    return must(await sb().from("profiles").upsert(p).select().single<Profile>());
  },
  async getSettings(userId) {
    const { data, error } = await sb().from("user_settings").select("settings").eq("user_id", userId).maybeSingle<{ settings: UserSettings }>();
    if (error) return {};
    return data?.settings ?? {};
  },
  async putSettings(userId, settings) {
    const { error } = await sb().from("user_settings").upsert({ user_id: userId, settings, updated_at: new Date().toISOString() });
    if (error) throw new Error(/user_settings/.test(error.message) ? "Settings storage is not set up yet (run migration 005)." : error.message);
  },

  /* billing */
  async getSubscription(userId) {
    const { data, error } = await sb().from("subscriptions").select().eq("user_id", userId).maybeSingle<Subscription>();
    if (error) return null;
    return data ?? null;
  },
  async getSubscriptionByCustomer(customerId) {
    const { data, error } = await sb().from("subscriptions").select().eq("stripe_customer_id", customerId).maybeSingle<Subscription>();
    if (error) return null;
    return data ?? null;
  },
  async upsertSubscription(sub) {
    return must(await sb().from("subscriptions").upsert(sub).select().single<Subscription>());
  },
  async countFigmaRuns(userId, sinceIso) {
    const { count, error } = await sb().from("figma_runs").select("*", { count: "exact", head: true }).eq("user_id", userId).gte("at", sinceIso);
    if (error) return 0;
    return count ?? 0;
  },
  async recordFigmaRun(userId, reviewId, atIso) {
    const { error } = await sb().from("figma_runs").insert({ user_id: userId, review_id: reviewId, at: atIso });
    if (error && !/figma_runs/.test(error.message)) throw new Error(error.message);
  },

  /* admin — every read tolerates a missing migration-006 table (→ "no", "none") */
  async isAdmin(userId) {
    const { data, error } = await sb().from("admins").select("user_id").eq("user_id", userId).maybeSingle();
    return !error && !!data;
  },
  async listAdmins() {
    const { data, error } = await sb().from("admins").select("user_id, profiles(*)").returns<{ user_id: string; profiles: Profile }[]>();
    if (error) return [];
    return (data ?? []).map((r) => r.profiles).filter(Boolean);
  },
  async setAdmin(userId, admin, note) {
    if (admin) must(await sb().from("admins").upsert({ user_id: userId, note: note ?? null }));
    else must(await sb().from("admins").delete().eq("user_id", userId));
  },
  async isAdminCollaborator(userId) {
    const { data, error } = await sb().from("admin_collaborators").select("user_id").eq("user_id", userId).maybeSingle();
    return !error && !!data;
  },
  async listUsers({ query = "", limit = 50, offset = 0 }) {
    const q = query.trim();
    let req = sb().from("profiles").select("*", { count: "exact" }).order("created_at", { ascending: false }).range(offset, offset + limit - 1);
    if (q) req = req.or(`name.ilike.%${q.replace(/[%,()]/g, "")}%,email.ilike.%${q.replace(/[%,()]/g, "")}%`);
    const { data, count, error } = await req.returns<Profile[]>();
    if (error) throw new Error(error.message);
    const profiles = data ?? [];
    const ids = profiles.map((p) => p.id);
    if (!ids.length) return { rows: [], total: count ?? 0 };
    const [subs, admins, collabs, owned, members] = await Promise.all([
      sb().from("subscriptions").select().in("user_id", ids).returns<Subscription[]>(),
      sb().from("admins").select("user_id").in("user_id", ids).returns<{ user_id: string }[]>(),
      sb().from("admin_collaborators").select("user_id").in("user_id", ids).returns<{ user_id: string }[]>(),
      sb().from("projects").select("created_by").in("created_by", ids).returns<{ created_by: string }[]>(),
      sb().from("project_members").select("user_id").in("user_id", ids).returns<{ user_id: string }[]>(),
    ]);
    const subBy = new Map((subs.data ?? []).map((x) => [x.user_id, x]));
    const adminSet = new Set((admins.data ?? []).map((x) => x.user_id));
    const collabSet = new Set((collabs.data ?? []).map((x) => x.user_id));
    const ownedBy = new Map<string, number>();
    for (const o of owned.data ?? []) ownedBy.set(o.created_by, (ownedBy.get(o.created_by) ?? 0) + 1);
    const memBy = new Map<string, number>();
    for (const m of members.data ?? []) memBy.set(m.user_id, (memBy.get(m.user_id) ?? 0) + 1);
    const rows: AdminUserRow[] = profiles.map((profile) => ({
      profile,
      subscription: subBy.get(profile.id) ?? null,
      is_admin: adminSet.has(profile.id),
      collaborator: collabSet.has(profile.id),
      projects_owned: ownedBy.get(profile.id) ?? 0,
      memberships: memBy.get(profile.id) ?? 0,
    }));
    return { rows, total: count ?? rows.length };
  },
  async deleteSubscription(userId) {
    must(await sb().from("subscriptions").delete().eq("user_id", userId));
  },
  async getGrantCode(code) {
    const { data, error } = await sb().from("grant_codes").select().eq("code", code.toUpperCase()).maybeSingle<GrantCode>();
    if (error) return null;
    return data ?? null;
  },
  async listGrantCodes() {
    const { data, error } = await sb().from("grant_codes").select().order("created_at", { ascending: false }).returns<GrantCode[]>();
    if (error) return [];
    return data ?? [];
  },
  async upsertGrantCode(c) {
    return must(await sb().from("grant_codes").upsert({ ...c, code: c.code.toUpperCase() }).select().single<GrantCode>());
  },
  /**
   * Counts a redemption atomically: migration 007's `redeem_grant_code` does the
   * insert and the conditional increment in one transaction. Before that
   * migration has run, the fallback is an optimistic compare-and-set on
   * `uses` (the update only lands if nobody else bumped it meanwhile, and only
   * while `uses < max_uses`), which also never over-counts.
   */
  async redeemGrantCode(code, userId, atIso) {
    const key = code.toUpperCase();
    const rpc = await sb().rpc("redeem_grant_code", { p_code: key, p_user: userId });
    if (!rpc.error) return Boolean(rpc.data);
    if (!/redeem_grant_code|function|schema cache/i.test(rpc.error.message)) throw new Error(rpc.error.message);

    const { error } = await sb().from("grant_redemptions").insert({ code: key, user_id: userId, at: atIso });
    if (error) {
      if (/duplicate|unique/i.test(error.message)) return false;
      throw new Error(error.message);
    }
    const undo = async () => {
      await sb().from("grant_redemptions").delete().eq("code", key).eq("user_id", userId);
      return false;
    };
    for (let attempt = 0; attempt < 5; attempt++) {
      const { data: gc } = await sb().from("grant_codes").select("uses, max_uses, active, expires_at").eq("code", key).maybeSingle<{ uses: number; max_uses: number; active: boolean; expires_at: string | null }>();
      if (!gc || !gc.active || gc.uses >= gc.max_uses || (gc.expires_at && Date.parse(gc.expires_at) < Date.now())) return undo();
      const { data: updated, error: upErr } = await sb().from("grant_codes").update({ uses: gc.uses + 1 }).eq("code", key).eq("uses", gc.uses).lt("uses", gc.max_uses).select("code");
      if (upErr) throw new Error(upErr.message);
      if (updated && updated.length) return true;
      // somebody else bumped `uses` first: read again and retry
    }
    return undo();
  },
  async appendAudit(e) {
    const { error } = await sb().from("audit_log").insert({ actor_id: e.actor_id, action: e.action, target_user_id: e.target_user_id, details: e.details, at: e.at });
    if (error && !/audit_log/.test(error.message)) throw new Error(error.message);
  },
  async listAudit({ limit = 100, targetUserId }) {
    let req = sb().from("audit_log").select().order("at", { ascending: false }).limit(limit);
    if (targetUserId) req = req.eq("target_user_id", targetUserId);
    const { data, error } = await req.returns<AuditEntry[]>();
    if (error) return [];
    return data ?? [];
  },
  async deleteAccount(userId) {
    // projects the account owns go first (their reviews, comments and shapes cascade in Postgres)
    const { data: owned } = await sb().from("projects").select("id").eq("created_by", userId).returns<{ id: string }[]>();
    for (const p of owned ?? []) must(await sb().from("projects").delete().eq("id", p.id));
    must(await sb().from("profiles").delete().eq("id", userId));
    // the auth user, so the e-mail can sign up fresh later; ignore when it is already gone
    const { error } = await sb().auth.admin.deleteUser(userId);
    if (error && !/not found/i.test(error.message)) throw new Error(error.message);
  },

  /* projects & membership */
  async createProject(p, owner) {
    const project = must(await sb().from("projects").insert(p).select().single<Project>());
    must(await sb().from("project_members").upsert({ project_id: p.id, user_id: owner, role: "admin" }));
    return project;
  },
  async getProject(id) {
    const { data } = await sb().from("projects").select().eq("id", id).maybeSingle<Project>();
    return data ?? null;
  },
  async updateProject(id, patch) {
    const { data } = await sb()
      .from("projects")
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq("id", id)
      .select()
      .maybeSingle<Project>();
    return data ?? null;
  },
  async deleteProject(id) {
    must(await sb().from("projects").delete().eq("id", id));
  },
  async listProjectsFor(userId) {
    const memberships = must(
      await sb().from("project_members").select("project_id, role, projects(*)").eq("user_id", userId).returns<{ project_id: string; role: Role; projects: Project }[]>(),
    );
    const ids = memberships.map((m) => m.project_id);
    if (!ids.length) return [];
    // saved states and archived pages aren't pages of the project; before migration 012 there are none
    type Row = { project_id: string; thumbnail_url: string | null; kind?: string | null; archived_at?: string | null };
    const query = (columns: string) => sb().from("reviews").select(columns).in("project_id", ids).order("created_at", { ascending: false }).returns<Row[]>();
    let listed = await query("project_id, thumbnail_url, created_at, kind, archived_at");
    if (listed.error && missing012(listed.error.message)) listed = await query("project_id, thumbnail_url, created_at");
    const reviews = must(listed).filter((r) => r.kind !== "state" && !r.archived_at);
    const counts = new Map<string, number>();
    const previews = new Map<string, string[]>();
    for (const r of reviews) {
      counts.set(r.project_id, (counts.get(r.project_id) || 0) + 1);
      if (r.thumbnail_url) {
        const list = previews.get(r.project_id) || [];
        if (list.length < 3) list.push(r.thumbnail_url);
        previews.set(r.project_id, list);
      }
    }
    return memberships
      .filter((m) => m.projects)
      .map((m) => ({ ...m.projects, role: m.role, review_count: counts.get(m.project_id) || 0, preview_urls: previews.get(m.project_id) || [] }))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  },
  async listReviews(projectId, opts) {
    const query = () => sb().from("reviews").select().eq("project_id", projectId).order("created_at", { ascending: false });
    // archived pages exist only once migration 012 has run; before it, there is nothing to leave out
    if (opts?.archived || (support && !support.value.auto)) return must(await query().returns<Review[]>());
    const res = await query().is("archived_at", null).returns<Review[]>();
    if (res.error && missing012(res.error.message)) return must(await query().returns<Review[]>());
    return must(res);
  },
  async memberRole(projectId, userId) {
    const { data } = await sb().from("project_members").select("role").eq("project_id", projectId).eq("user_id", userId).maybeSingle<{ role: Role }>();
    return data?.role ?? null;
  },
  async listMembers(projectId) {
    const rows = must(
      await sb()
        .from("project_members")
        .select("project_id, user_id, role, created_at, profiles(id, email, name, avatar_url, color)")
        .eq("project_id", projectId)
        .returns<(ProjectMember & { profiles: ProjectMember["profile"] })[]>(),
    );
    return rows.map(({ profiles, ...m }) => ({ ...m, profile: profiles })).sort((a, b) => a.created_at.localeCompare(b.created_at));
  },
  async setMember(projectId, userId, role) {
    must(await sb().from("project_members").upsert({ project_id: projectId, user_id: userId, role }));
  },
  async removeMember(projectId, userId) {
    must(await sb().from("project_members").delete().eq("project_id", projectId).eq("user_id", userId));
  },
  async listInvites(projectId) {
    return must(
      await sb().from("project_invites").select().eq("project_id", projectId).is("accepted_at", null).order("created_at").returns<ProjectInvite[]>(),
    );
  },
  async upsertInvite(i) {
    // one pending invite per (project, e-mail): replace an existing one
    must(await sb().from("project_invites").delete().eq("project_id", i.project_id).ilike("email", i.email));
    return must(await sb().from("project_invites").insert(i).select().single<ProjectInvite>());
  },
  async deleteInvite(id) {
    must(await sb().from("project_invites").delete().eq("id", id));
  },
  async claimInvites(userId, email) {
    const pending = must(await sb().from("project_invites").select().ilike("email", email).is("accepted_at", null).returns<ProjectInvite[]>());
    for (const inv of pending) {
      const current = await this.memberRole(inv.project_id, userId);
      // an invite never demotes an existing member
      if (!current || RANK[inv.role] > RANK[current]) await this.setMember(inv.project_id, userId, inv.role);
      must(await sb().from("project_invites").update({ accepted_at: new Date().toISOString() }).eq("id", inv.id));
    }
  },

  /* folders — reads degrade to "no folders" until migration 008 has run; writes say so */
  async listFolders(projectId) {
    const { data, error } = await sb().from("folders").select().eq("project_id", projectId).order("position").order("created_at").returns<Folder[]>();
    if (error) {
      if (missingFolders(error.message)) return [];
      throw new Error(error.message);
    }
    return data ?? [];
  },
  async getFolder(id) {
    const { data, error } = await sb().from("folders").select().eq("id", id).maybeSingle<Folder>();
    if (error) {
      if (missingFolders(error.message)) return null;
      throw new Error(error.message);
    }
    return data ?? null;
  },
  async createFolder(f) {
    // a top-level folder doesn't mention parent_id, so creating one keeps working before migration 011; nor does one without an auto key before 012
    const { parent_id, auto_key, ...row } = f;
    const { data, error } = await sb()
      .from("folders")
      .insert({ ...row, ...(parent_id ? { parent_id } : {}), ...(auto_key ? { auto_key } : {}) })
      .select()
      .single<Folder>();
    if (error && auto_key && duplicate(error)) {
      // another request made this section's folder a moment ago: that one is the folder
      const taken = must(await sb().from("folders").select().eq("project_id", f.project_id).eq("auto_key", auto_key).maybeSingle<Folder>());
      if (taken) return taken;
    }
    if (error) throw folderWriteError(error);
    return data;
  },
  async updateFolder(id, patch) {
    const { data, error } = await sb()
      .from("folders")
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq("id", id)
      .select()
      .maybeSingle<Folder>();
    // a move into its own subtree is refused by the migration-011 trigger, whose message is meant to be read
    if (error) throw folderWriteError(error);
    return data ?? null;
  },
  async deleteFolder(id, tree) {
    // the caller's read of the project's folders is the plan; nothing is read again here
    const plan = reparentPlan(tree, id);
    const now = new Date().toISOString();
    // One statement moves every subfolder up — also one the caller's tree didn't know yet, which
    // the parent_id cascade would otherwise take with the folder. Before migration 011 there is
    // no parent_id and no subfolder, and nothing to do.
    const moved = await sb().from("folders").update({ parent_id: plan.parent, updated_at: now }).eq("parent_id", id);
    if (moved.error && !missingParent(moved.error.message)) throw new Error(moved.error.message);
    // then each takes its place after the parent's own folders (PostgREST can't add an offset in one go)
    await Promise.all(plan.folders.map(async (c) => must(await sb().from("folders").update({ position: c.position }).eq("id", c.id))));
    // explicit, not only the FK's `on delete set null`, so the pages land in the parent rather than at the root
    await unplace(sb().from("reviews").update({ auto_placed: false }).eq("folder_id", id));
    must(await sb().from("reviews").update({ folder_id: plan.parent }).eq("folder_id", id));
    must(await sb().from("folders").delete().eq("id", id));
  },
  async deleteFolderTree(scope) {
    const inside = scope.levels.flat();
    // exactly the pages the caller checked, by the same row delete as deleteReview: comments, shapes,
    // text edits and read state go with them by their cascades
    let pages = 0;
    for (const ids of slices(scope.pages)) pages += must(await sb().from("reviews").delete().in("id", ids).select("id").returns<{ id: string }[]>()).length;
    // whatever arrived inside after the check was never offered for deletion: it moves up instead
    for (const ids of slices(inside)) {
      await unplace(sb().from("reviews").update({ auto_placed: false }).in("folder_id", ids));
      must(await sb().from("reviews").update({ folder_id: scope.parent }).in("folder_id", ids));
      const late = await sb().from("folders").update({ parent_id: scope.parent }).in("parent_id", ids).not("id", "in", `(${inside.join(",")})`);
      if (late.error && !missingParent(late.error.message)) throw new Error(late.error.message);
    }
    // Deepest first, so no folder goes by the parent_id cascade before its turn. Should a page still
    // slip in now, its folder_id is set null (root); it is never deleted.
    let folders = 0;
    for (const level of scope.levels) for (const ids of slices(level)) folders += must(await sb().from("folders").delete().in("id", ids).select("id").returns<{ id: string }[]>()).length;
    return { folders, pages };
  },
  async countComments(reviewIds) {
    let n = 0;
    for (const ids of slices(reviewIds)) {
      const { count, error } = await sb().from("comments").select("id", { count: "exact", head: true }).in("review_id", ids);
      if (error) throw new Error(error.message);
      n += count ?? 0;
    }
    return n;
  },
  async countOpenThreads(projectId) {
    const reviews = must(await sb().from("reviews").select("id").eq("project_id", projectId).returns<{ id: string }[]>());
    const out: Record<string, OpenThreadCount> = {};
    // PostgREST puts the id list in the URL, so a big project is asked for in slices
    for (let i = 0; i < reviews.length; i += 100) {
      const ids = reviews.slice(i, i + 100).map((r) => r.id);
      const rows = must(
        await sb()
          .from("comments")
          .select("review_id, author_id, author_name, anchor")
          .in("review_id", ids)
          .is("parent_id", null)
          .eq("resolved", false)
          .returns<Pick<Comment, "review_id" | "author_id" | "author_name" | "anchor">[]>(),
      );
      for (const c of rows) {
        const n = (out[c.review_id] ??= { open: 0, dev: 0 });
        if (isDevComment(c)) n.dev++;
        else n.open++;
      }
    }
    return out;
  },

  /* Auto pages — tables and columns from migration 012 */
  async pagesSupport() {
    if (support && ((support.value.auto && support.value.states && support.value.merge && support.value.copy) || Date.now() - support.at < PROBE_AGAIN_MS)) return support.value;
    const there = async (q: PromiseLike<{ error: { message: string } | null }>) => {
      const { error } = await q;
      if (!error) return true;
      if (missing012(error.message) || missing013(error.message)) return false;
      throw new Error(error.message);
    };
    const probe = (table: string, columns: string) => there(sb().from(table).select(columns).limit(1));
    const [keys, folders, projects, reviews, states, events, merges, copies] = await Promise.all([
      probe("page_keys", "page_key"),
      probe("folders", "auto_key"),
      probe("projects", "auto_pages"),
      probe("reviews", "auto_created, auto_placed, auto_folder_id, archived_at"),
      probe("reviews", "kind, parent_review_id"),
      probe("page_events", "id"),
      probe("page_merges", "id, undone_by"),
      probe("page_merges", "mode, copied"),
    ]);
    const auto = keys && folders && projects && reviews;
    // the merge functions come in the same file as page_merges.undone_by, so the column stands for them; 013's likewise
    const merge = auto && states && events && merges;
    support = { value: { auto, states: states && events, merge, copy: merge && copies }, at: Date.now() };
    return support.value;
  },
  async listPageKeys(projectId) {
    return must(await sb().from("page_keys").select().eq("project_id", projectId).returns<PageKeyRow[]>());
  },
  async getPageKey(projectId, key) {
    return must(await sb().from("page_keys").select().eq("project_id", projectId).eq("page_key", key).maybeSingle<PageKeyRow>());
  },
  async claimPageKey(row) {
    // the primary key decides: an existing claim is left as it is, and whoever owns the key is read back
    must(await sb().from("page_keys").upsert(row, { onConflict: "project_id,page_key", ignoreDuplicates: true }));
    return must(await sb().from("page_keys").select().eq("project_id", row.project_id).eq("page_key", row.page_key).single<PageKeyRow>());
  },
  async releasePageKeys(projectId, reviewId, key) {
    let q = sb().from("page_keys").delete().eq("project_id", projectId).eq("review_id", reviewId);
    if (key !== undefined) q = q.eq("page_key", key);
    const { error } = await q;
    if (error && !missing012(error.message)) throw new Error(error.message);
  },
  async setFolderAutoKey(projectId, folderId, autoKey) {
    const { data, error } = await sb().from("folders").update({ auto_key: autoKey }).eq("id", folderId).eq("project_id", projectId).is("auto_key", null).select().maybeSingle<Folder>();
    if (error && !duplicate(error)) throw new Error(error.message);
    if (data) return data;
    return must(await sb().from("folders").select().eq("project_id", projectId).eq("auto_key", autoKey).maybeSingle<Folder>());
  },
  async setReviewParent(id, parent, kind, expect) {
    let q = sb().from("reviews").update({ parent_review_id: parent, kind }).eq("id", id);
    if (expect) {
      q = expect.kind == null ? q.is("kind", null) : q.eq("kind", expect.kind);
      q = expect.parent === null ? q.is("parent_review_id", null) : q.eq("parent_review_id", expect.parent);
    }
    return must(await q.select().maybeSingle<Review>());
  },
  async discardEmptyReview(id) {
    // nobody has been told this page's id yet; still, it only goes with nothing on it
    const count = async (table: string) => {
      const { count: n, error } = await sb().from(table).select("review_id", { count: "exact", head: true }).eq("review_id", id);
      if (error) {
        if (table === "text_edits" && missingTextEdits(error.message)) return 0;
        throw new Error(error.message);
      }
      return n ?? 0;
    };
    const [comments, shapes, edits] = await Promise.all([count("comments"), count("shapes"), count("text_edits")]);
    const reads = await sb().from("review_reads").select("review_id", { count: "exact", head: true }).eq("review_id", id);
    if (comments || shapes || edits || (!reads.error && reads.count)) return false;
    await deleteReviewRows([id]);
    return true;
  },
  async appendPageEvent(e) {
    must(await sb().from("page_events").insert({ project_id: e.project_id, review_id: e.review_id, action: e.action, actor_id: e.actor_id, details: e.details, at: e.at }));
  },
  async mergePages(req) {
    const { data, error } = await sb().rpc("redline_merge_pages", {
      p_id: req.id,
      p_source: req.source,
      p_target: req.target,
      p_actor: req.actorId,
      p_include_dev: req.includeDev,
      p_source_key: req.sourceKey,
      p_target_key: req.targetKey,
    });
    if (error) throw mergeError(error);
    return data as PageMerge;
  },
  async unmergePages(mergeId, actorId) {
    const { data, error } = await sb().rpc("redline_unmerge_pages", { p_merge: mergeId, p_actor: actorId });
    if (error) throw mergeError(error);
    return data as PageMerge;
  },
  async copyMarkup(req) {
    const { data, error } = await sb().rpc("redline_copy_markup", {
      p_id: req.id,
      p_source: req.source,
      p_target: req.target,
      p_actor: req.actorId,
      p_include_dev: req.includeDev,
      p_include_states: req.includeStates,
      p_new_page: req.newPage,
      p_source_key: req.sourceKey,
      p_target_key: req.targetKey,
      p_filing: req.filing,
    });
    if (error) throw mergeError(error);
    return data as PageMerge;
  },
  async uncopyMarkup(mergeId, actorId) {
    const { data, error } = await sb().rpc("redline_uncopy_markup", { p_merge: mergeId, p_actor: actorId });
    if (error) throw mergeError(error);
    return data as PageMerge;
  },
  async relocatePage(req) {
    const { data, error } = await sb().rpc("redline_relocate_page", {
      p_id: req.id,
      p_page: req.page,
      p_to_project: req.toProject,
      p_folder: req.folderId,
      p_auto: req.auto,
      p_actor: req.actorId,
      p_page_key: req.pageKey,
      p_filing: req.filing,
    });
    if (error) throw mergeError(error);
    return data as PageMerge;
  },
  async unrelocatePage(mergeId, actorId) {
    const { data, error } = await sb().rpc("redline_unrelocate_page", { p_merge: mergeId, p_actor: actorId });
    if (error) throw mergeError(error);
    return data as PageMerge;
  },
  async listMergesInto(projectId) {
    const { data, error } = await sb().from("page_merges").select().eq("target_project", projectId).is("undone_at", null).order("created_at", { ascending: false }).returns<PageMerge[]>();
    if (error) {
      if (missing012(error.message)) return [];
      throw new Error(error.message);
    }
    return data ?? [];
  },
  async listMovesOf(reviewId) {
    const { data, error } = await sb().from("page_merges").select().eq("source_id", reviewId).eq("target_id", reviewId).neq("mode", "copy").is("undone_at", null).order("created_at", { ascending: false }).returns<PageMerge[]>();
    if (error) {
      if (missing012(error.message) || missing013(error.message)) return [];
      throw new Error(error.message);
    }
    return data ?? [];
  },
  async getMerge(id) {
    const { data, error } = await sb().from("page_merges").select().eq("id", id).maybeSingle<PageMerge>();
    if (error) {
      if (missing012(error.message)) return null;
      throw new Error(error.message);
    }
    return data ?? null;
  },
  async countMergedPages(projectId) {
    const { count, error } = await sb().from("reviews").select("id", { count: "exact", head: true }).eq("project_id", projectId).not("archived_at", "is", null);
    if (error) {
      if (missing012(error.message)) return 0;
      throw new Error(error.message);
    }
    return count ?? 0;
  },
  async listMerges(projectId) {
    const { data, error } = await sb().from("page_merges").select().eq("source_project", projectId).is("undone_at", null).order("created_at", { ascending: false }).returns<PageMerge[]>();
    if (error) {
      if (missing012(error.message)) return [];
      throw new Error(error.message);
    }
    return data ?? [];
  },
  async listPageEvents(projectId, reviewIds) {
    if (reviewIds && !reviewIds.length) return [];
    const out: PageEvent[] = [];
    for (const ids of reviewIds ? slices(reviewIds) : [null]) {
      let q = sb().from("page_events").select().eq("project_id", projectId);
      if (ids) q = q.in("review_id", ids);
      out.push(...must(await q.order("at").returns<PageEvent[]>()));
    }
    return out.sort((a, b) => a.at.localeCompare(b.at));
  },

  async createReview(r) {
    return must(await sb().from("reviews").insert(reviewRow(r)).select().single<Review>());
  },
  async getReview(id) {
    // a failed read is an error, not "no such page": callers act on null (a stale address claim is dropped)
    return must(await sb().from("reviews").select().eq("id", id).maybeSingle<Review>()) ?? null;
  },
  async updateReview(id, patch) {
    const { data } = await sb()
      .from("reviews")
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq("id", id)
      .select()
      .maybeSingle<Review>();
    return data ?? null;
  },
  async deleteReview(id) {
    await deleteReviewRows([id]);
  },

  async listComments(reviewId) {
    return must(
      await sb()
        .from("comments")
        .select()
        .eq("review_id", reviewId)
        .order("created_at", { ascending: true })
        .returns<Comment[]>(),
    );
  },
  async getComment(id) {
    const { data } = await sb().from("comments").select().eq("id", id).maybeSingle<Comment>();
    return data ?? null;
  },
  async createComment(c) {
    return must(await sb().from("comments").insert(c).select().single<Comment>());
  },
  async createComments(cs) {
    const out: Comment[] = [];
    for (let i = 0; i < cs.length; i += 100) out.push(...must(await sb().from("comments").insert(cs.slice(i, i + 100)).select().returns<Comment[]>()));
    return out;
  },
  async updateComment(id, patch) {
    const { data } = await sb().from("comments").update(patch).eq("id", id).select().maybeSingle<Comment>();
    return data ?? null;
  },
  async deleteComment(id) {
    must(await sb().from("comments").delete().eq("id", id));
  },
  async deleteThread(rootId) {
    must(await sb().from("comments").delete().eq("parent_id", rootId));
    must(await sb().from("comments").delete().eq("id", rootId));
  },

  async listShapes(reviewId) {
    return must(
      await sb().from("shapes").select().eq("review_id", reviewId).order("z", { ascending: true }).returns<Shape[]>(),
    );
  },
  async getShape(id) {
    const { data } = await sb().from("shapes").select().eq("id", id).maybeSingle<Shape>();
    return data ?? null;
  },
  async upsertShape(s) {
    return must(await sb().from("shapes").upsert(s).select().single<Shape>());
  },
  async updateShape(id, patch) {
    const { data } = await sb()
      .from("shapes")
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq("id", id)
      .select()
      .maybeSingle<Shape>();
    return data ?? null;
  },
  async deleteShape(id) {
    must(await sb().from("shapes").delete().eq("id", id));
  },
  async deleteShapes(reviewId, viewport) {
    let q = sb().from("shapes").delete().eq("review_id", reviewId);
    if (viewport !== null) q = q.eq("viewport_width", viewport);
    must(await q);
  },

  /* copy edits — table from migration 010 */
  async listTextEdits(reviewId) {
    return readTextEdits(await sb().from("text_edits").select().eq("review_id", reviewId).order("created_at", { ascending: true }).returns<TextEdit[]>(), []);
  },
  async getTextEdit(id) {
    return readTextEdits(await sb().from("text_edits").select().eq("id", id).maybeSingle<TextEdit>(), null);
  },
  async getTextEditBySelector(reviewId, selector) {
    return readTextEdits(await sb().from("text_edits").select().eq("review_id", reviewId).eq("selector", selector).maybeSingle<TextEdit>(), null);
  },
  async upsertTextEdit(e) {
    // a row of the same block under another id (a concurrent first save) gives way, as the unique constraint demands
    writeTextEdits(await sb().from("text_edits").delete().eq("review_id", e.review_id).eq("selector", e.selector).neq("id", e.id));
    return writeTextEdits(await sb().from("text_edits").upsert(e).select().single<TextEdit>());
  },
  async updateTextEdit(id, patch) {
    return writeTextEdits(
      await sb()
        .from("text_edits")
        .update({ ...patch, updated_at: patch.updated_at ?? new Date().toISOString() })
        .eq("id", id)
        .select()
        .maybeSingle<TextEdit>(),
    );
  },
  async deleteTextEdit(id) {
    writeTextEdits(await sb().from("text_edits").delete().eq("id", id));
  },
  async deleteTextEdits(reviewId) {
    const gone = writeTextEdits(await sb().from("text_edits").delete().eq("review_id", reviewId).select().returns<TextEdit[]>()) ?? [];
    return gone.sort((a, b) => a.created_at.localeCompare(b.created_at));
  },
  async insertTextEdits(rows) {
    const out: TextEdit[] = [];
    for (const e of rows) out.push(await this.upsertTextEdit(e));
    return out;
  },

  async putSnapshot(p, html) {
    const { error } = await sb()
      .storage.from(BUCKET)
      .upload(p, new Blob([html], { type: "text/html" }), { upsert: true, contentType: "text/html" });
    if (error) throw new Error(error.message);
  },
  async getSnapshot(p) {
    const { data, error } = await sb().storage.from(BUCKET).download(p);
    if (error || !data) return null;
    return await data.text();
  },

  /* site sessions — table from migration 009; without it, reviews load signed out and the write warns once */
  async getSiteCookies(userId, site) {
    const { data, error } = await sb().from("site_sessions").select("cookies, updated_at").eq("user_id", userId).eq("site", site).maybeSingle<{ cookies: StoredSiteCookies; updated_at: string }>();
    if (error) {
      if (missingSiteSessions(error.message)) return null;
      throw new Error(error.message);
    }
    return data ?? null;
  },
  async putSiteCookies(userId, site, cookies) {
    const { error } = await sb().from("site_sessions").upsert({ user_id: userId, site, cookies, updated_at: new Date().toISOString() });
    if (!error) return;
    if (!missingSiteSessions(error.message)) throw new Error(error.message);
    if (!warnedSiteSessions) {
      warnedSiteSessions = true;
      console.warn("[redline] site_sessions table missing — run supabase/migration-009-site-sessions.sql to keep logins on reviewed sites");
    }
  },
  async deleteSiteCookies(userId, site) {
    const { error } = await sb().from("site_sessions").delete().eq("user_id", userId).eq("site", site);
    if (error && !missingSiteSessions(error.message)) throw new Error(error.message);
  },
  async listSiteSessions(userId) {
    const { data, error } = await sb().from("site_sessions").select("site, updated_at").eq("user_id", userId).order("updated_at", { ascending: false }).returns<SiteSession[]>();
    if (error) {
      if (missingSiteSessions(error.message)) return [];
      throw new Error(error.message);
    }
    return data ?? [];
  },

  /* read state — table from migration 004; missing table degrades to local-only */
  async getReads(userId, reviewId) {
    const { data, error } = await sb().from("review_reads").select("reads").eq("user_id", userId).eq("review_id", reviewId).maybeSingle<{ reads: Record<string, string> }>();
    if (error) return {};
    return data?.reads ?? {};
  },
  async putReads(userId, reviewId, reads) {
    const { error } = await sb().from("review_reads").upsert({ user_id: userId, review_id: reviewId, reads, updated_at: new Date().toISOString() });
    if (error && !/review_reads/.test(error.message)) throw new Error(error.message);
  },

  async putThumbnail(reviewId, bytes, contentType) {
    const path = `${reviewId}.jpg`;
    const { error } = await sb().storage.from(THUMBS).upload(path, new Blob([bytes as BlobPart], { type: contentType }), { upsert: true, contentType, cacheControl: "300" });
    if (error) throw new Error(error.message);
    const { data } = sb().storage.from(THUMBS).getPublicUrl(path);
    return `${data.publicUrl}?v=${Date.now()}`;
  },
  async getThumbnail(reviewId) {
    const { data, error } = await sb().storage.from(THUMBS).download(`${reviewId}.jpg`);
    if (error || !data) return null;
    return { bytes: new Uint8Array(await data.arrayBuffer()), contentType: data.type || "image/jpeg" };
  },

  async putPublicFile(p, bytes, contentType) {
    const { error } = await sb().storage.from(THUMBS).upload(p, new Blob([bytes as BlobPart], { type: contentType }), { upsert: true, contentType, cacheControl: "31536000" });
    if (error) throw new Error(error.message);
    return sb().storage.from(THUMBS).getPublicUrl(p).data.publicUrl;
  },
  async createPublicUpload(p, contentType) {
    const { data, error } = await sb().storage.from(THUMBS).createSignedUploadUrl(p);
    if (error || !data) throw new Error(error?.message || "Couldn't prepare the upload.");
    return {
      uploadUrl: data.signedUrl,
      headers: { "content-type": contentType, "cache-control": "max-age=31536000" },
      url: sb().storage.from(THUMBS).getPublicUrl(p).data.publicUrl,
    };
  },
  async putPrivateFile(p, bytes, contentType) {
    const { error } = await sb().storage.from(BUCKET).upload(p, new Blob([bytes as BlobPart], { type: contentType }), { upsert: true, contentType });
    if (error) throw new Error(error.message);
  },
  async privateFileUrl(p, ttl) {
    const { data, error } = await sb().storage.from(BUCKET).createSignedUrl(p, ttl);
    if (error || !data) throw new Error(error?.message || "Could not sign the file URL.");
    return data.signedUrl;
  },
  async getFile() {
    return null;
  },
};
