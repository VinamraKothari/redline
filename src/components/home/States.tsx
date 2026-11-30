"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { Camera, Layers, SquareArrowOutUpRight, X } from "lucide-react";
import { Button, Dialog, DialogContent, IconButton, Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/primitives";
import { api } from "@/lib/api";
import { pageKey } from "@/lib/pages/key";
import { isLegacyState } from "@/lib/pages/kind";
import type { PublicReview } from "@/lib/review";
import type { OpenThreadCount } from "@/lib/types";
import { cn, hostOf } from "@/lib/util";

/** What the chip and the docs say about states that became tabs (D6). */
export const STATES_NOTE = "Saved states now live as tabs on their page.";

const noteKey = (projectId: string) => `redline:states-note:${projectId}`;

/** A page that got tabs by adoption: what the project page's note says about it. */
export interface AdoptedPage {
  title: string;
  /** how many saved states its chip shows */
  states: number;
  /** the folders it sits in, top level first; empty at the root */
  path: readonly { id: string; name: string }[];
}

/** The chip's own words, so the note quotes it exactly. */
export const statesLabel = (n: number) => `${n} saved state${n === 1 ? "" : "s"}`;

/**
 * Once per person and project, after saved states from before tabs became
 * tabs of `pages`: where they went — the page and its folder, a link there,
 * when it is one page — and that nothing was lost. Closed for good with ×,
 * remembered in this browser.
 */
export function StatesNotice({ projectId, pages }: { projectId: string; pages: readonly AdoptedPage[] }) {
  const [closed, setClosed] = useState(() => {
    try {
      return localStorage.getItem(noteKey(projectId)) === "1";
    } catch {
      return false;
    }
  });
  if (closed || pages.length === 0) return null;
  const [one] = pages;
  const folder = one.path[one.path.length - 1];
  function close() {
    setClosed(true);
    try {
      localStorage.setItem(noteKey(projectId), "1");
    } catch {
      /* storage blocked: it closes for now and may show again next time */
    }
  }
  return (
    <div role="status" data-testid="states-notice" className="mt-6 flex items-start gap-2.5 rounded-lg bg-panel px-3 py-2.5 text-[12.5px] leading-snug text-ink-2 hairline">
      <Layers size={14} className="mt-px shrink-0 text-ink-3" />
      <p className="min-w-0 flex-1">
        Saved states now live as tabs on their page —{" "}
        {pages.length === 1 ? (
          <>
            look for the “{statesLabel(one.states)}” chip on {one.title}’s card
            {folder && (
              <>
                {" "}
                (
                <Link href={`/p/${projectId}/f/${folder.id}`} className="text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink">
                  {one.path.map((f) => f.name).join(" › ")}
                </Link>
                )
              </>
            )}
            .
          </>
        ) : (
          <>look for the “saved states” chip on {pages.length} pages’ cards.</>
        )}{" "}
        Nothing was deleted.
      </p>
      <IconButton size="sm" aria-label="Dismiss" onClick={close} className="-my-1 -mr-1 h-6 w-6 shrink-0">
        <X size={13} />
      </IconButton>
    </div>
  );
}

/**
 * The saved states of a page, as a chip on its card ("2 saved states")
 * instead of cards of their own. Its menu opens each one and, for editors,
 * makes it a separate page again — exactly where it was, with everything on
 * it. The card's badges already count the states' open threads.
 */
export function StatesChip({
  states,
  counts,
  canEdit,
  onChanged,
  onError,
}: {
  states: readonly PublicReview[];
  counts: Readonly<Record<string, OpenThreadCount | undefined>>;
  canEdit: boolean;
  onChanged: () => void;
  onError: (msg: string) => void;
}) {
  async function separate(id: string) {
    try {
      await api.patchReview(id, { parent_review_id: null });
      onChanged();
    } catch (err) {
      onError((err as Error).message);
    }
  }
  const label = statesLabel(states.length);
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          type="button"
          data-testid="states-chip"
          aria-label={`${label} of this page`}
          // the preview opens the page on a double-click (and a tap); the chip is a menu of its own
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          className="pointer-events-auto inline-flex items-center gap-1 rounded-full bg-panel px-2 py-0.5 text-[10.5px] font-medium text-ink-2 shadow-sm hairline hover:text-ink data-[state=open]:text-ink"
        >
          <Layers size={10} /> {label}
        </button>
      </MenuTrigger>
      <MenuContent align="start" className="max-w-[min(300px,calc(100vw-32px))]">
        <p className="px-2 pb-1.5 pt-1 text-[11.5px] leading-snug text-ink-3">{STATES_NOTE}</p>
        {states.map((s, i) => {
          const open = counts[s.id]?.open ?? 0;
          return (
            <div key={s.id}>
              {i > 0 && <MenuSeparator />}
              <MenuItem asChild>
                <Link href={`/r/${s.id}`}>
                  <Camera size={13} className="shrink-0 text-ink-2" />
                  <span className="min-w-0 flex-1 truncate">{s.title}</span>
                  {open > 0 && <span className="num shrink-0 text-[11px] text-red-ink">{open} open</span>}
                </Link>
              </MenuItem>
              {canEdit && (
                <MenuItem onSelect={() => void separate(s.id)} className="pl-7 text-ink-2">
                  <SquareArrowOutUpRight size={12} className="shrink-0" /> Make it a separate page
                </MenuItem>
              )}
            </div>
          );
        })}
      </MenuContent>
    </Menu>
  );
}

/**
 * "Make this a tab of…" for a frozen page that is a page of its own (say, a
 * state captured with ⇧P that couldn't be matched to its page automatically):
 * pick the page it belongs to. Pages at the same address come first.
 */
export function MakeTabDialog({ page, pages, onClose, onDone, onError }: { page: PublicReview; pages: readonly PublicReview[]; onClose: () => void; onDone: () => void; onError: (msg: string) => void }) {
  const [choice, setChoice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const options = useMemo(() => {
    const key = pageKey(page.url);
    const fit = pages.filter((p) => p.id !== page.id && p.kind !== "state" && !isLegacyState(p) && pageKey(p.url) !== null);
    const same = fit.filter((p) => pageKey(p.url) === key);
    const rest = fit.filter((p) => pageKey(p.url) !== key).sort((a, b) => a.title.localeCompare(b.title));
    return [...same.map((p) => ({ p, same: true })), ...rest.map((p) => ({ p, same: false }))];
  }, [page, pages]);

  async function attach() {
    if (!choice) return;
    setBusy(true);
    try {
      await api.patchReview(page.id, { parent_review_id: choice });
      onClose();
      onDone();
    } catch (err) {
      onError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        title={`Make “${page.title}” a tab of…`}
        description="It shows on that page's card as a saved state, with its comments, drawings and copy changes. “Make it a separate page” puts it back here."
        width={460}
      >
        {options.length === 0 ? (
          <p className="text-[13px] text-ink-2">There is no other page in this project it could belong to.</p>
        ) : (
          <ul data-testid="tab-targets" className="flex max-h-[50vh] flex-col gap-1 overflow-y-auto p-0.5">
            {options.map(({ p, same }) => (
              <li key={p.id} className="flex">
                <label
                  className={cn(
                    "flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2 hover:bg-hover",
                    choice === p.id ? "shadow-[0_0_0_2px_var(--blue)]" : "hairline",
                  )}
                >
                  <input type="radio" name="tab-of" checked={choice === p.id} onChange={() => setChoice(p.id)} className="shrink-0 accent-[var(--blue)]" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-medium text-ink">{p.title}</span>
                    <span className="block truncate text-[11.5px] text-ink-3">{hostOf(p.url) + pathOf(p.url)}</span>
                  </span>
                  {same && <span className="shrink-0 whitespace-nowrap rounded-full bg-paper px-1.5 py-0.5 text-[10.5px] font-medium text-ink-3 hairline">same address</span>}
                </label>
              </li>
            ))}
          </ul>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={!choice || busy} onClick={attach}>
            {busy ? "Saving…" : "Make it a tab"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function pathOf(url: string): string {
  try {
    const p = new URL(url).pathname;
    return p === "/" ? "" : p;
  } catch {
    return "";
  }
}
