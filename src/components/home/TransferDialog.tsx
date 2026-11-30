"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowRightLeft, Undo2, X } from "lucide-react";
import { Button, Dialog, DialogContent, IconButton } from "@/components/ui/primitives";
import { mergeApi, transferApi } from "@/lib/api";
import { announceMerge } from "@/lib/realtime";
import { pageIdentity } from "@/lib/pages/key";
import type { Arrival, Destination, TransferMode, TransferPlan, TransferResult, TransferTo } from "@/lib/pages/transfer";
import type { FolderTree } from "@/lib/folders";
import { TargetPicker } from "./MergeDialog";
import type { PublicReview } from "@/lib/review";
import type { PageMerge } from "@/lib/types";
import { cn, timeAgo } from "@/lib/util";

/**
 * "Copy or move to…" (docs/auto-pages.md, "Copy or move"): pick a project;
 * the markup goes to the page with the same address there — the one that is
 * there, or a new one filed by its address. Copy (the default) leaves the
 * original exactly as it is; move takes everything. The notice after it
 * undoes it, and so do "Brought in" / "Moved away" on the project pages and
 * the line on the page's comments.
 */

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "12 comments (4 replies), 3 drawings and 1 copy change" — empty when there is nothing. */
function markupList(m: { comments: number; replies?: number; drawings: number; copy: number; states?: number }): string {
  const parts = [
    m.comments ? `${plural(m.comments, "comment")}${m.replies ? ` (${plural(m.replies, "reply", "replies")})` : ""}` : "",
    m.drawings ? plural(m.drawings, "drawing") : "",
    m.copy ? plural(m.copy, "copy change") : "",
    m.states ? plural(m.states, "saved state") : "",
  ].filter(Boolean);
  return parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** `/diamonds` — how a page's address reads within its website (the name of an uploaded file) */
function pathOf(r: Pick<PublicReview, "url" | "title">): string {
  const id = r.url.startsWith("upload://") ? null : pageIdentity(r.url);
  return id ? id.path + (id.route ? `#${id.route}` : "") : `“${r.title}”`;
}

/** "Gem House (Staging) › Diamonds" */
const placeOf = (project: string, folders: readonly string[]) => [project, ...folders].join(" › ");

/** One radio row: a project in step 1, copy or move in step 2. */
function Choice({ name, checked, onPick, disabled, note, hint, children, testId }: { name: string; checked: boolean; onPick: () => void; disabled?: boolean; note?: string; hint?: string; children?: React.ReactNode; testId?: string }) {
  return (
    <label
      title={hint}
      data-testid={testId}
      className={cn(
        "flex min-w-0 flex-1 items-start gap-2.5 rounded-lg px-3 py-2",
        disabled ? "cursor-default opacity-60" : "cursor-pointer hover:bg-hover",
        checked ? "shadow-[0_0_0_2px_var(--blue)]" : "hairline",
      )}
    >
      <input type="radio" checked={checked} disabled={disabled} onChange={onPick} className="mt-[3px] shrink-0 accent-[var(--blue)]" aria-label={name} />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 truncate text-[13px] font-medium text-ink">{name}</span>
          {note && <span className="shrink-0 whitespace-nowrap rounded-full bg-paper px-1.5 py-0.5 text-[10.5px] font-medium text-ink-3 hairline">{note}</span>}
        </span>
        {children && <span className="mt-0.5 block text-[12px] leading-snug text-ink-2">{children}</span>}
      </span>
    </label>
  );
}

/**
 * Step 1 offers (a) a project — recommended, first: the page with the same
 * address there — and (b) a specific page, in this project or another, also
 * one at another address (the owner's correction), never picked for you.
 * Step 2 says what happens, Copy (default) or Move, and what it means.
 */
export function TransferDialog({
  source,
  projectName,
  pages,
  tree,
  onClose,
  onDone,
}: {
  source: PublicReview;
  /** the name of the page's own project */
  projectName: string;
  /** every page of this project, saved states included, and its folders: for picking a specific page */
  pages: readonly PublicReview[];
  tree: FolderTree;
  onClose: () => void;
  onDone: (result: TransferResult) => void;
}) {
  const [projects, setProjects] = useState<Destination[] | null>(null);
  const [to, setTo] = useState<TransferTo | null>(null);
  // "Or a specific page": the picker opens on demand, so the recommended choice comes first
  const [picking, setPicking] = useState(false);
  const [step, setStep] = useState<"where" | "what">("where");
  const [plan, setPlan] = useState<TransferPlan | null>(null);
  const [mode, setMode] = useState<TransferMode>("copy");
  const [includeDev, setIncludeDev] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    transferApi
      .destinations(source.id)
      .then((r) => live && setProjects(r.projects))
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [source.id]);

  async function next() {
    if (!to) return;
    setStep("what");
    setPlan(null);
    setError(null);
    try {
      const p = await transferApi.plan(source.id, to);
      setPlan(p);
      // copy unless only a move (a merge within the project) can be done
      setMode(p.modes.includes("copy") ? "copy" : "move");
    } catch (e) {
      setError((e as Error).message);
    }
  }

  async function run() {
    if (!plan) return;
    setBusy(true);
    setError(null);
    try {
      const dest: TransferTo = plan.picked && plan.target ? { page: plan.target.id } : { project: plan.to.project_id };
      const result = await transferApi.run(source.id, dest, mode, { includeDev, confirm: Boolean(plan.warning) });
      if (result.kind === "merge") void announceMerge({ source: source.id, target: result.page.id });
      onDone(result);
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  // a duplicate merge: this project picked, and another page here has the address
  const here = Boolean(plan?.to.here && !plan.picked);
  const comments = plan ? plan.counts.comments + (includeDev ? plan.dev.threads + plan.dev.replies : 0) : 0;
  const what = plan ? markupList({ ...plan.counts, comments, replies: plan.counts.replies + (includeDev ? plan.dev.replies : 0), states: mode === "copy" && plan.states_note ? 0 : plan.counts.states }) : "";
  const where = plan && (plan.target ? placeOf(plan.to.project_name, plan.target.folder_path) : placeOf(plan.to.project_name, plan.placed ?? []));
  const confirmLabel = !plan
    ? ""
    : plan.warning && plan.target
      ? `${mode === "copy" ? "Copy" : "Move"} anyway: comments made on ${pathOf(source)} will show on “${plan.target.title}” (${plan.target.path}) — pins may land on the wrong elements`
      : here
      ? `Merge into “${plan.target?.title}”`
      : mode === "copy"
        ? `Copy ${comments ? plural(comments, "comment") : "the markup"} to ${plan.target ? `“${plan.target.title}”` : plan.to.project_name}`
        : plan.target
          ? `Move everything onto “${plan.target.title}”`
          : `Move the page to ${plan.to.project_name}`;

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent
        title={step === "where" ? `Copy or move “${source.title}” to…` : plan ? (here ? `Merge “${source.title}”` : `${mode === "copy" ? "Copy" : "Move"} to ${plan.picked && plan.target ? `“${plan.target.title}”` : plan.to.project_name}`) : "Copy or move"}
        description={step === "where" ? "Pick a project: the markup goes to the page with the same address there — or to a new page for it." : undefined}
        width={500}
      >
        {step === "where" ? (
          <>
            {!projects ? (
              error ? (
                <p role="alert" className="text-[12.5px] text-red-ink">
                  {error}
                </p>
              ) : (
                <div className="h-16 animate-pulse rounded-lg bg-hover" />
              )
            ) : (
              <div className="flex max-h-[60vh] flex-col gap-1 overflow-y-auto">
                <p className="px-1 pb-0.5 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-ink-3">A project · recommended</p>
                <ul data-testid="transfer-projects" className="flex flex-col gap-1 p-0.5">
                  {projects.map((p) => (
                    <li key={p.id} className="flex" data-project-id={p.id}>
                      <Choice name={p.name} checked={Boolean(to && "project" in to && to.project === p.id)} disabled={Boolean(p.refusal)} note={p.here ? "this project" : (p.note ?? undefined)} hint={p.refusal ?? undefined} onPick={() => setTo({ project: p.id })}>
                        {/* its own project with no other page at the address: nothing to do there, and the row says why */}
                        {p.here && p.note ? `${p.note.charAt(0).toUpperCase()}${p.note.slice(1)}.` : undefined}
                      </Choice>
                    </li>
                  ))}
                </ul>
                <p className="px-1 pb-0.5 pt-3 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-ink-3">Or a specific page</p>
                {picking ? (
                  <div data-testid="transfer-pages">
                    <TargetPicker projectId={source.project_id!} source={source} pages={pages} tree={tree} chosen={to && "page" in to ? to.page : null} onPick={(c) => setTo({ page: c.id })} />
                  </div>
                ) : (
                  <button
                    type="button"
                    data-testid="transfer-pick-page"
                    onClick={() => setPicking(true)}
                    className="self-start px-1 text-[12.5px] text-ink-2 underline decoration-line-strong underline-offset-2 hover:text-ink hover:decoration-ink"
                  >
                    Pick a page, in this project or another…
                  </button>
                )}
              </div>
            )}
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="secondary" onClick={onClose}>
                Cancel
              </Button>
              <Button variant="primary" disabled={!to} onClick={() => void next()}>
                Next
              </Button>
            </div>
          </>
        ) : (
          <div data-testid="transfer-summary" className="flex flex-col gap-3 text-[13px] leading-snug text-ink">
            {!plan ? (
              error ? null : <div className="h-24 animate-pulse rounded-lg bg-hover" />
            ) : (
              <>
                <p data-testid="transfer-where">
                  {here
                    ? plan.target
                      ? `“${plan.target.title}” has the same address in this project. Everything on “${source.title}” moves onto it, and “${source.title}” goes to Moved away.`
                      : plan.note
                    : plan.target
                      ? `The markup goes onto “${plan.target.title}” (${plan.target.path}) in ${where}.`
                      : mode === "copy"
                        ? `A new page “${source.title}” will be created ${plan.placed?.length ? `in ${where}` : `at the top level of ${plan.to.project_name}`}.`
                        : `“${source.title}” moves to ${plan.placed?.length ? where : `the top level of ${plan.to.project_name}`}, with everything on it.`}
                </p>
                {plan.warning && plan.target && (
                  // a page picked at another address: said plainly and in red, since the pins were placed on another page
                  <div role="alert" className="flex items-start gap-2 rounded-lg bg-red-soft px-3 py-2.5 text-[12.5px] text-ink">
                    <AlertTriangle size={14} className="mt-px shrink-0 text-red" />
                    <span className="min-w-0">
                      <span className="block font-medium text-red-ink">“{plan.target.title}” is a different page of the website ({plan.target.path}).</span>
                      <span data-testid="transfer-warning" className="mt-0.5 block">
                        {plan.warning}
                      </span>
                    </span>
                  </div>
                )}
                {plan.modes.length > 1 && (
                  <div role="radiogroup" aria-label="Copy or move" className="flex flex-col gap-1.5">
                    <Choice testId="transfer-copy" name="Copy" checked={mode === "copy"} onPick={() => setMode("copy")}>
                      The original stays exactly as it is in {projectName}; the copy gets its own comments from now on.
                    </Choice>
                    <Choice testId="transfer-move" name="Move" checked={mode === "move"} onPick={() => setMode("move")}>
                      {plan.target ? `Everything goes there; the original is kept under Moved away in ${projectName} and can be undone.` : `The page itself goes there with everything on it, and can be moved back.`}
                    </Choice>
                  </div>
                )}
                {plan.modes.length > 0 && (
                  <p data-testid="transfer-counts" className="text-[12.5px] text-ink-2">
                    {what ? `${mode === "copy" ? "Copies" : "Moves"} ${what}.` : `There's no markup on “${source.title}” yet.`}
                  </p>
                )}
                {plan.modes.length > 0 && plan.dev.threads > 0 && (
                  <label className="flex cursor-pointer items-start gap-2.5 rounded-lg px-3 py-2.5 hairline hover:bg-hover">
                    <input type="checkbox" checked={includeDev} onChange={(e) => setIncludeDev(e.target.checked)} className="mt-[3px] shrink-0 accent-[var(--blue)]" />
                    <span className="min-w-0">
                      <span className="block text-[13px] font-medium">
                        Also {mode === "copy" ? "copy" : "move"} developer comments from “Compare with Figma” ({plural(plan.dev.threads + plan.dev.replies, "comment")})
                      </span>
                      <span className="mt-0.5 block text-[12px] text-ink-2">A later comparison there removes ones that no longer apply.</span>
                    </span>
                  </label>
                )}
                {plan.modes.length > 0 && plan.conflicts.length > 0 && (
                  <div data-testid="transfer-conflicts" className="rounded-lg px-3 py-2.5 text-[12.5px] text-ink-2 hairline">
                    <p>
                      {plan.conflicts.length === 1 ? "1 copy change isn't" : `${plan.conflicts.length} copy changes aren't`} {mode === "copy" ? "copied" : "moved"}, because “{plan.target?.title}” already changes the same text:
                    </p>
                    <ul className="mt-1 list-disc pl-5">
                      {plan.conflicts.slice(0, 5).map((c) => (
                        <li key={c.id}>{c.label}</li>
                      ))}
                      {plan.conflicts.length > 5 && <li>and {plan.conflicts.length - 5} more</li>}
                    </ul>
                  </div>
                )}
                {mode === "copy" && plan.states_note && (
                  <p className="text-[12.5px] text-ink-2">
                    {plan.counts.states === 1 ? "Its saved state isn't copied" : `Its ${plan.counts.states} saved states aren't copied`}: {plan.states_note}
                  </p>
                )}
                {plan.modes.length > 0 && (
                  <p data-testid="transfer-undo-note" className="text-[12px] text-ink-3">
                    {mode === "move" && plan.to.here
                      ? `To undo it, use the notice that appears next, “Moved away” at the bottom of ${projectName}, or the line above the page's comments.`
                      : `To undo it, use the notice that appears next, “Brought in” at the bottom of ${plan.to.project_name}${mode === "move" ? `, “Moved away” in ${projectName}` : ""}, or the line above the page's comments.`}
                  </p>
                )}
                {!plan.picked && (
                  <button
                    type="button"
                    data-testid="transfer-choose-other"
                    onClick={() => {
                      setTo(null);
                      setPicking(true);
                      setStep("where");
                    }}
                    className="self-start text-[12.5px] text-ink-2 underline decoration-line-strong underline-offset-2 hover:text-ink hover:decoration-ink"
                  >
                    Choose another page instead…
                  </button>
                )}
              </>
            )}
            {error && (
              <p role="alert" className="text-[12.5px] text-red-ink">
                {error}
              </p>
            )}
            <div className="mt-1 flex flex-wrap justify-end gap-2">
              <Button variant="secondary" disabled={busy} onClick={() => setStep("where")}>
                Back
              </Button>
              {plan && plan.modes.length > 0 && (
                <Button variant="primary" disabled={busy} onClick={() => void run()} className={cn("max-w-full", plan.warning && "h-auto min-h-8 py-1.5 text-left")}>
                  <ArrowRightLeft size={13} className="shrink-0" /> <span className={plan.warning ? "whitespace-normal" : "truncate"}>{busy ? (mode === "copy" ? "Copying…" : "Moving…") : confirmLabel}</span>
                </Button>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** What a copy or move did, in one sentence for its notice. */
export function transferSentence(r: Pick<TransferResult, "kind" | "page" | "counts" | "page_created">, from: string): string {
  const list = markupList(r.counts);
  if (r.kind === "copy") return `Copied ${list || "the page"} to ${r.page_created ? "a new page " : ""}“${r.page.title}” in ${r.page.project_name}.`;
  if (r.kind === "merge") return `Moved everything on “${from}” onto “${r.page.title}” in ${r.page.project_name}.`;
  return `Moved “${from}” to ${r.page.project_name}.`;
}

/** After a copy or move: what happened, Undo, and the way to the page that has the markup now. Stays until dismissed. */
export function TransferDone({ text, merges, open, onUndone, onError, onDismiss }: { text: string; merges: readonly string[]; open: { id: string; title: string } | null; onUndone: (merges: PageMerge[]) => void; onError: (message: string) => void; onDismiss: () => void }) {
  const [busy, setBusy] = useState(false);
  async function undo() {
    setBusy(true);
    const done: PageMerge[] = [];
    // the last first, so a chain of moves goes back exactly
    for (const id of [...merges].reverse()) {
      try {
        const { merge } = await mergeApi.undo(id);
        if (merge.mode !== "copy" && merge.source_id !== merge.target_id) void announceMerge({ source: merge.source_id, target: merge.target_id, undone: true });
        done.push(merge);
      } catch (e) {
        onError((e as Error).message);
        break;
      }
    }
    setBusy(false);
    onUndone(done);
  }
  return (
    <div role="status" data-testid="transfer-done" className="toast-in pointer-events-auto flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-panel py-1.5 pl-3 pr-1.5 text-[12.5px] text-ink shadow-pop hairline">
      <span className="min-w-0 py-1">{text}</span>
      <span className="flex min-w-0 items-center gap-1">
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void undo()}>
          <Undo2 size={13} /> {busy ? "Undoing…" : "Undo"}
        </Button>
        {open && (
          <Link href={`/r/${open.id}`} className="inline-flex h-7 min-w-0 max-w-[14rem] items-center rounded-md px-2.5 text-[12px] font-medium text-ink-2 hover:bg-hover hover:text-ink">
            <span className="truncate">Open</span>
          </Link>
        )}
        <IconButton size="sm" onClick={onDismiss} aria-label="Dismiss">
          <X size={13} />
        </IconButton>
      </span>
    </div>
  );
}

/** What an undo did, in words. */
export function undoneSentence(m: PageMerge, title: string, home = "its project"): string {
  if (m.mode === "copy") return m.undone?.page_removed ? `Removed the copies, and the page “${title}” they were on.` : `Removed the copies from “${title}”.`;
  if (m.source_id === m.target_id) {
    const stayed = m.undone?.stayed;
    const list = stayed ? markupList({ comments: stayed.comments.length, drawings: stayed.shapes.length, copy: stayed.text_edits.length, states: stayed.states.length }) : "";
    return list ? `“${title}” is back in ${home}. ${list.charAt(0).toUpperCase()}${list.slice(1)} added in the other project since the move stayed there, on a page at the same address.` : `“${title}” is back in ${home}.`;
  }
  return `“${title}” is a page of its project again.`;
}

/** The line for one arrival, without a full stop: "48 comments were copied here from “Diamond Listing Page” (Shopping Pages)". */
export function arrivalSentence(a: Arrival, onPage: boolean): string {
  const project = a.from.project_name && !a.from.same_project ? a.from.project_name : null;
  if (a.kind === "move") return `${onPage ? "This page" : `“${a.page.title}”`} was moved here from ${a.from.project_name ?? "another project"}`;
  const where = onPage ? "here" : `onto “${a.page.title}”`;
  const list = markupList(a.counts);
  if (!list) return `“${a.from.title}” was ${a.kind === "copy" ? "copied" : "merged"} ${where}${project ? ` from ${project}` : ""}`;
  const are = a.counts.comments + a.counts.drawings + a.counts.copy + a.counts.states === 1 ? "was" : "were";
  return `${list.charAt(0).toUpperCase()}${list.slice(1)} ${are} ${a.kind === "copy" ? "copied" : "moved"} ${where} from “${a.from.title}”${project ? ` (${project})` : ""}`;
}

/** "Brought in": what was copied, merged or moved into the project, with Undo (Remove copies for copies). */
export function BroughtInDialog({ projectId, onClose, onChanged }: { projectId: string; onClose: () => void; onChanged: () => void }) {
  const [rows, setRows] = useState<Arrival[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ id: string; text: string; error?: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    mergeApi
      .broughtIn(projectId)
      .then((r) => live && setRows(r.arrivals))
      .catch((e: Error) => live && setLoadError(e.message));
    return () => {
      live = false;
    };
  }, [projectId, version]);

  async function undo(a: Arrival) {
    setBusy(a.id);
    setNote(null);
    try {
      const { merge } = await mergeApi.undo(a.id);
      if (a.kind === "merge") void announceMerge({ source: merge.source_id, target: merge.target_id, undone: true });
      setNote({ id: a.id, text: undoneSentence(merge, a.kind === "copy" ? a.page.title : a.from.title) });
      setVersion((v) => v + 1);
      onChanged();
    } catch (e) {
      setNote({ id: a.id, text: (e as Error).message, error: true });
    }
    setBusy(null);
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent title="Brought in" description="Markup and pages copied or moved into this project from elsewhere. Undo puts things back where they came from; Remove copies takes away copies nobody has worked on yet." width={540}>
        {note && !rows?.some((r) => r.id === note.id) && (
          <p role="status" className={cn("mb-2 text-[12.5px]", note.error ? "text-red-ink" : "text-ink-2")}>
            {note.text}
          </p>
        )}
        {loadError ? (
          <p role="alert" className="text-[13px] text-red-ink">
            {loadError}
          </p>
        ) : !rows ? (
          <div className="h-16 animate-pulse rounded-lg bg-hover" />
        ) : rows.length === 0 ? (
          <p className="text-[13px] text-ink-2">Nothing brought in is left to undo.</p>
        ) : (
          <ul data-testid="brought-in" className="flex max-h-[60vh] flex-col gap-2 overflow-y-auto p-0.5">
            {rows.map((a) => (
              <li key={a.id} data-testid="brought-in-row" data-merge-id={a.id} className="flex flex-col gap-1.5 rounded-lg px-3 py-2.5 hairline">
                <div className="min-w-0">
                  <Link href={`/r/${a.page.id}`} className="block truncate text-[13px] font-medium text-ink hover:underline">
                    {a.page.title}
                  </Link>
                  <div className="truncate text-[11.5px] text-ink-3">{a.page.address}</div>
                </div>
                <p className="text-[12.5px] leading-snug text-ink-2">
                  {arrivalSentence(a, false)}, {timeAgo(a.at)}
                  {a.by ? ` by ${a.by}` : ""}.
                </p>
                {a.undo_note && <p className="text-[12px] text-ink-3">{a.undo_note}</p>}
                {note?.id === a.id && (
                  <p role="status" className={cn("text-[12.5px]", note.error ? "text-red-ink" : "text-ink-2")}>
                    {note.text}
                  </p>
                )}
                {a.can_undo && (
                  <div className="flex justify-end">
                    <Button size="sm" disabled={busy === a.id} onClick={() => void undo(a)}>
                      <Undo2 size={13} /> {busy === a.id ? "Undoing…" : a.kind === "copy" ? "Remove copies" : a.kind === "move" ? "Undo move" : "Undo merge"}
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        <div className="mt-4 flex justify-end">
          <Button variant="secondary" onClick={onClose}>
            Done
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

