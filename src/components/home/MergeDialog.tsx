"use client";

import { Fragment, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import type { useRouter } from "next/navigation";
import { AlertTriangle, Camera, ChevronRight, Folder as FolderIcon, Globe, Merge, Undo2, X } from "lucide-react";
import { Button, Dialog, DialogContent, IconButton } from "@/components/ui/primitives";
import { api, mergeApi, type ProjectSummary } from "@/lib/api";
import { announceMerge } from "@/lib/realtime";
import { folderPath, type FolderTree } from "@/lib/folders";
import { pageIdentity, pageKey } from "@/lib/pages/key";
import type { MergedPage, MergePreview } from "@/lib/pages/merge";
import type { MovedAway } from "@/lib/pages/transfer";
import { undoneSentence } from "./TransferDialog";
import type { PublicReview } from "@/lib/review";
import { cn, timeAgo } from "@/lib/util";

/**
 * Merging pages (docs/auto-pages.md, "Copy or move"): pick the
 * page to keep, see exactly what moves, merge; the merged page goes to
 * "Moved away", from where the merge is undone or the page deleted for good.
 */

/** The project page with the merge dialog open for `reviewId` — for links from elsewhere (the workspace's "2 pages share this address" chip). */
export const mergeHref = (projectId: string, reviewId: string) => `/p/${projectId}?merge=${encodeURIComponent(reviewId)}`;

/** Opens the merge dialog for `sourceId` on its project's page. */
export function openMergeDialog(projectId: string, sourceId: string, router?: ReturnType<typeof useRouter>) {
  if (router) router.push(mergeHref(projectId, sourceId));
  else window.location.assign(mergeHref(projectId, sourceId));
}

/** What a page in the picker needs: one of this project's pages, or a row of another project's page index. */
interface Candidate {
  id: string;
  title: string;
  url: string;
  kind?: "page" | "state" | null;
  parent_review_id?: string | null;
  folder_id?: string | null;
}

/** After a merge: what the project page's notice says and undoes. */
export interface MergeOutcome {
  merges: { id: string; source: string; sourceTitle: string }[];
  target: { id: string; title: string };
}

const isUpload = (c: Pick<Candidate, "url">) => c.url.startsWith("upload://");
const hostOfPage = (c: Pick<Candidate, "url">) => pageIdentity(c.url)?.host ?? null;

/** host + path, as people read an address; "Uploaded file" for uploads */
function addressOf(c: Pick<Candidate, "url">): string {
  if (isUpload(c)) return "Uploaded file";
  const id = pageIdentity(c.url);
  return id ? id.host + (id.path === "/" ? "" : id.path) + (id.route ? `#${id.route}` : "") : c.url;
}

/**
 * Why `c` can't take the comments of `sources`, as a short note on its row
 * (and a sentence on hover) — the same rules the server applies
 * (lib/pages/merge.ts). With several sources (a selection: pick the page to
 * keep) only a saved state can't be kept; pages of another website among
 * the rest are left as they are, and step 2 says so.
 */
function whyNot(c: Candidate, sources: readonly Candidate[]): { note: string; hint: string } | null {
  if (sources.length === 1 && c.id === sources[0].id) return { note: "this page", hint: "The page you're merging." };
  if (c.kind === "state") return { note: "saved state", hint: "A saved state is a tab of its page and can't be merged — make it a separate page first." };
  if (sources.length > 1) return null;
  for (const s of sources) {
    if (isUpload(s) !== isUpload(c)) return isUpload(c) ? { note: "uploaded file", hint: "An uploaded file can only be merged with another uploaded file." } : { note: "website page", hint: "An uploaded file can only be merged with another uploaded file." };
    const a = hostOfPage(s);
    const b = hostOfPage(c);
    if (a && b && a !== b) return { note: "other website", hint: `On ${b}: pages of different websites can't be merged — staging and live each keep their own comments.` };
  }
  return null;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "Comments made on /a will show on “B” (/b) — …." as the end of a button's label: "comments made on /a will show on …" */
const consequence = (warning: string) => warning.charAt(0).toLowerCase() + warning.slice(1).replace(/\.$/, "");

/** "12 comments (4 replies), 3 drawings, 2 copy changes and 1 saved state" — empty when nothing moves. */
function movesList(m: { comments: number; replies: number; drawings: number; copy: number; states: number }): string {
  const parts = [
    m.comments ? `${plural(m.comments, "comment")}${m.replies ? ` (${plural(m.replies, "reply", "replies")})` : ""}` : "",
    m.drawings ? plural(m.drawings, "drawing") : "",
    m.copy ? plural(m.copy, "copy change") : "",
    m.states ? plural(m.states, "saved state") : "",
  ].filter(Boolean);
  return parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/** One page to pick: a radio, the page's name and address, and why it can't be picked. */
function PageRow({ c, checked, depth, note, hint, sameAddress, onPick }: { c: Candidate; checked: boolean; depth: number; note?: string; hint?: string; sameAddress?: boolean; onPick: () => void }) {
  const disabled = Boolean(note);
  const state = c.kind === "state";
  return (
    // indented by depth only (pages in a folder line up under its name), so a phone keeps room for the title
    <li className="flex" style={{ paddingLeft: depth ? Math.min(depth, 6) * 14 + Math.max(0, depth - 6) * 4 + 10 : 0 }}>
      <label
        title={hint}
        data-testid="merge-target"
        data-review-id={c.id}
        className={cn(
          "flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-3 py-2",
          disabled ? "cursor-default opacity-60" : "cursor-pointer hover:bg-hover",
          checked ? "shadow-[0_0_0_2px_var(--blue)]" : "hairline",
        )}
      >
        <input type="radio" name="merge-into" checked={checked} disabled={disabled} onChange={onPick} className="shrink-0 accent-[var(--blue)]" />
        {state ? <Camera size={13} className="shrink-0 text-ink-3" /> : <Globe size={13} className="shrink-0 text-ink-3" />}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium text-ink">{c.title}</span>
          <span className="block truncate text-[11.5px] text-ink-3">{addressOf(c)}</span>
        </span>
        {(note || sameAddress) && <span className="shrink-0 whitespace-nowrap rounded-full bg-paper px-1.5 py-0.5 text-[10.5px] font-medium text-ink-3 hairline">{note ?? "same address"}</span>}
      </label>
    </li>
  );
}

function SectionLabel({ children }: { children: React.ReactNode }) {
  return <li className="px-1 pb-0.5 pt-2 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-ink-3 first:pt-0">{children}</li>;
}

/** A folder heading in the picker's tree (folders are only for finding a page; they can't be picked). */
function FolderRow({ name, depth, open, onToggle, children }: { name: string; depth: number; open: boolean; onToggle: () => void; children: React.ReactNode }) {
  return (
    <li>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-1 rounded-md py-1 text-left text-[12.5px] text-ink-2 hover:bg-hover hover:text-ink"
        style={{ paddingLeft: Math.min(depth, 6) * 14 + Math.max(0, depth - 6) * 4 }}
      >
        <ChevronRight size={13} className={cn("mx-[5.5px] shrink-0 text-ink-3 transition-transform", open && "rotate-90")} />
        <FolderIcon size={13} className="shrink-0 text-ink-2" />
        <span className="min-w-0 truncate">{name}</span>
      </button>
      {open && <ul className="mt-1 flex flex-col gap-1">{children}</ul>}
    </li>
  );
}

/** Pages of a list, each followed by its saved states (shown, but not to be picked). */
function withStates<T extends Candidate>(pages: readonly T[], all: readonly T[]): T[] {
  const ids = new Set(all.map((p) => p.id));
  const statesOf = new Map<string, T[]>();
  for (const p of all) if (p.kind === "state" && p.parent_review_id && ids.has(p.parent_review_id)) statesOf.set(p.parent_review_id, [...(statesOf.get(p.parent_review_id) ?? []), p]);
  return pages.flatMap((p) => [p, ...(statesOf.get(p.id) ?? [])]);
}

/**
 * "Merge…" for one page (the workspace's "2 pages share this address" chip)
 * or "Merge pages…" (a selection: pick the page to keep). Step 1 picks the
 * page that stays — pages at the same address at the top, then the
 * project's folders, then other projects; nothing is picked for you. Step 2 says exactly what moves, asks about developer comments, warns about
 * different addresses and lists copy changes that stay behind; then it merges.
 */
export function MergeDialog({
  projectId,
  sources,
  pages,
  tree,
  sameAddressOnly = false,
  onClose,
  onMerged,
}: {
  projectId: string;
  /** the page(s) to merge; with several, one of them is picked to keep */
  sources: readonly PublicReview[];
  /**
   * Only the other pages of this project at the same address can be picked —
   * the workspace's "2 pages share this address" chip, which is about exactly
   * those. Another address or project is for "Copy or move to…", with its
   * warning.
   */
  sameAddressOnly?: boolean;
  /** every page of this project, saved states included */
  pages: readonly PublicReview[];
  tree: FolderTree;
  onClose: () => void;
  onMerged: (outcome: MergeOutcome) => void;
}) {
  const pickOne = sources.length > 1;
  const [target, setTarget] = useState<(Candidate & { project_id: string }) | null>(null);
  const [step, setStep] = useState<"pick" | "confirm">("pick");
  // the merges' summaries, per source; a string is why that one can't be merged
  const [previews, setPreviews] = useState<Record<string, MergePreview | string> | null>(null);
  const [includeDev, setIncludeDev] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const merging = useMemo(() => (pickOne && target ? sources.filter((s) => s.id !== target.id) : sources), [pickOne, sources, target]);

  async function next() {
    if (!target) return;
    setStep("confirm");
    setPreviews(null);
    setError(null);
    const got = await Promise.all(merging.map(async (s) => [s.id, await mergeApi.preview(s.id, target.id).catch((e: Error) => e.message)] as const));
    setPreviews(Object.fromEntries(got));
  }

  const ok = previews ? merging.filter((s) => typeof previews[s.id] === "object") : [];
  const refused = previews ? merging.filter((s) => typeof previews[s.id] === "string") : [];
  const summaries = ok.map((s) => previews![s.id] as MergePreview);
  const warnings = summaries.map((p) => p.warning).filter((w): w is string => Boolean(w));

  async function merge() {
    if (!target || !ok.length) return;
    setBusy(true);
    setError(null);
    const done: MergeOutcome["merges"] = [];
    for (const s of ok) {
      try {
        const { merge: m } = await mergeApi.merge(s.id, target.id, { includeDev, confirm: Boolean((previews![s.id] as MergePreview).warning) });
        done.push({ id: m.id, source: s.id, sourceTitle: s.title });
        void announceMerge({ source: s.id, target: target.id });
      } catch (e) {
        setError(done.length ? `${(e as Error).message} (${plural(done.length, "page")} merged before that — see Moved away.)` : (e as Error).message);
        break;
      }
    }
    setBusy(false);
    if (done.length) {
      onMerged({ merges: done, target: { id: target.id, title: target.title } });
      if (done.length === ok.length) onClose();
    }
  }

  // once the summaries are in, the pages that will really merge (not those refused)
  const going = ok.length ? ok : merging;
  const title =
    step === "confirm" && target
      ? `Merge ${going.length === 1 ? `“${going[0].title}”` : plural(going.length, "page")} into “${target.title}”?`
      : pickOne
        ? `Merge ${plural(sources.length, "page")}`
        : `Merge “${sources[0].title}” into…`;
  const description =
    step === "pick"
      ? pickOne
        ? "Pick the page that stays. The others move onto it with all their comments and go to Moved away."
        : sameAddressOnly
          ? "Pick the page at this address that stays. Everything on this page moves onto it, and this page goes to Moved away. (For a page at another address or in another project, use “Copy or move to…” on its card.)"
          : "Pick the page that stays. Everything on this page moves onto it, and this page goes to Moved away."
      : undefined;

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent title={title} description={description} width={500}>
        {step === "pick" ? (
          <>
            {pickOne ? (
              <ul data-testid="merge-targets" className="flex max-h-[50vh] flex-col gap-1 overflow-y-auto p-0.5">
                {sources.map((c) => {
                  const why = whyNot(c, sources);
                  return <PageRow key={c.id} c={c} depth={0} checked={target?.id === c.id} note={why?.note} hint={why?.hint} onPick={() => setTarget({ ...c, project_id: projectId })} />;
                })}
              </ul>
            ) : (
              <TargetPicker projectId={projectId} source={sources[0]} pages={pages} tree={tree} chosen={target?.id ?? null} onPick={setTarget} sameAddressOnly={sameAddressOnly} />
            )}
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="secondary" onClick={onClose}>
                Cancel
              </Button>
              <Button variant="primary" disabled={!target} onClick={() => void next()}>
                Next
              </Button>
            </div>
          </>
        ) : (
          <div data-testid="merge-summary">
            {!previews ? (
              <div className="h-16 animate-pulse rounded-lg bg-hover" />
            ) : (
              <Summary target={target!} sourceProject={projectId} merging={ok} summaries={summaries} refused={refused.map((s) => ({ title: s.title, why: previews[s.id] as string }))} warnings={warnings} includeDev={includeDev} onIncludeDev={setIncludeDev} />
            )}
            {error && (
              <p role="alert" className="mt-3 text-[12.5px] text-red-ink">
                {error}
              </p>
            )}
            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <Button variant="secondary" disabled={busy} onClick={() => setStep("pick")}>
                Back
              </Button>
              <Button variant="primary" disabled={!previews || !ok.length || busy} onClick={() => void merge()} className={cn("max-w-full", warnings.length === 1 && "h-auto min-h-8 py-1.5 text-left")}>
                <Merge size={13} className="shrink-0" /> <span className={warnings.length === 1 ? "whitespace-normal" : undefined}>{busy ? "Merging…" : warnings.length === 1 ? `Merge anyway: ${consequence(warnings[0])}` : warnings.length ? "Merge anyway" : "Merge"}</span>
              </Button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Step 2: what moves where, in words. */
function Summary({
  target,
  sourceProject,
  merging,
  summaries,
  refused,
  warnings,
  includeDev,
  onIncludeDev,
}: {
  target: Candidate & { project_id: string };
  sourceProject: string;
  merging: readonly PublicReview[];
  summaries: readonly MergePreview[];
  refused: readonly { title: string; why: string }[];
  warnings: readonly string[];
  includeDev: boolean;
  onIncludeDev: (on: boolean) => void;
}) {
  const dev = summaries.reduce((n, p) => ({ threads: n.threads + p.dev.threads, replies: n.replies + p.dev.replies }), { threads: 0, replies: 0 });
  const moves = summaries.reduce(
    (n, p) => ({ comments: n.comments + p.moves.comments, replies: n.replies + p.moves.replies, drawings: n.drawings + p.moves.drawings, copy: n.copy + p.moves.copy, states: n.states + p.moves.states }),
    { comments: includeDev ? dev.threads + dev.replies : 0, replies: includeDev ? dev.replies : 0, drawings: 0, copy: 0, states: 0 },
  );
  const conflicts = summaries.flatMap((p) => p.conflicts.map((c) => ({ ...c, from: p.source.title })));
  const t = summaries[0]?.target;
  const one = merging.length === 1;
  const from = one ? `“${merging[0].title}”` : `${plural(merging.length, "page")} (${merging.map((s) => `“${s.title}”`).join(", ")})`;
  const list = movesList(moves);
  const goes = one ? `“${merging[0].title}” goes to Moved away — you can undo this.` : "They go to Moved away — you can undo each merge there.";
  return (
    <div className="flex flex-col gap-3 text-[13px] leading-snug text-ink">
      {merging.length > 0 && (
        <p data-testid="merge-sentence">
          {list ? `Moves ${list} from ${from} into “${target.title}”.` : `There's nothing on ${from} to move into “${target.title}”.`} {goes}
        </p>
      )}
      {t && t.project_id !== sourceProject && (
        <p className="text-[12.5px] text-ink-2">
          “{target.title}” is in the project “{t.project_name}”: its members will see these comments there, and they leave this project.
        </p>
      )}
      {dev.threads > 0 && (
        <label className="flex cursor-pointer items-start gap-2.5 rounded-lg px-3 py-2.5 hairline hover:bg-hover">
          <input type="checkbox" checked={includeDev} onChange={(e) => onIncludeDev(e.target.checked)} className="mt-[3px] shrink-0 accent-[var(--blue)]" />
          <span className="min-w-0">
            <span className="block text-[13px] font-medium">Also move developer comments from “Compare with Figma” ({plural(dev.threads + dev.replies, "comment")})</span>
            <span className="mt-0.5 block text-[12px] text-ink-2">Left unticked, they stay with the merged page. A later comparison on “{target.title}” removes ones that no longer apply.</span>
          </span>
        </label>
      )}
      {warnings.map((w) => (
        // another address: said plainly and in red, as in "Copy or move to…" — the pins were placed on another page
        <p key={w} role="alert" className="flex items-start gap-2 rounded-lg bg-red-soft px-3 py-2.5 text-[12.5px] text-ink">
          <AlertTriangle size={14} className="mt-px shrink-0 text-red" />
          <span data-testid="merge-warning">{w}</span>
        </p>
      ))}
      {conflicts.length > 0 && (
        <div data-testid="merge-conflicts" className="rounded-lg px-3 py-2.5 text-[12.5px] text-ink-2 hairline">
          <p>
            {conflicts.length === 1 ? "1 copy change stays" : `${conflicts.length} copy changes stay`} on {one ? `“${merging[0].title}”` : "the merged pages"}, because “{target.title}” already changes the same text:
          </p>
          <ul className="mt-1 list-disc pl-5">
            {conflicts.slice(0, 5).map((c) => (
              <li key={c.id}>
                {c.label}
                {!one && <span className="text-ink-3"> (on “{c.from}”)</span>}
              </li>
            ))}
            {conflicts.length > 5 && <li>and {conflicts.length - 5} more</li>}
          </ul>
        </div>
      )}
      {refused.map((r) => (
        <p key={r.title} role="alert" className="text-[12.5px] text-red-ink">
          {merging.length || refused.length > 1 ? `“${r.title}” can't be merged: ` : ""}
          {r.why}
        </p>
      ))}
    </div>
  );
}

/** Up to this many folders the picker's tree opens fully. */
const OPEN_ALL_UP_TO = 40;

/**
 * Picking one page for one page's markup: this project (same address first,
 * then the folders), then the other projects the caller can edit. Nothing is
 * picked for you. Step 1 of the merge dialog, and "a specific page" in
 * "Copy or move to…" (TransferDialog).
 */
export function TargetPicker({
  projectId,
  source,
  pages,
  tree,
  chosen,
  onPick,
  sameAddressOnly = false,
}: {
  projectId: string;
  source: PublicReview;
  pages: readonly PublicReview[];
  tree: FolderTree;
  chosen: string | null;
  onPick: (c: Candidate & { project_id: string }) => void;
  /** only this project's other pages at the same address (the merge from the workspace's chip) */
  sameAddressOnly?: boolean;
}) {
  const key = pageKey(source.url);
  const [open, setOpen] = useState<ReadonlySet<string>>(() => (tree.byId.size <= OPEN_ALL_UP_TO ? new Set(tree.byId.keys()) : new Set(folderPath(tree, source.folder_id ?? null).map((f) => f.id))));
  const toggle = (id: string) =>
    setOpen((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const listed = useMemo(() => [...pages].sort((a, b) => a.title.localeCompare(b.title)), [pages]);
  const same = useMemo(() => (key ? listed.filter((p) => p.id !== source.id && p.kind !== "state" && pageKey(p.url) === key) : []), [listed, key, source.id]);
  // pages by the folder they show in (a folder id that no longer exists means the root)
  const inFolder = useMemo(() => {
    const by = new Map<string | null, PublicReview[]>();
    for (const p of listed) {
      if (p.kind === "state") continue;
      const at = p.folder_id && tree.byId.has(p.folder_id) ? p.folder_id : null;
      by.set(at, [...(by.get(at) ?? []), p]);
    }
    return by;
  }, [listed, tree]);
  const hasPages = useMemo(() => {
    const memo = new Map<string, boolean>();
    const walk = (fid: string): boolean => {
      if (memo.has(fid)) return memo.get(fid)!;
      const v = (inFolder.get(fid)?.length ?? 0) > 0 || (tree.children.get(fid) ?? []).some((f) => walk(f.id));
      memo.set(fid, v);
      return v;
    };
    return walk;
  }, [inFolder, tree]);

  // `top`: a row of the "Same address" list, which says so in its heading rather than on each row
  const row = (c: Candidate, depth: number, pid: string, top = false) => {
    const why = whyNot(c, [source]);
    return <PageRow key={`${pid}:${c.id}:${top ? "top" : depth}`} c={c} depth={depth} checked={chosen === c.id} note={why?.note} hint={why?.hint} sameAddress={!top && !why && Boolean(key) && pageKey(c.url) === key} onPick={() => onPick({ ...c, project_id: pid })} />;
  };
  function level(parent: string | null, depth: number): React.ReactNode {
    return (
      <>
        {(tree.children.get(parent) ?? [])
          .filter((f) => hasPages(f.id))
          .map((f) => (
            <FolderRow key={f.id} name={f.name} depth={depth} open={open.has(f.id)} onToggle={() => toggle(f.id)}>
              {level(f.id, depth + 1)}
            </FolderRow>
          ))}
        {withStates(inFolder.get(parent) ?? [], listed).map((p) => row(p, p.kind === "state" ? depth + 1 : depth, projectId))}
      </>
    );
  }

  if (sameAddressOnly)
    return (
      <ul data-testid="merge-targets" className="flex max-h-[52vh] flex-col gap-1 overflow-y-auto p-0.5">
        <SectionLabel>Same address</SectionLabel>
        {same.length ? same.map((p) => row(p, 0, projectId, true)) : <li className="px-1 text-[12.5px] text-ink-2">No other page in this project has this address any more.</li>}
      </ul>
    );
  return (
    <ul data-testid="merge-targets" className="flex max-h-[52vh] flex-col gap-1 overflow-y-auto p-0.5">
      {same.length > 0 && (
        <>
          <SectionLabel>Same address</SectionLabel>
          {same.map((p) => row(p, 0, projectId, true))}
        </>
      )}
      <SectionLabel>In this project</SectionLabel>
      {level(null, 0)}
      <OtherProjects projectId={projectId} source={source} chosen={chosen} onPick={onPick} />
    </ul>
  );
}

/** The other projects the caller can edit, each opened on demand with its pages (by folder path). */
function OtherProjects({ projectId, source, chosen, onPick }: { projectId: string; source: PublicReview; chosen: string | null; onPick: (c: Candidate & { project_id: string }) => void }) {
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [pages, setPages] = useState<Record<string, (Candidate & { folder_path: string[] })[] | string>>({});
  useEffect(() => {
    let live = true;
    api
      .listProjects()
      .then(({ projects: all }) => live && setProjects(all.filter((p) => p.role !== "view" && p.id !== projectId)))
      .catch(() => live && setProjects([]));
    return () => {
      live = false;
    };
  }, [projectId]);
  function expand(pid: string) {
    setOpen((o) => (o === pid ? null : pid));
    if (pages[pid]) return;
    api.pages
      .index(pid)
      .then((ix) => setPages((p) => ({ ...p, [pid]: ix.pages.map((r) => ({ ...r, kind: r.kind })) })))
      .catch((e: Error) => setPages((p) => ({ ...p, [pid]: e.message })));
  }
  if (!projects?.length) return null;
  const key = pageKey(source.url);
  return (
    <>
      <SectionLabel>Other projects</SectionLabel>
      {projects.map((p) => {
        const list = pages[p.id];
        const sorted = Array.isArray(list) ? [...list].sort((a, b) => a.folder_path.join("/").localeCompare(b.folder_path.join("/")) || a.title.localeCompare(b.title)) : [];
        const shown = withStates(
          sorted.filter((r) => r.kind !== "state"),
          sorted,
        );
        return (
          <FolderRow key={p.id} name={p.name} depth={0} open={open === p.id} onToggle={() => expand(p.id)}>
            {typeof list === "string" ? (
              <li className="px-8 py-1 text-[12px] text-red-ink">{list}</li>
            ) : !list ? (
              <li className="mx-8 h-8 animate-pulse rounded-lg bg-hover" />
            ) : shown.length === 0 ? (
              <li className="px-8 py-1 text-[12px] text-ink-3">No pages yet.</li>
            ) : (
              shown.map((r, i) => {
                const why = whyNot(r, [source]);
                const heading = r.kind !== "state" && r.folder_path.join(" › ");
                const prev = shown.slice(0, i).findLast((x) => x.kind !== "state");
                return (
                  <Fragment key={r.id}>
                    {heading && (!prev || prev.folder_path.join(" › ") !== heading) && <li className="truncate pl-8 pt-1 text-[11.5px] text-ink-3">{heading}</li>}
                    <PageRow c={r} depth={r.kind === "state" ? 2 : 1} checked={chosen === r.id} note={why?.note} hint={why?.hint} sameAddress={!why && Boolean(key) && pageKey(r.url) === key} onPick={() => onPick({ ...r, project_id: p.id })} />
                  </Fragment>
                );
              })
            )}
          </FolderRow>
        );
      })}
    </>
  );
}

/**
 * "Moved away": each merged page — where it went, what moved and stayed; Undo
 * merge, and Delete permanently for admins (and whoever added it) — and each
 * page moved to another project, with Undo move.
 */
export function MovedAwayDialog({ projectId, onClose, onChanged }: { projectId: string; onClose: () => void; onChanged: () => void }) {
  // fetched when the dialog opens (the project page only knows how many there are), and after each change here
  const [pages, setPages] = useState<MergedPage[] | null>(null);
  const [moved, setMoved] = useState<MovedAway[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let live = true;
    mergeApi
      .list(projectId)
      .then((r) => {
        if (!live) return;
        setPages(r.pages);
        setMoved(r.moved);
      })
      .catch((e: Error) => live && setLoadError(e.message));
    return () => {
      live = false;
    };
  }, [projectId, version]);
  const changed = () => {
    setVersion((v) => v + 1);
    onChanged();
  };
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [note, setNote] = useState<{ id: string; text: string; error?: boolean } | null>(null);

  async function undo(p: MergedPage) {
    if (!p.merge) return;
    setBusy(p.id);
    setNote(null);
    try {
      const { merge: m } = await mergeApi.undo(p.merge.id);
      void announceMerge({ source: m.source_id, target: m.target_id, undone: true });
      const back = m.undone ? movesList({ comments: m.undone.comments.length, replies: 0, drawings: m.undone.shapes.length, copy: m.undone.text_edits.length, states: m.undone.states.length }) : "";
      setNote({ id: p.id, text: `“${p.title}” is a page of the project again${back ? `, with ${back}` : ""}.` });
      changed();
    } catch (e) {
      setNote({ id: p.id, text: (e as Error).message, error: true });
    }
    setBusy(null);
  }

  async function moveBack(m: MovedAway) {
    setBusy(m.id);
    setNote(null);
    try {
      const { merge } = await mergeApi.undo(m.id);
      setNote({ id: m.id, text: undoneSentence(merge, m.page.title, "this project") });
      changed();
    } catch (e) {
      setNote({ id: m.id, text: (e as Error).message, error: true });
    }
    setBusy(null);
  }

  async function purge(p: MergedPage) {
    setBusy(p.id);
    setNote(null);
    try {
      await api.deleteReview(p.id);
      setConfirming(null);
      setNote({ id: p.id, text: `“${p.title}” was deleted.` });
      changed();
    } catch (e) {
      setNote({ id: p.id, text: (e as Error).message, error: true });
    }
    setBusy(null);
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent title="Moved away" description="Pages whose markup was merged into another page — kept here until you undo the merge or delete them — and pages moved to another project." width={540}>
        {note && !pages?.some((p) => p.id === note.id) && !moved.some((m) => m.id === note.id) && (
          <p role="status" className={cn("mb-2 text-[12.5px]", note.error ? "text-red-ink" : "text-ink-2")}>
            {note.text}
          </p>
        )}
        {loadError ? (
          <p role="alert" className="text-[13px] text-red-ink">
            {loadError}
          </p>
        ) : !pages ? (
          <div className="h-16 animate-pulse rounded-lg bg-hover" />
        ) : pages.length === 0 && moved.length === 0 ? (
          <p className="text-[13px] text-ink-2">Nothing moved away is left to undo.</p>
        ) : (
          <ul data-testid="merged-pages" className="flex max-h-[60vh] flex-col gap-2 overflow-y-auto p-0.5">
            {moved.map((m) => (
              <li key={m.id} data-testid="moved-page" data-review-id={m.page.id} className="flex flex-col gap-1.5 rounded-lg px-3 py-2.5 hairline">
                <div className="flex min-w-0 items-start gap-2.5">
                  <div className="mt-0.5 h-9 w-14 shrink-0 overflow-hidden rounded bg-hover">
                    {m.page.thumbnail_url && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={m.page.thumbnail_url} alt="" className="h-full w-full object-cover object-top opacity-80" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-medium text-ink">{m.page.title}</div>
                    <div className="truncate text-[11.5px] text-ink-3">{m.page.address}</div>
                  </div>
                </div>
                <p className="text-[12.5px] leading-snug text-ink-2">
                  Moved {timeAgo(m.at)}
                  {m.by ? ` by ${m.by}` : ""} to{" "}
                  {m.to.project_name ? (
                    <Link href={`/p/${m.to.project_id}`} className="text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink">
                      {m.to.project_name}
                    </Link>
                  ) : (
                    "a project you don't have access to"
                  )}
                  , with everything on it.
                </p>
                {m.undo_note && <p className="text-[12px] text-ink-3">{m.undo_note}</p>}
                {note?.id === m.id && (
                  <p role="status" className={cn("text-[12.5px]", note.error ? "text-red-ink" : "text-ink-2")}>
                    {note.text}
                  </p>
                )}
                {m.can_undo && (
                  <div className="flex justify-end">
                    <Button size="sm" disabled={busy === m.id} onClick={() => void moveBack(m)}>
                      <Undo2 size={13} /> {busy === m.id ? "Moving back…" : "Undo move"}
                    </Button>
                  </div>
                )}
              </li>
            ))}
            {pages.map((p) => {
              const moved = p.merge ? movesList({ ...p.merge.moved, replies: 0 }) : "";
              const left = movesList({ comments: p.left.comments, replies: 0, drawings: 0, copy: p.left.copy, states: 0 });
              return (
                <li key={p.id} data-testid="merged-page" data-review-id={p.id} className="flex flex-col gap-1.5 rounded-lg px-3 py-2.5 hairline">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <div className="mt-0.5 h-9 w-14 shrink-0 overflow-hidden rounded bg-hover">
                      {p.thumbnail_url && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={p.thumbnail_url} alt="" className="h-full w-full object-cover object-top opacity-80" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-medium text-ink">{p.title}</div>
                      <div className="truncate text-[11.5px] text-ink-3">{p.address}</div>
                    </div>
                  </div>
                  <p className="text-[12.5px] leading-snug text-ink-2">
                    Merged
                    {p.merge && ` ${timeAgo(p.merge.at)}${p.merge.by ? ` by ${p.merge.by}` : ""}`}
                    {p.target && (
                      <>
                        {" "}into{" "}
                        <Link href={`/r/${p.target.id}`} className="text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink">
                          {p.target.title}
                        </Link>
                        {!p.target.same_project && ` (in “${p.target.project_name}”)`}
                      </>
                    )}
                    {moved && ` · moved ${moved}`}
                    {left && <> · stayed here: {left}</>}
                  </p>
                  {p.target_missing === "deleted" && (
                    <p className="text-[12px] leading-snug text-ink-3">The page it went into was deleted since, with what was moved onto it. Undo brings this page back with what stayed on it.</p>
                  )}
                  {p.target_missing === "elsewhere" && <p className="text-[12px] leading-snug text-ink-3">It went into a page in another project you don&apos;t have access to.</p>}
                  {p.undo_note && <p className="text-[12px] text-ink-3">{p.undo_note}</p>}
                  {note?.id === p.id && (
                    <p role="status" className={cn("text-[12.5px]", note.error ? "text-red-ink" : "text-ink-2")}>
                      {note.text}
                    </p>
                  )}
                  {confirming === p.id ? (
                    <div data-testid="purge-confirm" className="mt-1 flex flex-col gap-2 rounded-lg bg-red-soft px-3 py-2.5 text-[12.5px] text-ink">
                      <p>
                        Delete “{p.title}” for good?{" "}
                        {left ? `What stayed on it — ${left} — is deleted with it. ` : ""}
                        {p.target ? `What was merged into “${p.target.title}” stays there. ` : ""}This can&apos;t be undone.
                      </p>
                      <div className="flex justify-end gap-2">
                        <Button size="sm" variant="secondary" disabled={busy === p.id} onClick={() => setConfirming(null)}>
                          Cancel
                        </Button>
                        <Button size="sm" variant="danger" disabled={busy === p.id} onClick={() => void purge(p)}>
                          Delete permanently
                        </Button>
                      </div>
                    </div>
                  ) : (
                    (p.can_undo || p.can_delete) && (
                      <div className="flex flex-wrap justify-end gap-2">
                        {p.can_delete && (
                          <Button size="sm" variant="ghost" className="text-ink-3 hover:text-red" disabled={busy === p.id} onClick={() => setConfirming(p.id)}>
                            Delete permanently…
                          </Button>
                        )}
                        {p.can_undo && (
                          <Button size="sm" disabled={busy === p.id} onClick={() => void undo(p)}>
                            <Undo2 size={13} /> {busy === p.id ? "Undoing…" : "Undo merge"}
                          </Button>
                        )}
                      </div>
                    )
                  )}
                </li>
              );
            })}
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

/** Right after a merge, by the selection bar: what happened, Undo, and the way to the page that has everything now. */
export function MergeDone({ outcome, onUndo, onDismiss }: { outcome: MergeOutcome; onUndo: () => void; onDismiss: () => void }) {
  const [busy, setBusy] = useState(false);
  const one = outcome.merges.length === 1;
  return (
    <div role="status" data-testid="merge-done" className="toast-in pointer-events-auto flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-panel py-1.5 pl-3 pr-1.5 text-[12.5px] text-ink shadow-pop hairline">
      <span className="min-w-0 py-1">
        Merged {one ? `“${outcome.merges[0].sourceTitle}”` : plural(outcome.merges.length, "page")} into “{outcome.target.title}”.
      </span>
      <span className="flex items-center gap-1">
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            onUndo();
          }}
        >
          <Undo2 size={13} /> {busy ? "Undoing…" : "Undo"}
        </Button>
        <Link href={`/r/${outcome.target.id}`} className="inline-flex h-7 max-w-[14rem] items-center truncate rounded-md px-2.5 text-[12px] font-medium text-ink-2 hover:bg-hover hover:text-ink">
          <span className="truncate">Open “{outcome.target.title}”</span>
        </Link>
        <IconButton size="sm" onClick={onDismiss} aria-label="Dismiss">
          <X size={13} />
        </IconButton>
      </span>
    </div>
  );
}
