import { promises as fs } from "node:fs";
import path from "node:path";
import type { DbAdapter } from "./adapter";
import type { AdminUserRow, AuditEntry, Comment, Folder, GrantCode, OpenThreadCount, Profile, Project, ProjectInvite, ProjectMember, Review, Role, Shape, SiteSession, StoredSiteCookies, Subscription, TextEdit, UserSettings } from "@/lib/types";
import { isDevComment } from "@/lib/figma/dev";
import { FolderWriteError, INSIDE_ITSELF, buildTree, moveRefusal, nextPosition, reparentPlan } from "@/lib/folders";

/**
 * Development fallback: a single JSON file under .data/.
 * Not for production (Vercel's filesystem is ephemeral) — it exists so the app
 * runs end-to-end before Supabase credentials are configured.
 */
interface Store {
  reviews: Record<string, Review>;
  comments: Record<string, Comment>;
  shapes: Record<string, Shape>;
  textEdits: Record<string, TextEdit>;
  profiles: Record<string, Profile>;
  projects: Record<string, Project>;
  folders: Record<string, Folder>;
  members: Record<string, ProjectMember>; // key: project_id/user_id
  invites: Record<string, ProjectInvite>;
  reads: Record<string, Record<string, string>>; // key: user_id/review_id
  siteSessions: Record<string, { cookies: StoredSiteCookies; updated_at: string }>; // key: user_id/site
  settings: Record<string, UserSettings>; // key: user_id
  subscriptions: Record<string, Subscription>; // key: user_id
  figmaRuns: { user_id: string; review_id: string; at: string }[];
  admins: Record<string, { note?: string; created_at: string }>; // key: user_id
  grantCodes: Record<string, GrantCode>;
  grantRedemptions: { code: string; user_id: string; at: string }[];
  audit: AuditEntry[];
}
const RANK: Record<Role, number> = { view: 0, edit: 1, admin: 2 };
const empty = (): Store => ({ reviews: {}, comments: {}, shapes: {}, textEdits: {}, profiles: {}, projects: {}, folders: {}, members: {}, invites: {}, reads: {}, siteSessions: {}, settings: {}, subscriptions: {}, figmaRuns: [], admins: {}, grantCodes: {}, grantRedemptions: [], audit: [] });
/** folder order: manual position first, then age */
const byPosition = (a: Folder, b: Folder) => a.position - b.position || a.created_at.localeCompare(b.created_at);

const projectTree = (s: Store, projectId: string) => buildTree(Object.values(s.folders).filter((f) => f.project_id === projectId));
/** A page and everything hanging off it — the one way a page is deleted, alone or with a folder's contents. */
function dropReview(s: Store, id: string) {
  delete s.reviews[id];
  for (const c of Object.values(s.comments)) if (c.review_id === id) delete s.comments[c.id];
  for (const sh of Object.values(s.shapes)) if (sh.review_id === id) delete s.shapes[sh.id];
  for (const e of Object.values(s.textEdits)) if (e.review_id === id) delete s.textEdits[e.id];
}

const byCreated = (a: { created_at: string }, b: { created_at: string }) => a.created_at.localeCompare(b.created_at);
/** Stores a copy edit the way the unique (review_id, selector) constraint would: one row per block. */
function putTextEdit(s: Store, e: TextEdit) {
  for (const x of Object.values(s.textEdits)) if (x.id !== e.id && x.review_id === e.review_id && x.selector === e.selector) delete s.textEdits[x.id];
  s.textEdits[e.id] = e;
}

const DIR = path.join(process.cwd(), ".data");
const FILE = path.join(DIR, "redline.json");
const SNAP_DIR = path.join(DIR, "snapshots");
const THUMB_DIR = path.join(DIR, "thumbnails");
const FILES_DIR = path.join(DIR, "files");
const safeFile = (p: string) => p.split("/").map((seg) => seg.replace(/[^a-z0-9_.-]/gi, "_")).join("/");
const typeOf = (p: string) => (p.endsWith(".png") ? "image/png" : p.endsWith(".webp") ? "image/webp" : p.endsWith(".gif") ? "image/gif" : p.endsWith(".zip") ? "application/zip" : p.endsWith(".webm") ? "video/webm" : p.endsWith(".mp4") ? "video/mp4" : "image/jpeg");

let cache: Store | null = null;
let writing: Promise<void> = Promise.resolve();

/**
 * Always re-read from disk: Next.js gives each route its own module instance,
 * so an in-memory cache would go stale between the page and the API routes.
 */
async function load(): Promise<Store> {
  await writing;
  try {
    const raw = await fs.readFile(FILE, "utf8");
    cache = { ...empty(), ...(JSON.parse(raw) as Partial<Store>) };
  } catch {
    cache = empty();
  }
  return cache;
}

async function persist() {
  const data = JSON.stringify(cache, null, 1);
  writing = writing.then(async () => {
    await fs.mkdir(DIR, { recursive: true });
    await fs.writeFile(FILE, data, "utf8");
  });
  await writing;
}

const impl: DbAdapter = {
  /* identity */
  async getProfile(id) {
    return (await load()).profiles[id] ?? null;
  },
  async getProfilesByIds(ids) {
    const s = await load();
    return ids.map((i) => s.profiles[i]).filter(Boolean);
  },
  async getProfileByEmail(email) {
    const s = await load();
    const needle = email.toLowerCase();
    return Object.values(s.profiles).find((p) => p.email.toLowerCase() === needle) ?? null;
  },
  async upsertProfile(p) {
    const s = await load();
    s.profiles[p.id] = p;
    await persist();
    return p;
  },
  async getSettings(userId) {
    return (await load()).settings[userId] ?? {};
  },
  async putSettings(userId, settings) {
    const s = await load();
    s.settings[userId] = settings;
    await persist();
  },

  /* billing */
  async getSubscription(userId) {
    return (await load()).subscriptions[userId] ?? null;
  },
  async getSubscriptionByCustomer(customerId) {
    const s = await load();
    return Object.values(s.subscriptions).find((x) => x.stripe_customer_id === customerId) ?? null;
  },
  async upsertSubscription(sub) {
    const s = await load();
    s.subscriptions[sub.user_id] = sub;
    await persist();
    return sub;
  },
  async countFigmaRuns(userId, sinceIso) {
    const s = await load();
    return s.figmaRuns.filter((r) => r.user_id === userId && r.at >= sinceIso).length;
  },
  async recordFigmaRun(userId, reviewId, atIso) {
    const s = await load();
    s.figmaRuns.push({ user_id: userId, review_id: reviewId, at: atIso });
    await persist();
  },

  /* admin */
  async isAdmin(userId) {
    return !!(await load()).admins[userId];
  },
  async listAdmins() {
    const s = await load();
    return Object.keys(s.admins).map((id) => s.profiles[id]).filter(Boolean);
  },
  async setAdmin(userId, admin, note) {
    const s = await load();
    if (admin) s.admins[userId] = { note, created_at: new Date().toISOString() };
    else delete s.admins[userId];
    await persist();
  },
  async isAdminCollaborator(userId) {
    const s = await load();
    return Object.values(s.members).some((m) => m.user_id === userId && s.projects[m.project_id] && s.projects[m.project_id].created_by !== userId && !!s.admins[s.projects[m.project_id].created_by]);
  },
  async listUsers({ query = "", limit = 50, offset = 0 }) {
    const s = await load();
    const q = query.trim().toLowerCase();
    const all = Object.values(s.profiles)
      .filter((p) => !q || p.name.toLowerCase().includes(q) || p.email.toLowerCase().includes(q))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    const rows: AdminUserRow[] = [];
    for (const profile of all.slice(offset, offset + limit)) {
      rows.push({
        profile,
        subscription: s.subscriptions[profile.id] ?? null,
        is_admin: !!s.admins[profile.id],
        collaborator: await this.isAdminCollaborator(profile.id),
        projects_owned: Object.values(s.projects).filter((p) => p.created_by === profile.id).length,
        memberships: Object.values(s.members).filter((m) => m.user_id === profile.id).length,
      });
    }
    return { rows, total: all.length };
  },
  async deleteSubscription(userId) {
    const s = await load();
    delete s.subscriptions[userId];
    await persist();
  },
  async getGrantCode(code) {
    return (await load()).grantCodes[code.toUpperCase()] ?? null;
  },
  async listGrantCodes() {
    return Object.values((await load()).grantCodes).sort((a, b) => b.created_at.localeCompare(a.created_at));
  },
  async upsertGrantCode(c) {
    const s = await load();
    s.grantCodes[c.code.toUpperCase()] = { ...c, code: c.code.toUpperCase() };
    await persist();
    return s.grantCodes[c.code.toUpperCase()];
  },
  /** Every call runs alone (see the proxy below), so checking and counting here is atomic. */
  async redeemGrantCode(code, userId, atIso) {
    const s = await load();
    const key = code.toUpperCase();
    const gc = s.grantCodes[key];
    if (!gc || !gc.active || gc.uses >= gc.max_uses || (gc.expires_at && Date.parse(gc.expires_at) < Date.now())) return false;
    if (s.grantRedemptions.some((r) => r.code === key && r.user_id === userId)) return false;
    s.grantRedemptions.push({ code: key, user_id: userId, at: atIso });
    gc.uses += 1;
    await persist();
    return true;
  },
  async appendAudit(e) {
    const s = await load();
    s.audit.push({ ...e, id: s.audit.length + 1 });
    await persist();
  },
  async listAudit({ limit = 100, targetUserId }) {
    const s = await load();
    return s.audit
      .filter((e) => !targetUserId || e.target_user_id === targetUserId)
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, limit);
  },
  async deleteAccount(userId) {
    const s = await load();
    for (const p of Object.values(s.projects)) if (p.created_by === userId) await this.deleteProject(p.id);
    const s2 = await load();
    for (const [k, m] of Object.entries(s2.members)) if (m.user_id === userId) delete s2.members[k];
    for (const [k, r] of Object.entries(s2.reads)) if (k.startsWith(userId + "/")) delete s2.reads[k];
    for (const k of Object.keys(s2.siteSessions)) if (k.startsWith(userId + "/")) delete s2.siteSessions[k];
    // what they wrote in other people's projects stays, unattributed — the same as Postgres's `on delete set null`
    for (const c of Object.values(s2.comments)) if (c.author_id === userId) c.author_id = null;
    for (const sh of Object.values(s2.shapes)) if (sh.author_id === userId) sh.author_id = null;
    for (const e of Object.values(s2.textEdits)) if (e.author_id === userId) e.author_id = null;
    delete s2.subscriptions[userId];
    delete s2.settings[userId];
    delete s2.admins[userId];
    delete s2.profiles[userId];
    await persist();
  },

  /* projects & membership */
  async createProject(p, owner) {
    const s = await load();
    s.projects[p.id] = p;
    s.members[`${p.id}/${owner}`] = { project_id: p.id, user_id: owner, role: "admin", created_at: p.created_at };
    await persist();
    return p;
  },
  async getProject(id) {
    return (await load()).projects[id] ?? null;
  },
  async updateProject(id, patch) {
    const s = await load();
    if (!s.projects[id]) return null;
    s.projects[id] = { ...s.projects[id], ...patch, updated_at: new Date().toISOString() };
    await persist();
    return s.projects[id];
  },
  async deleteProject(id) {
    const s = await load();
    delete s.projects[id];
    for (const f of Object.values(s.folders)) if (f.project_id === id) delete s.folders[f.id];
    for (const [k, m] of Object.entries(s.members)) if (m.project_id === id) delete s.members[k];
    for (const [k, i] of Object.entries(s.invites)) if (i.project_id === id) delete s.invites[k];
    for (const r of Object.values(s.reviews)) {
      if (r.project_id !== id) continue;
      delete s.reviews[r.id];
      for (const c of Object.values(s.comments)) if (c.review_id === r.id) delete s.comments[c.id];
      for (const sh of Object.values(s.shapes)) if (sh.review_id === r.id) delete s.shapes[sh.id];
      for (const e of Object.values(s.textEdits)) if (e.review_id === r.id) delete s.textEdits[e.id];
    }
    await persist();
  },
  async listProjectsFor(userId) {
    const s = await load();
    return Object.values(s.members)
      .filter((m) => m.user_id === userId && s.projects[m.project_id])
      .map((m) => {
        const revs = Object.values(s.reviews)
          .filter((r) => r.project_id === m.project_id)
          .sort((a, b) => b.created_at.localeCompare(a.created_at));
        return {
          ...s.projects[m.project_id],
          role: m.role,
          review_count: revs.length,
          preview_urls: revs.map((r) => r.thumbnail_url).filter((u): u is string => Boolean(u)).slice(0, 3),
        };
      })
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  },
  async listReviews(projectId) {
    const s = await load();
    return Object.values(s.reviews)
      .filter((r) => r.project_id === projectId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  },
  async memberRole(projectId, userId) {
    return (await load()).members[`${projectId}/${userId}`]?.role ?? null;
  },
  async listMembers(projectId) {
    const s = await load();
    return Object.values(s.members)
      .filter((m) => m.project_id === projectId)
      .map((m) => ({ ...m, profile: s.profiles[m.user_id] }))
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  },
  async setMember(projectId, userId, role) {
    const s = await load();
    const k = `${projectId}/${userId}`;
    s.members[k] = { project_id: projectId, user_id: userId, role, created_at: s.members[k]?.created_at || new Date().toISOString() };
    await persist();
  },
  async removeMember(projectId, userId) {
    const s = await load();
    delete s.members[`${projectId}/${userId}`];
    await persist();
  },
  async listInvites(projectId) {
    const s = await load();
    return Object.values(s.invites)
      .filter((i) => i.project_id === projectId && !i.accepted_at)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  },
  async upsertInvite(i) {
    const s = await load();
    for (const [k, x] of Object.entries(s.invites)) {
      if (x.project_id === i.project_id && x.email.toLowerCase() === i.email.toLowerCase()) delete s.invites[k];
    }
    s.invites[i.id] = i;
    await persist();
    return i;
  },
  async deleteInvite(id) {
    const s = await load();
    delete s.invites[id];
    await persist();
  },
  async claimInvites(userId, email) {
    const s = await load();
    for (const inv of Object.values(s.invites)) {
      if (inv.accepted_at || inv.email.toLowerCase() !== email.toLowerCase()) continue;
      const k = `${inv.project_id}/${userId}`;
      const cur = s.members[k]?.role ?? null;
      if (!cur || RANK[inv.role] > RANK[cur]) {
        s.members[k] = { project_id: inv.project_id, user_id: userId, role: inv.role, created_at: s.members[k]?.created_at || new Date().toISOString() };
      }
      inv.accepted_at = new Date().toISOString();
    }
    await persist();
  },

  /* folders */
  async listFolders(projectId) {
    const s = await load();
    return Object.values(s.folders)
      .filter((f) => f.project_id === projectId)
      .sort(byPosition);
  },
  async getFolder(id) {
    return (await load()).folders[id] ?? null;
  },
  async createFolder(f) {
    const s = await load();
    s.folders[f.id] = f;
    await persist();
    return f;
  },
  async updateFolder(id, patch) {
    const s = await load();
    const f = s.folders[id];
    if (!f) return null;
    // the same refusal the migration-011 trigger makes on Supabase
    if (patch.parent_id !== undefined && moveRefusal(projectTree(s, f.project_id), id, patch.parent_id ?? null)) throw new FolderWriteError(INSIDE_ITSELF, 400);
    s.folders[id] = { ...f, ...patch, updated_at: new Date().toISOString() };
    await persist();
    return s.folders[id];
  },
  async deleteFolder(id, tree) {
    const s = await load();
    if (!s.folders[id]) return;
    // nothing inside is lost: subfolders and pages move up one level
    const plan = reparentPlan(tree, id);
    const placed = new Map(plan.folders.map((c) => [c.id, c.position]));
    // a subfolder the caller's tree didn't know yet goes up too, after the others
    let late = plan.folders.length ? plan.folders[plan.folders.length - 1].position + 1 : nextPosition(tree, plan.parent, id);
    const now = new Date().toISOString();
    for (const c of Object.values(s.folders)) if (c.parent_id === id) s.folders[c.id] = { ...c, parent_id: plan.parent, position: placed.get(c.id) ?? late++, updated_at: now };
    for (const r of Object.values(s.reviews)) if (r.folder_id === id) r.folder_id = plan.parent;
    delete s.folders[id];
    await persist();
  },
  async deleteFolderTree(scope) {
    const s = await load();
    const inside = new Set(scope.levels.flat());
    let pages = 0;
    for (const rid of scope.pages) {
      if (!s.reviews[rid]) continue;
      dropReview(s, rid);
      pages++;
    }
    // whatever arrived inside after the caller's check was never offered for deletion: it moves up instead
    for (const r of Object.values(s.reviews)) if (r.folder_id && inside.has(r.folder_id)) r.folder_id = scope.parent;
    for (const f of Object.values(s.folders)) if (!inside.has(f.id) && f.parent_id && inside.has(f.parent_id)) f.parent_id = scope.parent;
    let folders = 0;
    for (const level of scope.levels) {
      for (const fid of level) {
        if (!s.folders[fid]) continue;
        delete s.folders[fid];
        folders++;
      }
    }
    await persist();
    return { folders, pages };
  },
  async countComments(reviewIds) {
    const s = await load();
    const ids = new Set(reviewIds);
    return Object.values(s.comments).filter((c) => ids.has(c.review_id)).length;
  },
  async countOpenThreads(projectId) {
    const s = await load();
    const ids = new Set(
      Object.values(s.reviews)
        .filter((r) => r.project_id === projectId)
        .map((r) => r.id),
    );
    const out: Record<string, OpenThreadCount> = {};
    for (const c of Object.values(s.comments)) {
      if (c.parent_id !== null || c.resolved || !ids.has(c.review_id)) continue;
      const n = (out[c.review_id] ??= { open: 0, dev: 0 });
      if (isDevComment(c)) n.dev++;
      else n.open++;
    }
    return out;
  },

  async createReview(r) {
    const s = await load();
    s.reviews[r.id] = r;
    await persist();
    return r;
  },
  async getReview(id) {
    const s = await load();
    return s.reviews[id] ?? null;
  },
  async updateReview(id, patch) {
    const s = await load();
    if (!s.reviews[id]) return null;
    s.reviews[id] = { ...s.reviews[id], ...patch, updated_at: new Date().toISOString() };
    await persist();
    return s.reviews[id];
  },
  async deleteReview(id) {
    const s = await load();
    dropReview(s, id);
    await persist();
  },

  async listComments(reviewId) {
    const s = await load();
    return Object.values(s.comments)
      .filter((c) => c.review_id === reviewId)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  },
  async getComment(id) {
    const s = await load();
    return s.comments[id] ?? null;
  },
  async createComment(c) {
    const s = await load();
    s.comments[c.id] = c;
    await persist();
    return c;
  },
  async createComments(cs) {
    const s = await load();
    for (const c of cs) s.comments[c.id] = c;
    await persist();
    return cs;
  },
  async updateComment(id, patch) {
    const s = await load();
    if (!s.comments[id]) return null;
    s.comments[id] = { ...s.comments[id], ...patch };
    await persist();
    return s.comments[id];
  },
  async deleteComment(id) {
    const s = await load();
    delete s.comments[id];
    await persist();
  },
  async deleteThread(rootId) {
    const s = await load();
    delete s.comments[rootId];
    for (const c of Object.values(s.comments)) if (c.parent_id === rootId) delete s.comments[c.id];
    await persist();
  },

  async listShapes(reviewId) {
    const s = await load();
    return Object.values(s.shapes)
      .filter((x) => x.review_id === reviewId)
      .sort((a, b) => a.z - b.z);
  },
  async getShape(id) {
    return (await load()).shapes[id] ?? null;
  },
  async upsertShape(sh) {
    const s = await load();
    s.shapes[sh.id] = sh;
    await persist();
    return sh;
  },
  async updateShape(id, patch) {
    const s = await load();
    if (!s.shapes[id]) return null;
    s.shapes[id] = { ...s.shapes[id], ...patch, updated_at: new Date().toISOString() };
    await persist();
    return s.shapes[id];
  },
  async deleteShape(id) {
    const s = await load();
    delete s.shapes[id];
    await persist();
  },
  async deleteShapes(reviewId, viewport) {
    const s = await load();
    for (const sh of Object.values(s.shapes)) {
      if (sh.review_id === reviewId && (viewport === null || sh.viewport_width === viewport)) {
        delete s.shapes[sh.id];
      }
    }
    await persist();
  },

  /* copy edits */
  async listTextEdits(reviewId) {
    const s = await load();
    return Object.values(s.textEdits)
      .filter((e) => e.review_id === reviewId)
      .sort(byCreated);
  },
  async getTextEdit(id) {
    return (await load()).textEdits[id] ?? null;
  },
  async getTextEditBySelector(reviewId, selector) {
    const s = await load();
    return Object.values(s.textEdits).find((e) => e.review_id === reviewId && e.selector === selector) ?? null;
  },
  async upsertTextEdit(e) {
    const s = await load();
    putTextEdit(s, e);
    await persist();
    return e;
  },
  async updateTextEdit(id, patch) {
    const s = await load();
    if (!s.textEdits[id]) return null;
    s.textEdits[id] = { ...s.textEdits[id], ...patch, id, updated_at: patch.updated_at ?? new Date().toISOString() };
    await persist();
    return s.textEdits[id];
  },
  async deleteTextEdit(id) {
    const s = await load();
    delete s.textEdits[id];
    await persist();
  },
  async deleteTextEdits(reviewId) {
    const s = await load();
    const gone = Object.values(s.textEdits).filter((e) => e.review_id === reviewId).sort(byCreated);
    for (const e of gone) delete s.textEdits[e.id];
    await persist();
    return gone;
  },
  async insertTextEdits(rows) {
    const s = await load();
    for (const e of rows) putTextEdit(s, e);
    await persist();
    return rows;
  },

  async putSnapshot(p, html) {
    await fs.mkdir(SNAP_DIR, { recursive: true });
    await fs.writeFile(path.join(SNAP_DIR, p.replace(/[^a-z0-9_.-]/gi, "_")), html, "utf8");
  },
  async getSnapshot(p) {
    try {
      return await fs.readFile(path.join(SNAP_DIR, p.replace(/[^a-z0-9_.-]/gi, "_")), "utf8");
    } catch {
      return null;
    }
  },

  /* site sessions */
  async getSiteCookies(userId, site) {
    return (await load()).siteSessions[`${userId}/${site}`] ?? null;
  },
  async putSiteCookies(userId, site, cookies) {
    const s = await load();
    s.siteSessions[`${userId}/${site}`] = { cookies, updated_at: new Date().toISOString() };
    await persist();
  },
  async deleteSiteCookies(userId, site) {
    const s = await load();
    delete s.siteSessions[`${userId}/${site}`];
    await persist();
  },
  async listSiteSessions(userId) {
    const s = await load();
    const out: SiteSession[] = [];
    for (const [key, v] of Object.entries(s.siteSessions)) {
      if (key.startsWith(`${userId}/`)) out.push({ site: key.slice(userId.length + 1), updated_at: v.updated_at });
    }
    return out.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  },

  async getReads(userId, reviewId) {
    const s = await load();
    return s.reads[`${userId}/${reviewId}`] ?? {};
  },
  async putReads(userId, reviewId, reads) {
    const s = await load();
    s.reads[`${userId}/${reviewId}`] = reads;
    await persist();
  },

  async putThumbnail(reviewId, bytes) {
    await fs.mkdir(THUMB_DIR, { recursive: true });
    await fs.writeFile(path.join(THUMB_DIR, reviewId.replace(/[^a-z0-9_-]/gi, "_") + ".jpg"), bytes);
    // served by /api/thumbnail/[id] (local development only)
    return `/api/thumbnail/${reviewId}?v=${Date.now()}`;
  },
  async getThumbnail(reviewId) {
    try {
      const bytes = await fs.readFile(path.join(THUMB_DIR, reviewId.replace(/[^a-z0-9_-]/gi, "_") + ".jpg"));
      return { bytes: new Uint8Array(bytes), contentType: "image/jpeg" };
    } catch {
      return null;
    }
  },

  async putPublicFile(p, bytes) {
    const full = path.join(FILES_DIR, "public", safeFile(p));
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, bytes);
    return `/api/files/public/${safeFile(p)}`;
  },
  async createPublicUpload(p, contentType) {
    // development only: the app itself receives the PUT (see /api/files/upload)
    return { uploadUrl: `/api/files/upload/${safeFile(p)}`, headers: { "content-type": contentType }, url: `/api/files/public/${safeFile(p)}` };
  },
  async putPrivateFile(p, bytes) {
    const full = path.join(FILES_DIR, "private", safeFile(p));
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, bytes);
  },
  async privateFileUrl(p) {
    return `/api/files/private/${safeFile(p)}`;
  },
  async getFile(kind, p) {
    try {
      const bytes = await fs.readFile(path.join(FILES_DIR, kind, safeFile(p)));
      return { bytes: new Uint8Array(bytes), contentType: typeOf(p) };
    } catch {
      return null;
    }
  },
};

/**
 * Every call runs alone: a read-modify-write on the JSON file from two
 * concurrent requests (e.g. a preview capture finishing while a review is
 * being created) would otherwise drop one of the writes.
 */
let queue: Promise<unknown> = Promise.resolve();
const LOCK = path.join(DIR, "redline.lock");
/** Cross-instance lock (Next may load this module more than once): an exclusive lock file. */
async function withFileLock<T>(fn: () => Promise<T>): Promise<T> {
  await fs.mkdir(DIR, { recursive: true });
  const started = Date.now();
  for (;;) {
    try {
      const h = await fs.open(LOCK, "wx");
      await h.close();
      break;
    } catch {
      if (Date.now() - started > 5000) {
        // a crashed process left the lock behind
        await fs.unlink(LOCK).catch(() => {});
      } else await new Promise((r) => setTimeout(r, 8));
    }
  }
  try {
    return await fn();
  } finally {
    await fs.unlink(LOCK).catch(() => {});
  }
}
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(() => withFileLock(fn), () => withFileLock(fn));
  queue = run.catch(() => {});
  return run;
}
export const localDb: DbAdapter = new Proxy(impl, {
  get(target, prop, receiver) {
    const v = Reflect.get(target, prop, receiver);
    if (typeof v !== "function") return v;
    return (...args: unknown[]) => serialized(() => (v as (...a: unknown[]) => Promise<unknown>).apply(target, args));
  },
}) as DbAdapter;
