import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { MergeConflict, type DbAdapter } from "./adapter";
import type { AdminUserRow, AuditEntry, Comment, CopyLog, Folder, GrantCode, MergeMoved, OpenThreadCount, PageEvent, PageKeyRow, PageMerge, Profile, Project, ProjectInvite, ProjectMember, Refiled, Review, Role, Shape, SiteSession, StoredSiteCookies, Subscription, TextEdit, UserSettings } from "@/lib/types";
import { isDevComment } from "@/lib/figma/dev";
import { FolderWriteError, INSIDE_ITSELF, buildTree, moveRefusal, nextPosition, reparentPlan } from "@/lib/folders";
import { laterReads, mergePlan, readsOf } from "@/lib/pages/merge-plan";
import { newId, newKey, newSlug } from "@/lib/util";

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
  pageKeys: Record<string, PageKeyRow>; // key: project_id/page_key
  pageEvents: PageEvent[];
  merges: Record<string, PageMerge>;
}
const RANK: Record<Role, number> = { view: 0, edit: 1, admin: 2 };
const empty = (): Store => ({ reviews: {}, comments: {}, shapes: {}, textEdits: {}, profiles: {}, projects: {}, folders: {}, members: {}, invites: {}, reads: {}, siteSessions: {}, settings: {}, subscriptions: {}, figmaRuns: [], admins: {}, grantCodes: {}, grantRedemptions: [], audit: [], pageKeys: {}, pageEvents: [], merges: {} });
/** folder order: manual position first, then age */
const byPosition = (a: Folder, b: Folder) => a.position - b.position || a.created_at.localeCompare(b.created_at);

const projectTree = (s: Store, projectId: string) => buildTree(Object.values(s.folders).filter((f) => f.project_id === projectId));
/**
 * A page and everything hanging off it — the one way a page is deleted, alone
 * or with a folder's contents. Its address claims go with it; its saved
 * states stay and become separate pages (Postgres's `on delete set null`).
 */
function dropReview(s: Store, id: string) {
  delete s.reviews[id];
  for (const c of Object.values(s.comments)) if (c.review_id === id) delete s.comments[c.id];
  for (const sh of Object.values(s.shapes)) if (sh.review_id === id) delete s.shapes[sh.id];
  for (const e of Object.values(s.textEdits)) if (e.review_id === id) delete s.textEdits[e.id];
  for (const [k, row] of Object.entries(s.pageKeys)) if (row.review_id === id) delete s.pageKeys[k];
  for (const r of Object.values(s.reviews)) {
    if (r.parent_review_id === id) r.parent_review_id = null;
    // a page merged into this one stays in "Moved away", pointing nowhere (`on delete set null`)
    if (r.merged_into === id) r.merged_into = null;
  }
}
/** A folder is gone: pages Auto pages had filed there no longer remember it (`on delete set null`). */
function forgetAutoFolders(s: Store, gone: ReadonlySet<string>) {
  for (const r of Object.values(s.reviews)) if (r.auto_folder_id && gone.has(r.auto_folder_id)) r.auto_folder_id = null;
}
/** A folder deleted around a page moves it: it is no longer where Auto pages put it. */
function movePage(r: Review, folderId: string | null) {
  r.folder_id = folderId;
  if (r.auto_placed) r.auto_placed = false;
}
/** The folder of the project that holds `autoKey`, if any. */
const autoFolder = (s: Store, projectId: string, autoKey: string) => Object.values(s.folders).find((f) => f.project_id === projectId && f.auto_key === autoKey) ?? null;

const byCreated = (a: { created_at: string }, b: { created_at: string }) => a.created_at.localeCompare(b.created_at);

/**
 * Where a row written for a merged (archived) page lands: the page it was
 * merged into, following later merges — what migration 012's trigger
 * `redline_follow_merge` does on Supabase, for a write that started just
 * before its page was merged away. A reply always goes with its thread; a
 * copy edit whose block the target already has stays put.
 */
function landing(s: Store, reviewId: string): string {
  let id = reviewId;
  for (let hop = 0; hop < 5; hop++) {
    const r = s.reviews[id];
    if (!r?.archived_at || !r.merged_into || !s.reviews[r.merged_into]) break;
    id = r.merged_into;
  }
  return id;
}
function landComment(s: Store, c: Comment): Comment {
  const root = c.parent_id ? s.comments[c.parent_id] : undefined;
  const to = root ? root.review_id : landing(s, c.review_id);
  return to === c.review_id ? c : { ...c, review_id: to };
}
function landTextEdit(s: Store, e: TextEdit): TextEdit {
  const to = landing(s, e.review_id);
  if (to === e.review_id || Object.values(s.textEdits).some((x) => x.review_id === to && x.selector === e.selector && x.id !== e.id)) return e;
  return { ...e, review_id: to };
}
/** The key of a read-state row, `user/review`. */
const readKey = (userId: string, reviewId: string) => `${userId}/${reviewId}`;
function readers(s: Store, reviewId: string): string[] {
  const out: string[] = [];
  for (const k of Object.keys(s.reads)) {
    const at = k.indexOf("/");
    if (k.slice(at + 1) === reviewId) out.push(k.slice(0, at));
  }
  return out;
}
/**
 * Carries `threads`' read marks of each reader from one page to another, the
 * later mark winning; with `take` they leave the first page (undo: the
 * threads went back). Returns who had any.
 */
function carryReads(s: Store, from: string, to: string, threads: ReadonlySet<string>, take = false): string[] {
  const who: string[] = [];
  for (const uid of readers(s, from)) {
    const all = s.reads[readKey(uid, from)];
    const marks = readsOf(all, threads);
    if (!Object.keys(marks).length) continue;
    if (take) s.reads[readKey(uid, from)] = Object.fromEntries(Object.entries(all).filter(([k]) => !threads.has(k)));
    s.reads[readKey(uid, to)] = laterReads(s.reads[readKey(uid, to)] ?? {}, marks);
    who.push(uid);
  }
  return who;
}
/**
 * A row's fingerprint, without where it is (migration 013's `redline_sig`):
 * any later change to a copy — an edit, a resolve, a reaction, a moved pin or
 * drawing — gives another one, so "Remove copies" can tell a copy nobody
 * touched from one somebody worked on.
 */
function sig(row: object): string {
  const { review_id: _where, ...rest } = row as Record<string, unknown>;
  void _where;
  const stable = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(stable) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable((v as Record<string, unknown>)[k])])) : v;
  return createHash("md5").update(JSON.stringify(stable(rest))).digest("hex");
}
type CopiedRows = Pick<CopyLog, "comments" | "roots" | "shapes" | "text_edits" | "conflicts">;
/**
 * Copies of one page's markup on another (`redline_copy_rows`): threads with
 * their replies (developer threads only with `includeDev`), drawings and copy
 * edits, with new ids and everything else as it was. The target's own edit of
 * a text block wins; the source's is listed as a conflict. Read marks are not
 * copied. The source is only read.
 */
function copyRows(s: Store, from: string, to: string, includeDev: boolean): CopiedRows {
  const on = <T extends { review_id: string }>(rows: Record<string, T>, id: string) => Object.values(rows).filter((x) => x.review_id === id);
  const plan = mergePlan({ comments: on(s.comments, from), shapes: on(s.shapes, from), textEdits: on(s.textEdits, from) }, on(s.textEdits, to), includeDev);
  const out: CopiedRows = { comments: [], roots: [], shapes: [], text_edits: [], conflicts: plan.conflicts.map((e) => e.id) };
  const ids = new Map<string, string>();
  // threads first, then their replies, so each reply finds its copied thread
  const rows = plan.comments.map((id) => s.comments[id]).sort((a, b) => Number(a.parent_id !== null) - Number(b.parent_id !== null) || byCreated(a, b) || a.id.localeCompare(b.id));
  for (const c of rows) {
    const copy: Comment = { ...structuredClone(c), id: newId(), review_id: to, parent_id: c.parent_id ? (ids.get(c.parent_id) ?? null) : null };
    ids.set(c.id, copy.id);
    s.comments[copy.id] = copy;
    out.comments.push({ id: copy.id, from: c.id, sig: sig(copy) });
    if (!copy.parent_id) out.roots.push(copy.id);
  }
  for (const id of plan.shapes.map((x) => s.shapes[x]).sort((a, b) => a.z - b.z || a.id.localeCompare(b.id)).map((x) => x.id)) {
    const copy: Shape = { ...structuredClone(s.shapes[id]), id: newId(), review_id: to };
    s.shapes[copy.id] = copy;
    out.shapes.push({ id: copy.id, from: id, sig: sig(copy) });
  }
  for (const id of plan.textEdits) {
    const copy: TextEdit = { ...structuredClone(s.textEdits[id]), id: newId(), review_id: to };
    s.textEdits[copy.id] = copy;
    out.text_edits.push({ id: copy.id, from: id, sig: sig(copy) });
  }
  return out;
}
/**
 * Undoes how a copy or move filed its page (`redline_unfile`): folders it
 * made go, deepest first, when they are empty; a section page it moved into
 * one of its folders goes back where it was while it still sits there and
 * that folder holds nothing else (otherwise it stays with its section).
 */
function unfile(s: Store, projectId: string, folders: readonly string[], refiled: readonly Refiled[], actorId: string, mergeId: string, now: string) {
  const made = new Set(folders);
  const order = [...[...folders].reverse(), ...new Set(refiled.map((x) => x.to).filter((f) => !made.has(f)))];
  const here = (id: string | null) => (id && s.folders[id]?.project_id === projectId ? id : null);
  for (const fid of order) {
    if (!s.folders[fid]) continue;
    const back = refiled.filter((x) => x.to === fid && s.reviews[x.id]?.project_id === projectId && s.reviews[x.id].folder_id === fid && (s.reviews[x.id].auto_folder_id ?? null) === fid);
    const ids = new Set(back.map((x) => x.id));
    if (Object.values(s.reviews).some((r) => r.folder_id === fid && !ids.has(r.id)) || Object.values(s.folders).some((f) => f.parent_id === fid)) continue;
    for (const x of back) {
      const r = s.reviews[x.id];
      r.folder_id = here(x.from);
      r.auto_folder_id = here(x.auto_from);
      r.auto_placed = x.auto_placed;
      r.updated_at = now;
      s.pageEvents.push({ id: s.pageEvents.length + 1, project_id: projectId, review_id: r.id, action: "page.file", actor_id: actorId, details: { from: fid, to: x.from, undo: mergeId }, at: now });
    }
    if (made.has(fid)) {
      delete s.folders[fid];
      forgetAutoFolders(s, new Set([fid]));
    }
  }
}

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
    for (const [k, row] of Object.entries(s.pageKeys)) if (row.project_id === id) delete s.pageKeys[k];
    s.pageEvents = s.pageEvents.filter((e) => e.project_id !== id);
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
          .filter((r) => r.project_id === m.project_id && r.kind !== "state" && !r.archived_at)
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
  async listReviews(projectId, opts) {
    const s = await load();
    return Object.values(s.reviews)
      .filter((r) => r.project_id === projectId && (opts?.archived || !r.archived_at))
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
    const taken = f.auto_key ? autoFolder(s, f.project_id, f.auto_key) : null;
    if (taken) return taken;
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
    for (const r of Object.values(s.reviews)) if (r.folder_id === id) movePage(r, plan.parent);
    forgetAutoFolders(s, new Set([id]));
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
    for (const r of Object.values(s.reviews)) if (r.folder_id && inside.has(r.folder_id)) movePage(r, scope.parent);
    for (const f of Object.values(s.folders)) if (!inside.has(f.id) && f.parent_id && inside.has(f.parent_id)) f.parent_id = scope.parent;
    let folders = 0;
    for (const level of scope.levels) {
      for (const fid of level) {
        if (!s.folders[fid]) continue;
        delete s.folders[fid];
        folders++;
      }
    }
    forgetAutoFolders(s, inside);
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

  /* Auto pages: this store always has everything migration 012 adds */
  async pagesSupport() {
    return { auto: true, states: true, merge: true, copy: true };
  },
  async listPageKeys(projectId) {
    return Object.values((await load()).pageKeys).filter((k) => k.project_id === projectId);
  },
  async getPageKey(projectId, key) {
    return (await load()).pageKeys[`${projectId}/${key}`] ?? null;
  },
  /** Every call runs alone (see the proxy below), so look-then-insert is the primary key's guarantee. */
  async claimPageKey(row) {
    const s = await load();
    const k = `${row.project_id}/${row.page_key}`;
    if (s.pageKeys[k]) return s.pageKeys[k];
    if (!s.reviews[row.review_id]) throw new Error("No such page to claim the address for.");
    s.pageKeys[k] = row;
    await persist();
    return row;
  },
  async releasePageKeys(projectId, reviewId, key) {
    const s = await load();
    for (const [k, row] of Object.entries(s.pageKeys)) if (row.project_id === projectId && row.review_id === reviewId && (key === undefined || row.page_key === key)) delete s.pageKeys[k];
    await persist();
  },
  async setFolderAutoKey(projectId, folderId, autoKey) {
    const s = await load();
    const taken = autoFolder(s, projectId, autoKey);
    if (taken) return taken;
    const f = s.folders[folderId];
    if (!f || f.project_id !== projectId || f.auto_key) return null;
    f.auto_key = autoKey;
    await persist();
    return f;
  },
  async setReviewParent(id, parent, kind, expect) {
    const s = await load();
    const r = s.reviews[id];
    if (!r) return null;
    if (expect && ((r.kind ?? null) !== expect.kind || (r.parent_review_id ?? null) !== expect.parent)) return null;
    r.parent_review_id = parent;
    r.kind = kind;
    await persist();
    return r;
  },
  async discardEmptyReview(id) {
    const s = await load();
    const busy =
      Object.values(s.comments).some((c) => c.review_id === id) ||
      Object.values(s.shapes).some((x) => x.review_id === id) ||
      Object.values(s.textEdits).some((e) => e.review_id === id) ||
      Object.keys(s.reads).some((k) => k.endsWith(`/${id}`));
    if (busy || !s.reviews[id]) return false;
    dropReview(s, id);
    await persist();
    return true;
  },
  async appendPageEvent(e) {
    const s = await load();
    s.pageEvents.push({ ...e, id: s.pageEvents.length + 1 });
    await persist();
  },
  async listPageEvents(projectId, reviewIds) {
    const s = await load();
    const only = reviewIds && new Set(reviewIds);
    return s.pageEvents.filter((e) => e.project_id === projectId && (!only || only.has(e.review_id))).sort((a, b) => a.at.localeCompare(b.at));
  },
  /** Every call runs alone (see the proxy below): the whole merge is one step, like the SQL function's transaction. */
  async mergePages(req) {
    const s = await load();
    if (req.source === req.target) throw new MergeConflict("same");
    const src = s.reviews[req.source];
    const tgt = s.reviews[req.target];
    if (!src || !tgt || !src.project_id || !tgt.project_id) throw new MergeConflict("missing");
    if (src.archived_at || tgt.archived_at) throw new MergeConflict("archived");
    if (src.kind === "state" || tgt.kind === "state") throw new MergeConflict("state");
    const on = <T extends { review_id: string }>(rows: Record<string, T>, id: string) => Object.values(rows).filter((x) => x.review_id === id);
    const plan = mergePlan({ comments: on(s.comments, src.id), shapes: on(s.shapes, src.id), textEdits: on(s.textEdits, src.id) }, on(s.textEdits, tgt.id), req.includeDev);
    const now = new Date().toISOString();
    for (const id of plan.comments) s.comments[id].review_id = tgt.id;
    for (const id of plan.shapes) s.shapes[id].review_id = tgt.id;
    for (const id of plan.textEdits) s.textEdits[id].review_id = tgt.id;
    // saved states go with their page; across projects they take the target's project and folder
    const cross = src.project_id !== tgt.project_id;
    const states: MergeMoved["states"] = [];
    for (const r of Object.values(s.reviews)) {
      if (r.parent_review_id !== src.id || r.kind !== "state") continue;
      states.push({ id: r.id, project_id: r.project_id, folder_id: r.folder_id ?? null });
      r.parent_review_id = tgt.id;
      if (cross) {
        r.project_id = tgt.project_id;
        r.folder_id = tgt.folder_id ?? null;
      }
    }
    // the source's addresses now open the target: its claims in the target's project point there, others go
    const keys: MergeMoved["keys"] = [];
    const dropped: MergeMoved["keys_dropped"] = [];
    for (const [k, row] of Object.entries(s.pageKeys)) {
      if (row.review_id !== src.id) continue;
      if (row.project_id === tgt.project_id) {
        keys.push({ project_id: row.project_id, page_key: row.page_key, kind: row.kind });
        s.pageKeys[k] = { ...row, review_id: tgt.id, kind: row.page_key === req.targetKey ? "primary" : "alias" };
      } else {
        dropped.push({ project_id: row.project_id, page_key: row.page_key, kind: row.kind });
        delete s.pageKeys[k];
      }
    }
    const added: MergeMoved["keys_added"] = [];
    if (req.sourceKey && !s.pageKeys[`${tgt.project_id}/${req.sourceKey}`]) {
      s.pageKeys[`${tgt.project_id}/${req.sourceKey}`] = { project_id: tgt.project_id, page_key: req.sourceKey, review_id: tgt.id, kind: req.sourceKey === req.targetKey ? "primary" : "alias", created_at: now };
      added.push({ project_id: tgt.project_id, page_key: req.sourceKey });
    }
    const reads = carryReads(s, src.id, tgt.id, new Set(plan.roots));
    src.archived_at = now;
    src.merged_into = tgt.id;
    tgt.updated_at = now;
    for (const pid of new Set([src.project_id, tgt.project_id])) if (s.projects[pid]) s.projects[pid].updated_at = now;
    const moved: MergeMoved = { comments: plan.comments, roots: plan.roots, shapes: plan.shapes, text_edits: plan.textEdits, conflicts: plan.conflicts.map((e) => e.id), states, keys, keys_dropped: dropped, keys_added: added, reads, include_dev: req.includeDev };
    const merge: PageMerge = { id: req.id, source_id: src.id, target_id: tgt.id, source_project: src.project_id, target_project: tgt.project_id, actor_id: req.actorId, moved, created_at: now, undone_at: null, undone_by: null, undone: null };
    s.merges[merge.id] = merge;
    const counts = { comments: plan.comments.length, shapes: plan.shapes.length, text_edits: plan.textEdits.length, conflicts: plan.conflicts.length, states: states.length };
    s.pageEvents.push({ id: s.pageEvents.length + 1, project_id: src.project_id, review_id: src.id, action: "page.merge", actor_id: req.actorId, details: { merge: merge.id, into: tgt.id, into_project: tgt.project_id, ...counts }, at: now });
    if (cross) s.pageEvents.push({ id: s.pageEvents.length + 1, project_id: tgt.project_id, review_id: tgt.id, action: "page.merge", actor_id: req.actorId, details: { merge: merge.id, from: src.id, from_project: src.project_id, ...counts }, at: now });
    await persist();
    return merge;
  },
  async unmergePages(mergeId, actorId) {
    const s = await load();
    const m = s.merges[mergeId];
    if (!m) throw new MergeConflict("missing");
    if (m.undone_at) throw new MergeConflict("undone");
    const src = s.reviews[m.source_id];
    if (!src) throw new MergeConflict("missing");
    if (!src.archived_at || (src.merged_into && src.merged_into !== m.target_id)) throw new MergeConflict("not-archived");
    // a target deleted since took what was on it along; the source still comes back
    const tgt = s.reviews[m.target_id] ?? null;
    if (tgt?.archived_at) throw new MergeConflict("target-archived");
    const now = new Date().toISOString();
    src.archived_at = null;
    src.merged_into = null;
    const back = { comments: [] as string[], shapes: [] as string[], text_edits: [] as string[], states: [] as string[] };
    if (tgt) {
      const moved = new Set(m.moved.comments);
      const roots = new Set(m.moved.roots);
      for (const c of Object.values(s.comments)) {
        if (c.review_id !== tgt.id || !(moved.has(c.id) || (c.parent_id && roots.has(c.parent_id)))) continue;
        c.review_id = src.id;
        back.comments.push(c.id);
      }
      for (const id of m.moved.shapes) {
        if (s.shapes[id]?.review_id !== tgt.id) continue;
        s.shapes[id].review_id = src.id;
        back.shapes.push(id);
      }
      for (const id of m.moved.text_edits) {
        const e = s.textEdits[id];
        if (e?.review_id !== tgt.id || Object.values(s.textEdits).some((x) => x.review_id === src.id && x.selector === e.selector)) continue;
        e.review_id = src.id;
        back.text_edits.push(id);
      }
      const cross = m.source_project !== m.target_project;
      for (const st of m.moved.states) {
        const r = s.reviews[st.id];
        if (!r || r.parent_review_id !== tgt.id || r.kind !== "state") continue;
        r.parent_review_id = src.id;
        if (cross) {
          r.project_id = st.project_id;
          r.folder_id = st.folder_id && s.folders[st.folder_id]?.project_id === st.project_id ? st.folder_id : null;
        }
        back.states.push(r.id);
      }
      for (const k of m.moved.keys_added) {
        const at = `${k.project_id}/${k.page_key}`;
        if (s.pageKeys[at]?.review_id === tgt.id) delete s.pageKeys[at];
      }
      for (const k of m.moved.keys) {
        const at = `${k.project_id}/${k.page_key}`;
        if (s.pageKeys[at]?.review_id === tgt.id) s.pageKeys[at] = { ...s.pageKeys[at], review_id: src.id, kind: k.kind };
      }
      carryReads(s, tgt.id, src.id, new Set(back.comments), true);
      tgt.updated_at = now;
    }
    for (const k of m.moved.keys_dropped) {
      const at = `${k.project_id}/${k.page_key}`;
      if (!s.pageKeys[at]) s.pageKeys[at] = { project_id: k.project_id, page_key: k.page_key, review_id: src.id, kind: k.kind, created_at: now };
    }
    m.undone_at = now;
    m.undone_by = actorId;
    m.undone = back;
    for (const pid of new Set([m.source_project, m.target_project])) if (s.projects[pid]) s.projects[pid].updated_at = now;
    const counts = { comments: back.comments.length, shapes: back.shapes.length, text_edits: back.text_edits.length, states: back.states.length };
    s.pageEvents.push({ id: s.pageEvents.length + 1, project_id: m.source_project, review_id: src.id, action: "page.unmerge", actor_id: actorId, details: { merge: m.id, from: m.target_id, ...counts }, at: now });
    if (m.source_project !== m.target_project && s.projects[m.target_project]) s.pageEvents.push({ id: s.pageEvents.length + 1, project_id: m.target_project, review_id: m.target_id, action: "page.unmerge", actor_id: actorId, details: { merge: m.id, to: src.id, to_project: m.source_project, ...counts }, at: now });
    await persist();
    return m;
  },
  /** One step, like `redline_copy_markup`: the source is only read. */
  async copyMarkup(req) {
    const s = await load();
    if (req.source === req.target) throw new MergeConflict("same");
    const src = s.reviews[req.source];
    const tgt = req.newPage ?? s.reviews[req.target];
    if (!src || !tgt || !src.project_id || !tgt.project_id) throw new MergeConflict("missing");
    if (src.archived_at || tgt.archived_at) throw new MergeConflict("archived");
    if (src.kind === "state" || tgt.kind === "state") throw new MergeConflict("state");
    const now = new Date().toISOString();
    const keys: CopyLog["keys_added"] = [];
    if (req.newPage) {
      // the address is claimed first: someone put a page there a moment ago — nothing happens here (`busy`)
      if (req.targetKey) {
        if (s.pageKeys[`${tgt.project_id}/${req.targetKey}`]) throw new MergeConflict("busy");
        s.pageKeys[`${tgt.project_id}/${req.targetKey}`] = { project_id: tgt.project_id, page_key: req.targetKey, review_id: tgt.id, kind: "primary", created_at: now };
        keys.push({ project_id: tgt.project_id, page_key: req.targetKey });
      }
      s.reviews[tgt.id] = tgt;
    }
    const rows = copyRows(s, src.id, tgt.id, req.includeDev);
    const states: CopyLog["states"] = [];
    if (req.includeStates) {
      for (const st of Object.values(s.reviews).filter((r) => r.parent_review_id === src.id && r.kind === "state" && !r.archived_at).sort(byCreated)) {
        // the copy shows the same snapshot file: stored files are never deleted (not even with their page)
        const copy: Review = { ...st, id: newSlug(), parent_review_id: tgt.id, project_id: tgt.project_id, folder_id: tgt.folder_id ?? null, thumbnail_url: null, thumbnail_at: null, auto_created: false, auto_folder_id: null, auto_placed: false, updated_at: now };
        s.reviews[copy.id] = copy;
        states.push({ id: copy.id, from: st.id });
        const part = copyRows(s, st.id, copy.id, req.includeDev);
        rows.comments.push(...part.comments);
        rows.roots.push(...part.roots);
        rows.shapes.push(...part.shapes);
        rows.text_edits.push(...part.text_edits);
      }
    }
    const at = `${tgt.project_id}/${req.sourceKey}`;
    if (!req.newPage && req.sourceKey && req.sourceKey === req.targetKey && !s.pageKeys[at]) {
      s.pageKeys[at] = { project_id: tgt.project_id, page_key: req.sourceKey, review_id: tgt.id, kind: "primary", created_at: now };
      keys.push({ project_id: tgt.project_id, page_key: req.sourceKey });
    }
    tgt.updated_at = now;
    if (s.projects[tgt.project_id]) s.projects[tgt.project_id].updated_at = now;
    const copied: CopyLog = { ...rows, states, page_created: Boolean(req.newPage), folders_created: req.filing.folders, refiled: req.filing.refiled, keys_added: keys, include_dev: req.includeDev };
    const merge: PageMerge = { id: req.id, source_id: src.id, target_id: tgt.id, source_project: src.project_id, target_project: tgt.project_id, actor_id: req.actorId, moved: {} as PageMerge["moved"], mode: "copy", copied, created_at: now, undone_at: null, undone_by: null, undone: null };
    s.merges[merge.id] = merge;
    s.pageEvents.push({ id: s.pageEvents.length + 1, project_id: tgt.project_id, review_id: tgt.id, action: "page.copy", actor_id: req.actorId, details: { merge: merge.id, from: src.id, from_project: src.project_id, comments: rows.comments.length, shapes: rows.shapes.length, text_edits: rows.text_edits.length, states: states.length, page_created: Boolean(req.newPage) }, at: now });
    await persist();
    return merge;
  },
  /**
   * "Remove copies" (`redline_uncopy_markup`): the one place markup is deleted
   * without a person deleting it, and it is only ever the logged copies, only
   * while nobody has touched any of them.
   */
  async uncopyMarkup(mergeId, actorId) {
    const s = await load();
    const m = s.merges[mergeId];
    if (!m || m.mode !== "copy" || !m.copied) throw new MergeConflict("missing");
    if (m.undone_at) throw new MergeConflict("undone");
    const tgt = s.reviews[m.target_id] ?? null;
    if (tgt?.archived_at) throw new MergeConflict("target-archived");
    const c = m.copied;
    const ids = new Set(c.comments.map((x) => x.id));
    const shapeIds = new Set(c.shapes.map((x) => x.id));
    const editIds = new Set(c.text_edits.map((x) => x.id));
    const stateIds = new Set(c.states.map((x) => x.id));
    const roots = new Set(c.roots);
    const changed = <T extends object>(log: { id: string; sig: string }[], rows: Record<string, T>) => log.filter((x) => rows[x.id] && sig(rows[x.id]) !== x.sig).length;
    const replied = new Set(Object.values(s.comments).filter((x) => x.parent_id && roots.has(x.parent_id) && !ids.has(x.id)).map((x) => x.parent_id)).size;
    const added =
      Object.values(s.comments).filter((x) => stateIds.has(x.review_id) && !ids.has(x.id)).length +
      Object.values(s.shapes).filter((x) => stateIds.has(x.review_id) && !shapeIds.has(x.id)).length +
      Object.values(s.textEdits).filter((x) => stateIds.has(x.review_id) && !editIds.has(x.id)).length +
      Object.values(s.reviews).filter((x) => x.parent_review_id && stateIds.has(x.parent_review_id)).length;
    const counts = { replied, comments: changed(c.comments, s.comments), drawings: changed(c.shapes, s.shapes), copy: changed(c.text_edits, s.textEdits), states: added };
    if (Object.values(counts).some((n) => n > 0)) throw new MergeConflict("changed", Object.entries(counts).map(([k, n]) => `${k}=${n}`).join(","));
    // only copies from here on: the logged ids this copy made, unchanged since
    for (const id of ids) delete s.comments[id];
    for (const id of shapeIds) delete s.shapes[id];
    for (const id of editIds) delete s.textEdits[id];
    const on = (id: string) => Object.values(s.comments).some((x) => x.review_id === id) || Object.values(s.shapes).some((x) => x.review_id === id) || Object.values(s.textEdits).some((x) => x.review_id === id);
    for (const id of stateIds) if (s.reviews[id]?.kind === "state" && !on(id)) dropReview(s, id);
    for (const k of c.keys_added) {
      const at = `${k.project_id}/${k.page_key}`;
      if (s.pageKeys[at]?.review_id === m.target_id) delete s.pageKeys[at];
    }
    let pageRemoved = false;
    if (c.page_created && tgt && !on(tgt.id) && !Object.values(s.reviews).some((r) => r.parent_review_id === tgt.id || r.merged_into === tgt.id) && !Object.values(s.merges).some((x) => x.target_id === tgt.id && x.id !== m.id && !x.undone_at)) {
      dropReview(s, tgt.id);
      pageRemoved = true;
    }
    const now = new Date().toISOString();
    unfile(s, m.target_project, c.folders_created, c.refiled ?? [], actorId, m.id, now);
    if (tgt && !pageRemoved) tgt.updated_at = now;
    if (s.projects[m.target_project]) s.projects[m.target_project].updated_at = now;
    m.undone_at = now;
    m.undone_by = actorId;
    m.undone = { comments: [...ids], shapes: [...shapeIds], text_edits: [...editIds], states: [...stateIds], page_removed: pageRemoved };
    if (s.projects[m.target_project]) s.pageEvents.push({ id: s.pageEvents.length + 1, project_id: m.target_project, review_id: m.target_id, action: "page.uncopy", actor_id: actorId, details: { merge: m.id, from: m.source_id, comments: ids.size, page_removed: pageRemoved }, at: now });
    await persist();
    return m;
  },
  /** One step, like `redline_relocate_page`: the page's own row moves, so everything on it goes along. */
  async relocatePage(req) {
    const s = await load();
    const r = s.reviews[req.page];
    if (!r || !r.project_id) throw new MergeConflict("missing");
    if (r.archived_at) throw new MergeConflict("archived");
    if (r.kind === "state") throw new MergeConflict("state");
    if (r.project_id === req.toProject) throw new MergeConflict("same");
    if (req.folderId && s.folders[req.folderId]?.project_id !== req.toProject) throw new MergeConflict("missing");
    // a page there claimed the address a moment ago: one page per address, so nothing happens here
    if (req.pageKey && s.pageKeys[`${req.toProject}/${req.pageKey}`]) throw new MergeConflict("busy");
    const now = new Date().toISOString();
    const from = r.project_id;
    const tabs = Object.values(s.reviews).filter((t) => t.parent_review_id === r.id && t.kind === "state");
    const dropped: PageMerge["moved"]["keys_dropped"] = [];
    for (const [k, row] of Object.entries(s.pageKeys)) {
      if (row.review_id !== r.id) continue;
      dropped.push({ project_id: row.project_id, page_key: row.page_key, kind: row.kind });
      delete s.pageKeys[k];
    }
    const relocate = { folder_id: r.folder_id ?? null, auto_folder_id: r.auto_folder_id ?? null, auto_placed: Boolean(r.auto_placed) };
    r.project_id = req.toProject;
    r.folder_id = req.folderId;
    r.auto_folder_id = req.auto ? req.folderId : null;
    r.auto_placed = req.auto;
    r.updated_at = now;
    const tabLog = tabs.map((t) => ({ id: t.id, folder_id: t.folder_id ?? null }));
    for (const t of tabs) {
      t.project_id = req.toProject;
      t.folder_id = req.folderId;
    }
    const added: PageMerge["moved"]["keys_added"] = [];
    if (req.pageKey) {
      s.pageKeys[`${req.toProject}/${req.pageKey}`] = { project_id: req.toProject, page_key: req.pageKey, review_id: r.id, kind: "primary", created_at: now };
      added.push({ project_id: req.toProject, page_key: req.pageKey });
    }
    for (const pid of [from, req.toProject]) if (s.projects[pid]) s.projects[pid].updated_at = now;
    const moved = { relocate, tabs: tabLog, keys_dropped: dropped, keys_added: added, folders_created: req.filing.folders, refiled: req.filing.refiled } as PageMerge["moved"];
    const merge: PageMerge = { id: req.id, source_id: r.id, target_id: r.id, source_project: from, target_project: req.toProject, actor_id: req.actorId, moved, mode: "move", copied: null, created_at: now, undone_at: null, undone_by: null, undone: null };
    s.merges[merge.id] = merge;
    s.pageEvents.push({ id: s.pageEvents.length + 1, project_id: from, review_id: r.id, action: "page.move", actor_id: req.actorId, details: { merge: merge.id, to_project: req.toProject, tabs: tabs.length }, at: now });
    s.pageEvents.push({ id: s.pageEvents.length + 1, project_id: req.toProject, review_id: r.id, action: "page.move", actor_id: req.actorId, details: { merge: merge.id, from_project: from, tabs: tabs.length }, at: now });
    await persist();
    return merge;
  },
  async unrelocatePage(mergeId, actorId) {
    const s = await load();
    const m = s.merges[mergeId];
    if (!m || m.mode === "copy" || m.source_id !== m.target_id || !m.moved.relocate) throw new MergeConflict("missing");
    if (m.undone_at) throw new MergeConflict("undone");
    const r = s.reviews[m.source_id];
    if (!r || !s.projects[m.source_project]) throw new MergeConflict("missing");
    if (r.archived_at) throw new MergeConflict("target-archived");
    if (r.project_id !== m.target_project) throw new MergeConflict("moved-on");
    const now = new Date().toISOString();
    // what people added to it in the other project since the move stays there, on a new page at the address
    const since = m.created_at;
    const threads = new Set(Object.values(s.comments).filter((c) => c.review_id === r.id && !c.parent_id && c.created_at > since).map((c) => c.id));
    const later = {
      comments: Object.values(s.comments).filter((c) => c.review_id === r.id && threads.has(c.parent_id ?? c.id)).map((c) => c.id),
      shapes: Object.values(s.shapes).filter((x) => x.review_id === r.id && x.created_at > since).map((x) => x.id),
      text_edits: Object.values(s.textEdits).filter((x) => x.review_id === r.id && x.created_at > since).map((x) => x.id),
      states: Object.values(s.reviews).filter((x) => x.parent_review_id === r.id && x.kind === "state" && x.created_at > since).map((x) => x.id),
    };
    let stayed: NonNullable<PageMerge["undone"]>["stayed"] = null;
    if (later.comments.length + later.shapes.length + later.text_edits.length + later.states.length) {
      const actor = s.profiles[actorId];
      const page: Review = {
        id: newSlug(), project_id: r.project_id, folder_id: r.folder_id ?? null, url: r.url, title: r.title, mode: r.mode, snapshot_path: r.snapshot_path,
        default_viewport: r.default_viewport, created_by: actor?.name ?? "Anonymous", created_by_id: actorId, owner_key: newKey(), thumbnail_url: null, thumbnail_at: null,
        created_at: now, updated_at: now, kind: "page", parent_review_id: null, auto_created: false, auto_folder_id: r.auto_folder_id ?? null, auto_placed: Boolean(r.auto_placed), archived_at: null, merged_into: null,
      };
      s.reviews[page.id] = page;
      for (const id of later.comments) s.comments[id].review_id = page.id;
      for (const id of later.shapes) s.shapes[id].review_id = page.id;
      for (const id of later.text_edits) s.textEdits[id].review_id = page.id;
      for (const id of later.states) s.reviews[id].parent_review_id = page.id;
      carryReads(s, r.id, page.id, threads, true);
      for (const row of Object.values(s.pageKeys)) if (row.review_id === r.id && row.project_id === m.target_project) row.review_id = page.id;
      stayed = { page: page.id, ...later };
    }
    for (const [k, row] of Object.entries(s.pageKeys)) if (row.review_id === r.id && row.project_id === m.target_project) delete s.pageKeys[k];
    const rel = m.moved.relocate;
    const here = (id: string | null) => (id && s.folders[id]?.project_id === m.source_project ? id : null);
    const back = here(rel.folder_id);
    r.project_id = m.source_project;
    r.folder_id = back;
    r.auto_folder_id = here(rel.auto_folder_id);
    r.auto_placed = rel.auto_placed && back === rel.folder_id;
    r.updated_at = now;
    const tabs: string[] = [];
    for (const t of m.moved.tabs ?? []) {
      const tab = s.reviews[t.id];
      if (!tab || tab.parent_review_id !== r.id || tab.kind !== "state") continue;
      tab.project_id = m.source_project;
      tab.folder_id = here(t.folder_id);
      tabs.push(tab.id);
    }
    for (const k of m.moved.keys_dropped ?? []) {
      const at = `${k.project_id}/${k.page_key}`;
      if (!s.pageKeys[at] && s.projects[k.project_id]) s.pageKeys[at] = { project_id: k.project_id, page_key: k.page_key, review_id: r.id, kind: k.kind, created_at: now };
    }
    unfile(s, m.target_project, m.moved.folders_created ?? [], m.moved.refiled ?? [], actorId, m.id, now);
    for (const pid of [m.source_project, m.target_project]) if (s.projects[pid]) s.projects[pid].updated_at = now;
    m.undone_at = now;
    m.undone_by = actorId;
    m.undone = { comments: [], shapes: [], text_edits: [], states: tabs, folder_id: back, stayed };
    s.pageEvents.push({ id: s.pageEvents.length + 1, project_id: m.source_project, review_id: r.id, action: "page.unmove", actor_id: actorId, details: { merge: m.id, from_project: m.target_project }, at: now });
    if (s.projects[m.target_project]) s.pageEvents.push({ id: s.pageEvents.length + 1, project_id: m.target_project, review_id: r.id, action: "page.unmove", actor_id: actorId, details: { merge: m.id, to_project: m.source_project, stayed_on: stayed?.page ?? null }, at: now });
    await persist();
    return m;
  },
  async listMergesInto(projectId) {
    return Object.values((await load()).merges)
      .filter((m) => m.target_project === projectId && !m.undone_at)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  },
  async listMovesOf(reviewId) {
    return Object.values((await load()).merges)
      .filter((m) => m.source_id === reviewId && m.target_id === reviewId && m.mode !== "copy" && !m.undone_at)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  },
  async getMerge(id) {
    return (await load()).merges[id] ?? null;
  },
  async countMergedPages(projectId) {
    return Object.values((await load()).reviews).filter((r) => r.project_id === projectId && r.archived_at).length;
  },
  async listMerges(projectId) {
    return Object.values((await load()).merges)
      .filter((m) => m.source_project === projectId && !m.undone_at)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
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
    const landed = landComment(s, c);
    s.comments[c.id] = landed;
    await persist();
    return landed;
  },
  async createComments(cs) {
    const s = await load();
    const landed = cs.map((c) => landComment(s, c));
    for (const c of landed) s.comments[c.id] = c;
    await persist();
    return landed;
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
    const to = landing(s, sh.review_id);
    const landed = to === sh.review_id ? sh : { ...sh, review_id: to };
    s.shapes[sh.id] = landed;
    await persist();
    return landed;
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
    const landed = landTextEdit(s, e);
    putTextEdit(s, landed);
    await persist();
    return landed;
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
    const landed = rows.map((e) => landTextEdit(s, e));
    for (const e of landed) putTextEdit(s, e);
    await persist();
    return landed;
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
