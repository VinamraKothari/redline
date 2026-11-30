import type { DbAdapter } from "@/lib/db/adapter";
import { HttpError } from "@/lib/auth/server";
import type { PageEvent, Review } from "@/lib/types";
import { pageKey } from "./key";
import { isLegacyState, isMatchablePage, isState } from "./kind";

/**
 * Saved states as tabs of their page (owner's decision D6). A state is a
 * review row of its own — its comments, drawings and copy edits stay on it —
 * that points at its page with `parent_review_id` and says `kind = 'state'`.
 * Turning a page into a state, or a state into a separate page again,
 * changes those two columns and nothing else, not even its folder, so
 * "Make it a separate page" puts it back exactly where it was. Every change
 * is written to `page_events`.
 */

/**
 * The page a state from before tabs belongs to, among the pages at its
 * address: the one that owns the address, else the only one, else the only
 * live one. Several equally likely pages (two live copies of the address, none
 * of them claimed) are not guessed between — age alone doesn't say which one
 * the state was captured from — and the state stays a separate page.
 */
function parentFor(candidates: readonly Review[], owner: string | undefined): Review | null {
  const owned = owner ? candidates.find((c) => c.id === owner) : undefined;
  if (owned) return owned;
  if (candidates.length === 1) return candidates[0];
  const live = candidates.filter((c) => c.mode === "live");
  return live.length === 1 ? live[0] : null;
}

/**
 * The decisions about one row that stand, oldest first: its `state.*`
 * events, without those a failed change took back. Attach and detach are
 * logged before the row changes; when the change then loses to someone
 * else's, an event of the same action with `details.undone` follows and
 * cancels it, so a change that never happened doesn't count as a decision.
 */
function standing(events: readonly PageEvent[]): PageEvent[] {
  const out: PageEvent[] = [];
  for (const e of events) {
    if (!e.action.startsWith("state.")) continue;
    if (!e.details.undone) out.push(e);
    else {
      const i = out.map((x) => x.action).lastIndexOf(e.action);
      if (i >= 0) out.splice(i, 1);
    }
  }
  return out;
}

/** Each row's standing decisions (see `standing`). */
function decisionsByReview(events: readonly PageEvent[]): Map<string, PageEvent[]> {
  const by = new Map<string, PageEvent[]>();
  for (const e of events) by.set(e.review_id, [...(by.get(e.review_id) ?? []), e]);
  return new Map([...by].map(([id, list]) => [id, standing(list)]));
}

/** A change logged ahead lost to someone else's: say so, so the record matches the row. */
async function undo(d: DbAdapter, e: PageEvent) {
  await d.appendPageEvent({ ...e, details: { undone: "conflict" }, at: new Date().toISOString() });
}

/**
 * Projects whose last adoption pass found nothing (more) to adopt, with the
 * states and pages it looked at: while those are the same, the pass is
 * skipped for a minute instead of asking the database again on every listing.
 */
const settled = new Map<string, { sig: string; at: number }>();
const SETTLED_MS = 60_000;

/**
 * Turns the project's saved states from before tabs (kind null — every row
 * created since migration 012 says what it is) into tabs of their page,
 * wherever that page can be found (D6). Idempotent, so it runs whenever an
 * editor or admin lists the project's pages. A state somebody has made a tab
 * or a separate page by hand, or that was adopted before, is never touched
 * again; an ambiguous one is adopted once one of its pages owns the address.
 * Returns `reviews` with the adopted rows updated.
 */
export async function adoptLegacyStates(d: DbAdapter, projectId: string, reviews: Review[], actorId: string | null): Promise<Review[]> {
  const legacy = reviews.filter((r) => r.project_id === projectId && !r.archived_at && !r.parent_review_id && isLegacyState(r));
  if (!legacy.length || !(await d.pagesSupport()).states) return reviews;
  const pages = new Map<string, Review[]>();
  for (const r of reviews) {
    if (r.project_id !== projectId || !isMatchablePage(r)) continue;
    const key = pageKey(r.url)!;
    pages.set(key, [...(pages.get(key) ?? []), r]);
  }
  const wanted = legacy.map((s) => ({ s, key: pageKey(s.url), candidates: pages.get(pageKey(s.url) ?? "") ?? [] })).filter((w) => w.key && w.candidates.length);
  if (!wanted.length) return reviews;
  const sig = wanted.map((w) => `${w.s.id}:${w.candidates.map((c) => c.id).join(",")}`).join(";");
  const last = settled.get(projectId);
  if (last && last.sig === sig && Date.now() - last.at < SETTLED_MS) return reviews;
  const owners = wanted.some((w) => w.candidates.length > 1) && (await d.pagesSupport()).auto ? new Map((await d.listPageKeys(projectId)).map((k) => [k.page_key, k.review_id])) : new Map<string, string>();
  const decisions = decisionsByReview(await d.listPageEvents(projectId, wanted.map((w) => w.s.id)));
  const changed = new Map<string, Review>();
  for (const { s, key, candidates } of wanted) {
    if (decisions.get(s.id)?.length) continue;
    const parent = parentFor(candidates, owners.get(key!));
    if (!parent) continue;
    // only while it is still a separate page: a second listing at the same moment adopts nothing twice
    const r = await d.setReviewParent(s.id, parent.id, "state", { kind: null, parent: null });
    if (!r) continue;
    // Someone made it a separate page (or a tab) while this pass ran — they log before they change the row,
    // so their record is there by now: their decision stands, and the row goes back to what they left.
    if (standing(await d.listPageEvents(projectId, [s.id])).length) {
      await d.setReviewParent(s.id, null, null, { kind: "state", parent: parent.id });
      continue;
    }
    await d.appendPageEvent({ project_id: projectId, review_id: s.id, action: "state.adopt", actor_id: actorId, details: { parent: parent.id, parent_title: parent.title, title: s.title, folder_id: s.folder_id ?? null }, at: new Date().toISOString() });
    changed.set(s.id, r);
  }
  if (!changed.size) {
    settled.set(projectId, { sig, at: Date.now() });
    return reviews;
  }
  settled.delete(projectId);
  return reviews.map((r) => changed.get(r.id) ?? r);
}

/** The project's tabs that were saved states from before tabs, made tabs by adoption. */
export async function adoptedStateIds(d: DbAdapter, projectId: string, reviews: readonly Review[]): Promise<string[]> {
  const tabs = reviews.filter(isState).map((r) => r.id);
  if (!tabs.length) return [];
  const decisions = decisionsByReview(await d.listPageEvents(projectId, tabs));
  return tabs.filter((id) => decisions.get(id)?.at(-1)?.action === "state.adopt");
}

/**
 * "Make this a tab of…": a frozen page becomes a saved state of `parentId`,
 * a page of the same project. Its address no longer belongs to it (a tab is
 * never "the page at this address").
 */
export async function attachState(d: DbAdapter, review: Review, parentId: string, actorId: string): Promise<Review> {
  if (!(await d.pagesSupport()).states) throw new HttpError(409, "Tabs are not set up yet — run migration 012 first.");
  if (review.mode !== "frozen") throw new HttpError(400, "Only a frozen page can become a tab — freeze it first.");
  if (isState(review)) throw new HttpError(400, "This is already a tab of a page — make it a separate page first.");
  const projectId = review.project_id!;
  const parent = await d.getReview(parentId);
  if (!parent || parent.project_id !== projectId || parent.archived_at) throw new HttpError(400, "That page isn't in this project.");
  if (parent.id === review.id || parent.kind === "state" || isLegacyState(parent)) throw new HttpError(400, "A tab can only belong to a page, not to another saved state.");
  if (!pageKey(parent.url)) throw new HttpError(400, "A tab can only belong to a page of a website, not to an uploaded file.");
  if ((await d.listReviews(projectId)).some((r) => r.parent_review_id === review.id)) throw new HttpError(400, "This page has tabs of its own, so it can't become a tab.");
  // The decision is on record before the row changes, so an adoption pass running meanwhile sees it
  // (adoptLegacyStates); with the kind the page had, which "Make it a separate page" gives back.
  const event: PageEvent = { project_id: projectId, review_id: review.id, action: "state.attach", actor_id: actorId, details: { parent: parent.id, parent_title: parent.title, previous_kind: review.kind ?? null }, at: new Date().toISOString() };
  await d.appendPageEvent(event);
  const updated = await d.setReviewParent(review.id, parent.id, "state", { kind: review.kind ?? null, parent: review.parent_review_id ?? null });
  if (!updated) {
    await undo(d, event);
    throw new HttpError(409, "Someone changed this page just now — reload and try again.");
  }
  await d.releasePageKeys(projectId, review.id);
  return updated;
}

/**
 * "Make it a separate page": the state is a page of its own again, in the
 * folder it always kept, with everything on it, and with the kind it had
 * before it became a tab — "page" for one made a tab with "Make this a tab
 * of…", null for a state from before tabs. The logged decision keeps
 * adoption from making it a tab again.
 */
export async function detachState(d: DbAdapter, review: Review, actorId: string, reason?: string): Promise<Review> {
  if (review.kind !== "state") throw new HttpError(400, "This page isn't a tab of another page.");
  const projectId = review.project_id!;
  const became = standing(await d.listPageEvents(projectId, [review.id]))
    .reverse()
    .find((e) => e.action === "state.attach" || e.action === "state.adopt");
  const kind: Review["kind"] = became?.action === "state.attach" && became.details.previous_kind === "page" ? "page" : null;
  // on record first, so an adoption pass running meanwhile can't make it a tab again (adoptLegacyStates)
  const event: PageEvent = { project_id: projectId, review_id: review.id, action: "state.detach", actor_id: actorId, details: { parent: review.parent_review_id ?? null, kind, ...(reason ? { reason } : {}) }, at: new Date().toISOString() };
  await d.appendPageEvent(event);
  const updated = await d.setReviewParent(review.id, null, kind, { kind: "state", parent: review.parent_review_id ?? null });
  if (!updated) {
    await undo(d, event);
    throw new HttpError(409, "Someone changed this page just now — reload and try again.");
  }
  return updated;
}
