"use client";

import { useState } from "react";
import { Check, Copy, Download, FileSpreadsheet, FileText, Image as ImageIcon, Link2, Eye } from "lucide-react";
import { Button, Dialog, DialogContent } from "@/components/ui/primitives";
import { isPending, useStore, threadRoots } from "@/lib/store";
import { ensurePage, quietError } from "@/lib/pages/ensure-client";
import { canAddPages, tabsPageOf } from "@/lib/pages/session";
import { toJiraCsv, toMarkdown, type StateExport } from "@/lib/export";
import { api } from "@/lib/api";
import type { PublicReview } from "@/lib/review";
import type { Comment, TextEdit } from "@/lib/types";
import { renderOnServer, zip } from "@/lib/render-client";
import { cn } from "@/lib/util";

function download(name: string, content: string | Blob, type = "text/plain") {
  const blob = content instanceof Blob ? content : new Blob([content], { type });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 4000);
}

function LinkRow({ label, hint, url, Icon }: { label: string; hint: string; url: string; Icon: typeof Link2 }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-3 rounded-lg bg-paper px-3 py-2 hairline">
      <Icon size={15} className="shrink-0 text-ink-2" />
      <div className="min-w-0 flex-1">
        <div className="text-[12.5px] font-medium text-ink">{label}</div>
        <div className="truncate text-[11.5px] text-ink-3">{hint}</div>
      </div>
      <Button
        size="sm"
        variant={copied ? "primary" : "secondary"}
        onClick={() => {
          navigator.clipboard.writeText(url).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1600);
          });
        }}
      >
        {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? "Copied" : "Copy"}
      </Button>
    </div>
  );
}

export function ShareDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const review = useStore((s) => s.review);
  const comments = useStore((s) => s.comments);
  const textEdits = useStore((s) => s.textEdits);
  const viewport = useStore((s) => s.viewport);
  const toast = useStore((s) => s.toast);
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<string | null>(null);
  const index = useStore((s) => s.pageIndex);
  // the page's saved states (tabs): exported with it unless unticked
  const pageId = tabsPageOf(review);
  const tabs = (index?.pages ?? []).filter((r) => r.kind === "state" && r.parent_review_id === pageId).sort((a, b) => a.created_at.localeCompare(b.created_at));
  const [withStates, setWithStates] = useState<boolean | null>(null);
  const includeStates = tabs.length > 0 && (withStates ?? true);
  if (!review) return null;
  if (isPending(review)) return <AddFirst open={open} onOpenChange={onOpenChange} title={review.title} />;
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const base = `${origin}/r/${review.id}`;
  const roots = threadRoots(comments);
  const safe = review.title.replace(/[^\w.-]+/g, "-").slice(0, 60) || "redline";
  const onTab = review.kind === "state" && Boolean(review.parent_review_id);

  /**
   * What the Jira CSV and the Markdown hold: the page and, ticked, each of its
   * saved states after it (their rows say "<Page> › <State>"). On a tab with
   * the box unticked, just that tab — still named after its page.
   */
  async function parts(): Promise<{ page: PublicReview; comments: Comment[]; textEdits: TextEdit[]; states: StateExport[] }> {
    const st = useStore.getState();
    const here = { review: st.review as PublicReview, comments: st.comments, textEdits: st.textEdits };
    const load = async (id: string): Promise<StateExport> => {
      if (id === here.review.id) return here;
      const [data, copy] = await Promise.all([api.loadReview(id), api.textEdits.list(id).catch(() => ({ edits: [] as TextEdit[] }))]);
      return { review: data.review, comments: data.comments, textEdits: copy.edits };
    };
    if (!onTab && !includeStates) return { page: here.review, comments: here.comments, textEdits: here.textEdits, states: [] };
    const page = await load(pageId!);
    if (!includeStates) return { page: page.review, comments: [], textEdits: [], states: [here] };
    const states = await Promise.all(tabs.map((t) => load(t.id)));
    return { page: page.review, comments: page.comments, textEdits: page.textEdits, states };
  }

  async function exportMarkdown() {
    try {
      const p = await parts();
      download(`${safe}-feedback.md`, toMarkdown(p.page, p.comments, origin, p.textEdits, p.states), "text/markdown");
    } catch (e) {
      toast(`Markdown export failed: ${(e as Error).message}`, "error");
    }
  }

  /** Full page as PNG — rendered on the server from this exact page state, in numbered sections. */
  async function exportPng() {
    if (busy) return;
    setBusy(true);
    setPhase("Capturing the page…");
    try {
      const t = setTimeout(() => setPhase("Rendering on the server — up to a minute on long pages…"), 2500);
      const r = await renderOnServer("png");
      clearTimeout(t);
      const parts = r.sections || [];
      if (!parts.length) throw new Error("Nothing came back from the renderer.");
      setPhase(`Downloading ${parts.length} section${parts.length === 1 ? "" : "s"}…`);
      const files: { name: string; bytes: Uint8Array }[] = [];
      for (const p of parts) {
        const res = await fetch(p.url);
        if (!res.ok) throw new Error("Couldn't download a rendered section.");
        files.push({ name: parts.length === 1 ? `${safe}-${viewport}.png` : `${safe}-${viewport}-${String(p.n).padStart(2, "0")}-of-${String(parts.length).padStart(2, "0")}.png`, bytes: new Uint8Array(await res.arrayBuffer()) });
      }
      if (files.length === 1) download(files[0].name, new Blob([files[0].bytes as BlobPart], { type: "image/png" }));
      else download(`${safe}-${viewport}-png.zip`, zip(files));
      toast(files.length === 1 ? "PNG downloaded." : `${files.length} PNG sections downloaded as a zip (numbered top to bottom).`, "success");
    } catch (e) {
      // a 402 has already opened the upgrade dialog; anything else is worth a toast
      if ((e as Error).name !== "PaywallRejected") toast(`PNG export failed: ${(e as Error).message || "unknown error"}`, "error");
    } finally {
      setBusy(false);
      setPhase(null);
    }
  }

  /** Jira CSV with one rendered screenshot per issue (crop around the pin, marker drawn in). */
  async function exportJira() {
    if (busy) return;
    setBusy(true);
    setPhase("Rendering a screenshot for each comment — up to a minute…");
    try {
      let crops: Record<string, string> = {};
      try {
        const r = await renderOnServer("jira");
        crops = r.crops || {};
      } catch (e) {
        toast(`Screenshots couldn't be rendered (${(e as Error).message}) — exporting the CSV without them.`, "error");
      }
      const p = await parts();
      download(`${safe}-jira.csv`, toJiraCsv(p.page, p.comments, origin, crops, p.textEdits, p.states), "text/csv;charset=utf-8");
      const n = Object.keys(crops).length;
      toast(n ? `Jira CSV downloaded with ${n} screenshot${n === 1 ? "" : "s"} attached.` : "Jira CSV downloaded.", "success");
    } catch (e) {
      toast(`Jira export failed: ${(e as Error).message}`, "error");
    } finally {
      setBusy(false);
      setPhase(null);
    }
  }

  // the tabs' threads aren't loaded here: the tiles count this tab's, and say the states come too
  const more = includeStates ? ` + ${tabs.length} saved state${tabs.length === 1 ? "" : "s"}` : "";
  const nothing = !roots.length && !textEdits.length && !includeStates;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Share this review"
        description="Only members of this project can open it. Add people under Members on the project page; their role decides what they can do."
        width={480}
      >
        <div className="flex flex-col gap-2">
          <LinkRow label="Review link" hint="Members comment, draw and inspect according to their role" url={base} Icon={Link2} />
          <LinkRow label="View-only link" hint="Same page with the editing tools hidden — handy for presenting" url={`${base}?mode=view`} Icon={Eye} />
        </div>

        <h3 className="mb-2 mt-5 text-[11px] font-semibold uppercase tracking-[0.12em] text-ink-3">Export</h3>
        <div className="grid grid-cols-3 gap-2">
          <ExportTile
            Icon={FileSpreadsheet}
            label="Jira CSV"
            hint={`${roots.length + textEdits.length} issue${roots.length + textEdits.length === 1 ? "" : "s"}${more}`}
            disabled={nothing || busy}
            onClick={exportJira}
          />
          <ExportTile
            Icon={FileText}
            label="Markdown"
            hint={(textEdits.length ? "Comments & copy changes" : "Pending & resolved") + more}
            disabled={nothing}
            onClick={() => void exportMarkdown()}
          />
          <ExportTile Icon={ImageIcon} label="PNG" hint={`Full page at ${viewport}px, with markup`} disabled={busy} onClick={exportPng} />
        </div>
        {tabs.length > 0 && (
          <label className="mt-2.5 flex items-center gap-2 text-[12px] text-ink-2">
            <input type="checkbox" checked={includeStates} onChange={(e) => setWithStates(e.target.checked)} className="accent-[var(--ink)]" />
            Include saved states ({tabs.length}) in the Jira CSV and Markdown
          </label>
        )}
        {phase && (
          <div className="mt-3 flex items-center gap-2 rounded-lg bg-blue-soft px-3 py-2 text-[12px] text-blue">
            <span className="h-3 w-3 animate-spin rounded-full border-2 border-blue border-t-transparent" /> {phase}
          </div>
        )}
        <p className="mt-3 text-[11.5px] leading-relaxed text-ink-3">
          The Jira CSV uses the columns Jira Cloud&apos;s importer maps by default (Summary, Description, Issue Type, Priority, Status, Labels,
          Reporter, Created, Comment, Attachment). A thread&apos;s title becomes its Summary. Each issue gets a screenshot of the page around its pin (marker
          numbered like the CSV row) plus any images and screen recordings attached to the thread, as public URLs in the Attachment columns — Jira
          downloads them during import; recordings are also linked in the description so they open in a browser tab with one click. In Jira:{" "}
          <span className="text-ink-2">Settings → System → External system import → CSV</span>. Extra columns (Redline URL, Element, Viewport) can
          be mapped to custom fields or skipped.
        </p>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Share and export on a page Auto pages hasn't added yet: there is no link
 * to share and nothing to export, so it says so and offers to add the page
 * (editors), after which the dialog shows its usual contents.
 */
function AddFirst({ open, onOpenChange, title }: { open: boolean; onOpenChange: (o: boolean) => void; title: string }) {
  const [busy, setBusy] = useState(false);
  const editor = canAddPages();
  async function add() {
    setBusy(true);
    try {
      await ensurePage();
    } catch (e) {
      if (!quietError(e)) useStore.getState().toast((e as Error).message, "error");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Add this page first" description={`“${title}” isn't a page of the project yet, so there is no link to share and nothing to export.`} width={420}>
        <p className="text-[12.5px] leading-relaxed text-ink-2">
          {editor ? "Your first comment adds it — or add it now, and share it straight away." : "An editor adds it to the project by commenting on it."}
        </p>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Close
          </Button>
          {editor && (
            <Button variant="primary" disabled={busy} onClick={() => void add()}>
              {busy ? "Adding…" : "Add now"}
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ExportTile({ Icon, label, hint, onClick, disabled }: { Icon: typeof Download; label: string; hint: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn("flex flex-col items-start gap-1 rounded-lg bg-paper p-3 text-left hairline transition-colors hover:bg-hover disabled:opacity-40 disabled:pointer-events-none")}
    >
      <Icon size={16} className="text-ink-2" />
      <span className="mt-1 text-[12.5px] font-medium text-ink">{label}</span>
      <span className="text-[11px] text-ink-3">{hint}</span>
    </button>
  );
}
