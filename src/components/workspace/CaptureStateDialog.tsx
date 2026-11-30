"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Camera } from "lucide-react";
import { Button, Dialog, DialogContent, Input } from "@/components/ui/primitives";
import { api } from "@/lib/api";
import { frame } from "@/lib/frame/controller";
import { serializeDocument } from "@/lib/frame/dom";
import { withOriginal } from "@/lib/text-edits/sync";
import { useStore } from "@/lib/store";
import { captureThumbnail } from "@/lib/thumbnail";
import { ensurePage } from "@/lib/pages/ensure-client";
import { addTab, knownPage, openTab, pageInFrame, tabsPageOf } from "@/lib/pages/session";
import { suggestStateName } from "@/lib/pages/state-name";

/**
 * "Save this state as a tab" (⇧P): snapshots the page exactly as it is right
 * now — open drawer, dialog, expanded accordion, hovered menu or card — as a
 * saved state of the page, a tab beside it (StateTabs). Everyone who opens
 * the tab sees that state, and comments anchor to it permanently. Opened
 * with ⇧P, the host holds the page's hover while the dialog is open
 * (TopBar), so what was under the pointer is in the capture. "Save as a
 * separate page instead" keeps the old way: a frozen page of its own.
 * An uploaded page has no tabs: its states are separate pages.
 */
export function CaptureStateDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const router = useRouter();
  const review = useStore((s) => s.review);
  const viewport = useStore((s) => s.viewport);
  const toast = useStore((s) => s.toast);
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const upload = Boolean(review?.url.startsWith("upload://"));

  // The name says what is on screen ("Cart open", "Hover: Gold ring"), read as the dialog opens — and
  // never overwrites what the person has typed.
  const typed = useRef(false);
  useEffect(() => {
    if (!open) {
      typed.current = false;
      return;
    }
    const st = useStore.getState();
    const r = st.review;
    if (!r || typed.current) return;
    const pageId = tabsPageOf(r);
    const page = st.pageIndex?.pages.find((x) => x.id === pageId);
    const n = (st.pageIndex?.pages.filter((x) => x.kind === "state" && x.parent_review_id === pageId).length ?? 0) + 1;
    setTitle(suggestStateName(frame().doc, (pageId && knownPage(pageId)?.title) || page?.title || r.title, n));
  }, [open, review?.id]);

  if (!review) return null;

  async function capture(asTab: boolean) {
    if (!review || busy) return;
    const doc = frame().doc;
    if (!doc) return toast("The page hasn't loaded yet.", "error");
    setBusy(true);
    try {
      // the page whose document the frame shows now (Auto pages: decided for its address); a page Auto
      // pages hasn't added yet is added first — the state is a state of that page
      const bound = pageInFrame();
      if (!bound) throw new Error("The page is still loading — try again in a moment.");
      const page = await ensurePage(bound);
      // the page's own copy: copy edits belong to the page in Redline, not to the saved state
      const html = withOriginal(() => serializeDocument(doc, page.url));
      const name = title.trim() || `${page.title} — state`;
      const tabOf = asTab && !upload ? tabsPageOf(page) : null;
      const { review: r } = await api.createReview({
        project_id: page.project_id!,
        url: upload ? undefined : (frame().currentUrl() ?? page.url),
        viewport,
        mode: upload ? "upload" : "frozen",
        html,
        title: name,
        ...(tabOf ? { parent_review_id: tabOf } : {}),
      });
      onOpenChange(false);
      // its own preview, as a page gets one when it is added
      captureThumbnail(r.id).catch(() => {});
      if (tabOf) {
        addTab(r);
        openTab(r);
        toast(`Saved “${r.title}” as a tab of this page.`, "success");
      } else {
        toast("State saved as a new page — opening it.", "success");
        router.push(`/r/${r.id}`);
      }
    } catch (err) {
      const name = (err as Error).name;
      // the upgrade dialog has opened over it (Free: tabs come with Frozen versions)
      if (name === "PaywallRejected") onOpenChange(false);
      else if (name !== "AskedFirst") toast((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={upload ? "Save this state as a new page" : "Save this state as a tab"}
        description={
          upload
            ? "Captures the page exactly as it looks right now — an open drawer, dialog, accordion or a hovered menu — as a frozen page in this project."
            : "Captures the page exactly as it looks right now — an open drawer, dialog, accordion or a hovered menu — as a tab of this page. Everyone who opens the tab sees that state; comments stay anchored to it."
        }
        width={460}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void capture(true);
          }}
          className="flex flex-col gap-3"
        >
          <label className="flex flex-col gap-1 text-[12px] text-ink-2">
            {upload ? "Page name" : "Tab name"}
            <Input
              autoFocus
              value={title}
              onChange={(e) => {
                typed.current = true;
                setTitle(e.target.value);
              }}
              maxLength={200}
              aria-label="State name"
            />
          </label>
          <ul className="list-disc space-y-1 pl-4 text-[11.5px] text-ink-3">
            <li>Open the overlay or sidebar first (Browse mode, V), then save. With ⇧P, the menu or card under the pointer is included automatically.</li>
            <li>{upload ? "The new page is frozen — it never changes, and it shows in the project next to this one." : "The tab is frozen — it never changes. It shows beside “Page” above the canvas, and on the page's card in the project."}</li>
          </ul>
          <div className="mt-1 flex flex-wrap items-center justify-end gap-2">
            {!upload && (
              <button type="button" disabled={busy} onClick={() => void capture(false)} className="mr-auto text-[12px] text-ink-2 underline decoration-line-strong underline-offset-2 hover:text-ink disabled:opacity-50">
                Save as a separate page instead
              </button>
            )}
            <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={busy}>
              <Camera size={13} /> {busy ? "Saving…" : upload ? "Save as new page" : "Save as a tab"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
