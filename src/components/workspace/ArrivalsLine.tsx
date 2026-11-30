"use client";

import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { IconButton } from "@/components/ui/primitives";
import { arrivalSentence, undoneSentence } from "@/components/home/TransferDialog";
import { mergeApi } from "@/lib/api";
import type { Arrival } from "@/lib/pages/transfer";
import { isPending, useStore } from "@/lib/store";

/** Arrivals this browser was told about already ("dismissible per viewer"), by page_merges id. */
const DISMISSED_KEY = "redline:arrivals-dismissed";

function dismissed(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(DISMISSED_KEY) || "[]") as string[]);
  } catch {
    return new Set();
  }
}
function dismiss(id: string) {
  try {
    localStorage.setItem(DISMISSED_KEY, JSON.stringify([...dismissed(), id].slice(-200)));
  } catch {
    // storage unavailable (private window): it just shows again next time
  }
}

/**
 * The quiet line above a page's comments after markup was copied or moved
 * onto it: "48 comments were moved here from “Diamond Listing Page”
 * (Shopping Pages) · Undo" — so the way back is where the comments are, not
 * only in the project they came from. Editors only; each viewer can dismiss
 * it for themselves.
 */
export function ArrivalsLine() {
  const review = useStore((s) => s.review);
  const canEdit = useStore((s) => !s.viewOnly && s.review?.role !== "view");
  // asked once the page on screen has loaded: a quiet line never competes with the page itself
  const ready = useStore((s) => s.frameReady);
  const id = review && !isPending(review) && canEdit && ready ? review.id : null;
  const projectId = review?.project_id ?? null;
  const [rows, setRows] = useState<{ page: string; list: Arrival[] } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ id: string; text: string; error?: boolean } | null>(null);

  useEffect(() => {
    if (!id) return;
    let live = true;
    mergeApi
      .arrivals(id)
      .then((r) => {
        if (!live) return;
        const hidden = dismissed();
        setRows({ page: id, list: r.arrivals.filter((a) => !hidden.has(a.id)) });
      })
      // a line that can't load simply isn't shown
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [id]);

  async function undo(a: Arrival) {
    setBusy(a.id);
    setNote(null);
    try {
      const { merge } = await mergeApi.undo(a.id);
      setNote({ id: a.id, text: undoneSentence(merge, a.kind === "copy" ? a.page.title : a.from.title) });
      // what is on screen changed under the workspace: open it afresh (the project, when the page itself went)
      const gone = merge.undone?.page_removed || a.kind === "move";
      setTimeout(() => (gone && projectId ? window.location.assign(`/p/${projectId}`) : window.location.reload()), 1200);
    } catch (e) {
      setNote({ id: a.id, text: (e as Error).message, error: true });
      setBusy(null);
    }
  }

  const list = rows && rows.page === id ? rows.list : [];
  if (!id || !list.length) return null;
  return (
    <div data-testid="arrivals" className="mx-3 mt-2 flex flex-col gap-1">
      {list.slice(0, 2).map((a) => (
        <div key={a.id} role="status" data-testid="arrival" data-merge-id={a.id} className="flex items-start gap-1.5 rounded-md bg-hover px-2.5 py-1.5 text-[12px] leading-snug text-ink-2">
          <span className="min-w-0 flex-1 py-0.5">
            {note?.id === a.id ? (
              <span className={note.error ? "text-red-ink" : undefined}>{note.text}</span>
            ) : (
              <>
                {arrivalSentence(a, true)}
                {a.can_undo && (
                  <>
                    {" · "}
                    <button
                      type="button"
                      disabled={busy === a.id}
                      onClick={() => void undo(a)}
                      className="font-medium text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink disabled:opacity-60"
                    >
                      {busy === a.id ? "Undoing…" : a.kind === "copy" ? "Remove copies" : "Undo"}
                    </button>
                  </>
                )}
              </>
            )}
          </span>
          <IconButton
            size="sm"
            aria-label="Dismiss"
            className="-my-0.5 -mr-1 h-6 w-6 shrink-0"
            onClick={() => {
              dismiss(a.id);
              setRows((r) => r && { ...r, list: r.list.filter((x) => x.id !== a.id) });
            }}
          >
            <X size={12} />
          </IconButton>
        </div>
      ))}
    </div>
  );
}
