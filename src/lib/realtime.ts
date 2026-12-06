"use client";

import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";
import { api } from "./api";
import { supabaseBrowser } from "./auth/client";
import { useStore } from "./store";
import type { Comment, Shape, TextEdit, Viewer } from "./types";
import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from "./supabase-config";

/**
 * Keeps the store in sync with other reviewers.
 *  - Supabase configured → Postgres change feed + Presence (cursors, avatars)
 *  - otherwise → polling every few seconds (no presence)
 *
 * The change feed runs on the signed-in user's connection, so row level
 * security only delivers rows of reviews in projects they belong to.
 */

function supabase(): SupabaseClient | null {
  return supabaseBrowser();
}

export function realtimeAvailable(): boolean {
  return Boolean(SUPABASE_URL && SUPABASE_PUBLISHABLE_KEY);
}

export interface RealtimeHandle {
  stop: () => void;
  track: (v: Partial<Viewer>) => void;
  /** tell other viewers the review itself changed (freeze / unfreeze / title) */
  announceReview: () => void;
}

/** The sync of the page being reviewed now; lib/pages/session.ts restarts it whenever that page changes. */
export const RealtimeContext = { current: null as RealtimeHandle | null };

/**
 * Whether an update still belongs to the page on screen: the workspace
 * switches pages while browsing, and a poll or event already under way
 * for the previous page must not land on the next one.
 */
const current = (reviewId: string) => useStore.getState().review?.id === reviewId;

/**
 * Whether the tab is out of sight (another tab in front, window minimised,
 * screen locked). Background refreshes wait while it is: every one of them is
 * a serverless function call, and a forgotten tab used to keep them going all
 * night. Pushed changes still arrive meanwhile, and the tab refreshes the
 * moment it is back in view — what's on screen is never older than before.
 */
const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

/**
 * Starts syncing. Realtime needs a Supabase session on this browser (which
 * e2e test users don't have), so the decision is made once the session is
 * known; until then the handle is a no-op.
 */
export function startRealtime(reviewId: string): RealtimeHandle {
  let inner: RealtimeHandle | null = null;
  let stopped = false;
  const sb = supabase();
  const decide = async () => {
    let live = false;
    if (sb) {
      try {
        live = Boolean((await sb.auth.getSession()).data.session);
      } catch {
        live = false;
      }
    }
    if (stopped) return;
    inner = live && sb ? startLive(sb, reviewId) : startPolling(reviewId);
  };
  void decide();
  return {
    stop: () => {
      stopped = true;
      inner?.stop();
    },
    track: (v) => inner?.track(v),
    announceReview: () => inner?.announceReview(),
  };
}

function startPolling(reviewId: string): RealtimeHandle {
  let alive = true;
  let timer = 0;
  let paused = false;
  const tick = async () => {
    timer = 0;
    if (!alive) return;
    // out of sight: wait for the tab to come back (onVisible) instead of asking the server
    if (hidden()) {
      paused = true;
      return;
    }
    try {
      const [{ comments }, { shapes }, copy] = await Promise.all([api.listComments(reviewId), api.listShapes(reviewId), listTextEdits(reviewId)]);
      if (alive && current(reviewId)) {
        mergeComments(comments);
        mergeShapes(shapes);
        if (copy) mergeTextEdits(copy);
      }
    } catch {
      /* offline */
    }
    if (alive) timer = window.setTimeout(tick, 4000);
  };
  const onVisible = () => {
    if (!alive || hidden() || !paused) return;
    paused = false;
    void tick();
  };
  document.addEventListener("visibilitychange", onVisible);
  timer = window.setTimeout(tick, 4000);
  return {
    stop: () => {
      alive = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    },
    track: () => {},
    announceReview: () => {},
  };
}

function startLive(sb: SupabaseClient, reviewId: string): RealtimeHandle {
  const st = useStore.getState;
  const channel: RealtimeChannel = sb.channel(`review:${reviewId}`, {
    config: { presence: { key: st().viewer.key } },
  });

  channel
    .on("postgres_changes", { event: "*", schema: "public", table: "comments", filter: `review_id=eq.${reviewId}` }, (payload) => {
      if (!current(reviewId)) return;
      if (payload.eventType === "DELETE") {
        const old = payload.old as Partial<Comment>;
        if (old.id) st().removeComment(old.id);
      } else {
        st().upsertComment(payload.new as Comment);
      }
    })
    .on("postgres_changes", { event: "*", schema: "public", table: "shapes", filter: `review_id=eq.${reviewId}` }, (payload) => {
      if (!current(reviewId)) return;
      if (payload.eventType === "DELETE") {
        const old = payload.old as Partial<Shape>;
        if (old.id) st().removeShape(old.id);
      } else {
        st().upsertShape(payload.new as Shape);
      }
    })
    // copy edits (migration 010): without the table nothing is published and this stays quiet
    .on("postgres_changes", { event: "*", schema: "public", table: "text_edits", filter: `review_id=eq.${reviewId}` }, (payload) => {
      if (!current(reviewId)) return;
      if (payload.eventType === "DELETE") {
        const old = payload.old as Partial<TextEdit>;
        if (old.id) st().removeTextEdit(old.id);
      } else {
        st().upsertTextEdit(payload.new as TextEdit);
      }
    })
    .on("broadcast", { event: "review" }, ({ payload }) => {
      const r = payload as { mode: string; snapshot_path: string | null; title: string };
      const cur = st().review;
      if (cur && cur.id === reviewId && (cur.mode !== r.mode || cur.snapshot_path !== r.snapshot_path || cur.title !== r.title)) {
        st().set({ review: { ...cur, mode: r.mode as typeof cur.mode, snapshot_path: r.snapshot_path, title: r.title } });
      }
    })
    // This page was merged away, or markup moved onto or off it (merge dialog, another tab): fetch at once.
    // On a merged page that request answers 410, which says — to those who may know — where it went.
    .on("broadcast", { event: "merged" }, () => void sync())
    .on("broadcast", { event: "markup-moved" }, () => void sync())
    .on("presence", { event: "sync" }, () => {
      const state = channel.presenceState<Viewer>();
      const me = st().viewer;
      const prev = st().viewers;
      const others: Viewer[] = [];
      for (const [key, metas] of Object.entries(state)) {
        if (key === me.key) continue;
        const m = metas[metas.length - 1];
        if (!m) continue;
        // keep the last streamed cursor position across presence re-syncs
        const cursor = prev.find((v) => v.key === key)?.cursor ?? null;
        others.push({ ...m, key, cursor });
      }
      st().set({ viewers: others });
    })
    // Cursors stream over broadcast (fire-and-forget, ~30 Hz) — presence is a
    // state-sync mechanism and lags/batches when used for pointer positions.
    .on("broadcast", { event: "cursor" }, ({ payload }) => {
      const c = payload as { key: string; x: number | null; y: number | null; viewport_width: number };
      const cur = st().viewers;
      const i = cur.findIndex((v) => v.key === c.key);
      if (i < 0) return;
      const next = cur.slice();
      next[i] = { ...next[i], cursor: c.x == null || c.y == null ? null : { x: c.x, y: c.y }, viewport_width: c.viewport_width };
      st().set({ viewers: next });
    })
    .subscribe(async (status) => {
      if (status === "SUBSCRIBED") {
        const v = st().viewer;
        await channel.track({ user_id: v.user_id, name: v.name || "Someone", color: v.color, avatar_url: v.avatar_url ?? null, cursor: null, viewport_width: st().viewport });
      }
    });

  // Full-DELETE payloads only contain the id if REPLICA IDENTITY FULL isn't set,
  // which is what we rely on; also do a periodic reconcile to be safe.
  async function sync() {
    try {
      const [{ comments }, { shapes }, copy] = await Promise.all([api.listComments(reviewId), api.listShapes(reviewId), listTextEdits(reviewId)]);
      if (!current(reviewId)) return;
      mergeComments(comments);
      mergeShapes(shapes);
      if (copy) mergeTextEdits(copy);
    } catch {
      /* ignore */
    }
  }
  // the backstop round waits while the tab is out of sight (the change feed keeps it current meanwhile)
  // and runs as soon as the tab is back in view, if one was skipped
  let skipped = false;
  const reconcile = setInterval(() => {
    if (hidden()) skipped = true;
    else void sync();
  }, 30_000);
  const onVisible = () => {
    if (hidden() || !skipped) return;
    skipped = false;
    void sync();
  };
  document.addEventListener("visibilitychange", onVisible);

  let lastCursor = 0;
  let pending: { x: number | null; y: number | null } | null = null;
  let flushTimer = 0;
  const flushCursor = () => {
    flushTimer = 0;
    if (!pending) return;
    const p = pending;
    pending = null;
    lastCursor = performance.now();
    channel
      .send({ type: "broadcast", event: "cursor", payload: { key: st().viewer.key, x: p.x, y: p.y, viewport_width: st().viewport } })
      .catch(() => {});
  };
  return {
    stop: () => {
      clearInterval(reconcile);
      document.removeEventListener("visibilitychange", onVisible);
      clearTimeout(flushTimer);
      sb.removeChannel(channel);
    },
    announceReview: () => {
      const r = st().review;
      if (!r || r.id !== reviewId) return;
      channel.send({ type: "broadcast", event: "review", payload: { mode: r.mode, snapshot_path: r.snapshot_path, title: r.title } }).catch(() => {});
    },
    track: (v) => {
      if ("cursor" in v) {
        // stream the position; coalesce to one message per ~30 ms
        pending = v.cursor ? { x: v.cursor.x, y: v.cursor.y } : { x: null, y: null };
        const wait = 30 - (performance.now() - lastCursor);
        if (wait <= 0) flushCursor();
        else if (!flushTimer) flushTimer = window.setTimeout(flushCursor, wait);
        return;
      }
      const cur = st().viewer;
      channel
        .track({ user_id: cur.user_id, name: cur.name || "Someone", color: cur.color, avatar_url: cur.avatar_url ?? null, viewport_width: st().viewport, ...v })
        .catch(() => {});
    },
  };
}

/**
 * After a merge or its undo (from the project page): workspaces open on the
 * merged page go to the page it went into, and those on either page fetch
 * their comments, drawings and copy edits at once — an undo moves rows away
 * from the target, which its change feed doesn't report. Without a live
 * session there is nobody to tell: polling workspaces see it on their next
 * round (the merged page's requests answer 410, and they follow).
 */
export async function announceMerge(e: { source: string; target: string; undone?: boolean }) {
  const sb = supabase();
  if (!sb) return;
  try {
    if (!(await sb.auth.getSession()).data.session) return;
  } catch {
    return;
  }
  const say = (reviewId: string, event: string, payload: Record<string, unknown>) =>
    new Promise<void>((resolve) => {
      const channel = sb.channel(`review:${reviewId}`);
      let left = false;
      const done = () => {
        if (left) return;
        left = true;
        sb.removeChannel(channel);
        resolve();
      };
      const timer = setTimeout(done, 5000);
      channel.subscribe((status) => {
        if (status !== "SUBSCRIBED") return;
        channel.send({ type: "broadcast", event, payload }).finally(() => {
          clearTimeout(timer);
          done();
        });
      });
    });
  await Promise.all([
    say(e.source, e.undone ? "markup-moved" : "merged", {}),
    say(e.target, "markup-moved", {}),
  ]);
}

function mergeComments(comments: Comment[]) {
  const st = useStore.getState();
  const ids = new Set(comments.map((c) => c.id));
  const changed =
    comments.length !== st.comments.length ||
    comments.some((c) => {
      const cur = st.comments.find((x) => x.id === c.id);
      return !cur || JSON.stringify(cur) !== JSON.stringify(c);
    }) ||
    st.comments.some((c) => !ids.has(c.id));
  if (changed) st.set({ comments: comments.sort((a, b) => a.created_at.localeCompare(b.created_at)) });
}

function mergeShapes(shapes: Shape[]) {
  const st = useStore.getState();
  const cur = st.shapes;
  if (cur.length === shapes.length && cur.every((s, i) => s.id === shapes[i].id && s.updated_at === shapes[i].updated_at)) return;
  st.set({ shapes: shapes.sort((a, b) => a.z - b.z) });
}

/** Copy edits are a newer feature: if their endpoint fails, comments and drawings still sync. */
async function listTextEdits(reviewId: string): Promise<TextEdit[] | null> {
  try {
    return (await api.textEdits.list(reviewId)).edits;
  } catch {
    return null;
  }
}

function mergeTextEdits(edits: TextEdit[]) {
  const st = useStore.getState();
  const cur = st.textEdits;
  const sorted = [...edits].sort((a, b) => a.created_at.localeCompare(b.created_at));
  if (cur.length === sorted.length && cur.every((e, i) => e.id === sorted[i].id && e.updated_at === sorted[i].updated_at)) return;
  st.setTextEdits(sorted);
}

export interface ProjectChannel {
  stop: () => void;
  /** tell everyone in the project that its pages changed (one was added) */
  announce: () => void;
  /** ask `every` again now (the switch flipped) */
  reschedule: () => void;
}

/**
 * "The project's pages changed" for the workspace's page index (Auto pages):
 * a broadcast on the project's channel when Supabase realtime is available,
 * and a poll as often as `every(realtime)` says (milliseconds; null: no
 * poll right now). `onChange` refetches the index; it also runs when the
 * tab comes back into view.
 */
export function startProjectChannel(projectId: string, onChange: () => void, every: (realtime: boolean) => number | null): ProjectChannel {
  let stopped = false;
  let channel: RealtimeChannel | null = null;
  const sb = supabase();
  let timer = 0;
  // asked again each time: the answer changes with the project's switch
  const schedule = () => {
    clearTimeout(timer);
    const ms = every(Boolean(channel));
    if (ms === null) return;
    timer = window.setTimeout(() => {
      if (stopped) return;
      // out of sight: no round now — `visible` below refreshes and reschedules when the tab is back
      if (hidden()) return;
      onChange();
      schedule();
    }, ms);
  };
  const visible = () => {
    if (document.visibilityState !== "visible" || stopped) return;
    onChange();
    schedule();
  };
  document.addEventListener("visibilitychange", visible);
  void (async () => {
    let live = false;
    if (sb) {
      try {
        live = Boolean((await sb.auth.getSession()).data.session);
      } catch {
        live = false;
      }
    }
    if (stopped) return;
    if (live && sb) channel = sb.channel(`project:${projectId}`).on("broadcast", { event: "pages" }, () => !stopped && onChange()).subscribe();
    schedule();
  })();
  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", visible);
      if (channel && sb) sb.removeChannel(channel);
    },
    announce: () => {
      channel?.send({ type: "broadcast", event: "pages", payload: {} }).catch(() => {});
    },
    reschedule: () => !stopped && schedule(),
  };
}
