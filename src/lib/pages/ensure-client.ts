"use client";

import { api } from "@/lib/api";
import type { PublicReview } from "@/lib/review";
import { isPending, useStore, type WorkspaceReview } from "@/lib/store";
import { frame } from "@/lib/frame/controller";
import { isSignInScreen } from "@/lib/frame/signin";
import { pageKey } from "./key";
import { adoptCreated, autoOn, canAddPages } from "./session";

/**
 * The single gate in front of every write the workspace makes (a comment, a
 * drawing, a copy edit, a Figma compare, a freeze, a saved state, a
 * recording): a pending page — an address the project has no page for yet,
 * reached with Auto pages — is added first, and the write goes to the page
 * that comes back. A real page is returned at once.
 *
 * Single flight per address: a comment and a drawing made in the same
 * moment share one request, so they land on one page. A failure (the plan
 * is full, offline, a server error) rejects, and every caller keeps what
 * the reviewer made — the composer its text, the editor its copy — with
 * nothing posted.
 */
const inflight = new Map<string, Promise<PublicReview>>();
/** pending pages already added from this tab: a gesture bound to one before it was added goes to that page */
const done = new Map<string, PublicReview>();

/** Thrown when this person can't add pages; callers show it like any error. */
export class CantAddPage extends Error {
  name = "CantAddPage";
}

/** Thrown after the person was asked first (a sign-in screen): what they made stays, and no error toast follows. */
export class AskedFirst extends Error {
  name = "AskedFirst";
}

/** Errors the person has been shown another way already (the upgrade dialog, a question): callers skip their error toast. */
export function quietError(e: unknown): boolean {
  const name = (e as Error | null)?.name;
  return name === "PaywallRejected" || name === "AskedFirst";
}

/**
 * Sign-in screens the reviewer chose to add as pages anyway (by address key),
 * remembered per project for the tab's session, so the question comes once.
 */
const SIGN_IN_OK = "redline:sign-in-ok:";
function signInOk(projectId: string): Set<string> {
  try {
    return new Set(JSON.parse(sessionStorage.getItem(SIGN_IN_OK + projectId) || "[]") as string[]);
  } catch {
    return new Set();
  }
}
function allowSignIn(projectId: string, key: string) {
  const ok = signInOk(projectId);
  ok.add(key);
  try {
    sessionStorage.setItem(SIGN_IN_OK + projectId, JSON.stringify([...ok]));
  } catch {
    /* storage blocked: asked again next time */
  }
}

/** What to do again once a question was answered with yes ("Add as a page"), by address key. */
const waiting = new Map<string, Array<() => void>>();

/**
 * `retry`: the gesture to run again when this person is asked first (a
 * sign-in screen) and says yes — the comment is sent, the drawing saved,
 * the copy change made, without doing it twice.
 */
export function ensurePage(target?: WorkspaceReview | null, opts: { retry?: () => void } = {}): Promise<PublicReview> {
  const ref = target ?? useStore.getState().review;
  if (!ref) return Promise.reject(new Error("The page hasn't loaded yet."));
  if (!isPending(ref) || !ref.pending) return Promise.resolve(ref);
  const key = ref.pending.key;
  if (opts.retry) waiting.set(key, [...(waiting.get(key) ?? []), opts.retry]);
  const added = done.get(ref.id);
  if (added) return Promise.resolve(added);
  const running = inflight.get(key);
  if (running) return running;
  const run = add(ref, key).finally(() => inflight.delete(key));
  inflight.set(key, run);
  return run;
}

/** What the page calls itself, read at the moment of the markup (client-rendered sites rename pages after a route change). */
function titleSources(doc: Document | null): { title?: string; site_name?: string; og_title?: string; h1?: string } {
  if (!doc) return {};
  const meta = (p: string) => doc.querySelector<HTMLMetaElement>(`meta[property="${p}"]`)?.content || undefined;
  return { title: doc.title || undefined, site_name: meta("og:site_name"), og_title: meta("og:title"), h1: doc.querySelector("h1")?.textContent?.trim() || undefined };
}

async function add(ref: WorkspaceReview, key: string): Promise<PublicReview> {
  const st = useStore.getState();
  const home = st.home;
  if (!canAddPages()) throw new CantAddPage("Only editors can add pages to this project.");
  if (!home?.project_id || !autoOn()) throw new CantAddPage("Auto pages is off for this project — use “Review this page” to add it.");
  // where the frame is now, while it still shows this page: authoritative even if a move was missed
  const live = frame().currentUrl();
  const here = Boolean(live && pageKey(live) === key);
  // A sign-in screen is rarely a page anyone wants reviewed — and with Auto pages it would be one the
  // moment someone comments on the login form by mistake. Ask first; the markup waits meanwhile.
  if (here && isSignInScreen(frame().doc) && !signInOk(home.project_id).has(key)) {
    const projectId = home.project_id;
    st.toast("This looks like a sign-in screen — add it to the project as a page anyway?", "info", {
      label: "Add as a page",
      onClick: () => {
        allowSignIn(projectId, key);
        const again = waiting.get(key) ?? [];
        waiting.delete(key);
        ensurePage(ref).then(
          // then what was waiting for the answer, now that its page exists
          () => again.forEach((fn) => fn()),
          (e) => !quietError(e) && useStore.getState().toast((e as Error).message, "error"),
        );
      },
    });
    throw new AskedFirst("Not added yet: this looks like a sign-in screen.");
  }
  waiting.delete(key);
  const res = await api.pages.ensure(home.project_id, {
    url: here ? live! : ref.url,
    start: home.url,
    ...(here ? titleSources(frame().doc) : { title: ref.title }),
    viewport: Math.round(st.viewport),
  });
  done.set(ref.id, res.review);
  adoptCreated(ref, res.review, res.existing, res.folders);
  return res.review;
}
