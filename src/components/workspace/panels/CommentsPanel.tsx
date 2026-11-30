"use client";

import { useMemo, useState } from "react";
import {
  ArrowDownUp,
  Film,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  Filter,
  Image as ImageIcon,
  Mail,
  MailOpen,
  MessageSquare,
  Monitor,
  Settings,
  Smartphone,
  Tablet,
  Unlink,
} from "lucide-react";
import {
  Avatar,
  Button,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
  Tip,
} from "@/components/ui/primitives";
import {
  isPending,
  isUnread,
  repliesOf,
  threadRoots,
  useStore,
  type CommentFilter,
  type CommentSort,
} from "@/lib/store";
import { frame } from "@/lib/frame/controller";
import { placePreview } from "@/lib/pages/resolve";
import { canAddPages, showFrozen } from "@/lib/pages/session";
import { mentionsIn, plainText } from "@/components/comments/CommentBody";
import type { Comment } from "@/lib/types";
import { cn, timeAgo } from "@/lib/util";
import { toJiraCsv } from "@/lib/export";
import { showsAt, viewportLabel } from "@/lib/viewports";
import { isDevComment } from "@/lib/figma/dev";
import { categoryOf } from "@/lib/figma/categories";
import { devCommentShown } from "@/lib/settings";
import { openSettings } from "@/components/settings/SettingsDialog";
import { ArrivalsLine } from "@/components/workspace/ArrivalsLine";

function VpIcon({ w }: { w: number }) {
  const I = w >= 1200 ? Monitor : w >= 700 ? Tablet : Smartphone;
  return <I size={11} />;
}

function Tile({
  c,
  active,
  unread,
  replies,
  onClick,
  onToggleRead,
}: {
  c: Comment;
  active: boolean;
  unread: boolean;
  replies: number;
  onClick: () => void;
  onToggleRead: () => void;
}) {
  const text = plainText(c.body).trim();
  return (
    <div className="group/tile relative">
      <button
        type="button"
        onClick={onClick}
        className={cn(
          "relative flex w-full flex-col gap-1 rounded-lg px-2.5 py-2 text-left transition-colors",
          active ? "bg-panel shadow-pop hairline" : "hover:bg-hover",
        )}
      >
        <div className="flex items-center gap-2 pr-6">
          <Avatar
            name={c.author_name}
            color={c.resolved ? "#1f9d55" : c.author_color}
            size={18}
          />
          {isDevComment(c) ? (
            // the category says more than the author (always "Figma compare", still on the avatar's tooltip)
            <span
              className="min-w-0 truncate rounded bg-[#7c3aed]/12 px-1.5 py-px text-[10.5px] font-semibold text-[#7c3aed]"
              title={`Developer comment from Compare with Figma · ${c.anchor?.dev?.rule ?? "dev"}`}
              data-dev-category={c.anchor?.dev ? categoryOf(c.anchor.dev.rule).id : "dev"}
            >
              {c.anchor?.dev ? categoryOf(c.anchor.dev.rule).label : "Dev"}
            </span>
          ) : (
            <span
              className={cn(
                "truncate text-[12px] text-ink",
                unread ? "font-bold" : "font-semibold",
              )}
            >
              {c.author_name}
            </span>
          )}
          <span className="shrink-0 whitespace-nowrap text-[11px] text-ink-3">
            {timeAgo(c.created_at)}
          </span>
          <div className="flex-1" />
          {c.resolved && <Check size={13} className="text-green" />}
        </div>
        {c.title && (
          <div className="truncate text-[12.5px] font-semibold text-ink">
            {c.title}
          </div>
        )}
        <div
          className={cn(
            c.title ? "line-clamp-1" : "line-clamp-2",
            "text-[12.5px] leading-[1.4]",
            c.resolved ? "text-ink-2" : "text-ink",
          )}
        >
          {text ||
            (c.attachments?.length ? (
              <span className="inline-flex items-center gap-1 text-ink-3">
                {c.attachments.some((a) => a.kind === "video") ? <Film size={12} /> : <ImageIcon size={12} />}
                {c.attachments.some((a) => a.kind === "video") ? "Recording" : "Image"}
              </span>
            ) : (
              <span className="text-ink-3">(empty)</span>
            ))}
        </div>
        <div className="flex items-center gap-2 text-[10.5px] text-ink-3">
          <span className="mono inline-flex items-center gap-1">
            <VpIcon w={c.viewport_width} /> {viewportLabel(c)}
          </span>
          {c.anchor?.element_label ? (
            <span className="mono truncate" title={c.anchor.element_label}>
              {c.anchor.element_label.split(" › ").pop()}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1">
              <Unlink size={10} /> loose
            </span>
          )}
          {replies > 0 && (
            <span className="inline-flex items-center gap-1">
              <MessageSquare size={10} /> {replies}
            </span>
          )}
          {c.attachments?.filter((a) => a.kind !== "video").length > 0 && (
            <span className="inline-flex items-center gap-1">
              <ImageIcon size={10} /> {c.attachments.filter((a) => a.kind !== "video").length}
            </span>
          )}
          {c.attachments?.some((a) => a.kind === "video") && (
            <span className="inline-flex items-center gap-1 text-red" title="Has a screen recording">
              <Film size={10} /> {c.attachments.filter((a) => a.kind === "video").length}
            </span>
          )}
        </div>
      </button>
      {/* unread dot; on hover it becomes the read/unread toggle */}
      <Tip label={unread ? "Mark as read" : "Mark as unread"} side="left">
        <button
          type="button"
          aria-label={unread ? "Mark as read" : "Mark as unread"}
          onClick={(e) => {
            e.stopPropagation();
            onToggleRead();
          }}
          className={cn(
            "absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded-md text-ink-3 transition-opacity hover:bg-active hover:text-ink",
            unread
              ? "opacity-100"
              : "opacity-0 focus-visible:opacity-100 group-hover/tile:opacity-100",
          )}
        >
          <span
            className={cn(
              "h-2 w-2 rounded-full bg-red",
              unread ? "group-hover/tile:hidden" : "hidden",
            )}
          />
          <span
            className={cn(unread ? "hidden group-hover/tile:block" : "block")}
          >
            {unread ? <MailOpen size={12} /> : <Mail size={12} />}
          </span>
        </button>
      </Tip>
    </div>
  );
}

export function CommentsPanel() {
  const comments = useStore((s) => s.comments);
  const textEditCount = useStore((s) => s.textEdits.length);
  const viewer = useStore((s) => s.viewer);
  const review = useStore((s) => s.review);
  const activeThread = useStore((s) => s.activeThread);
  const readAt = useStore((s) => s.readAt);
  const filter = useStore((s) => s.commentFilter);
  const sort = useStore((s) => s.commentSort);
  const viewport = useStore((s) => s.viewport);
  const showResolved = useStore((s) => s.showResolved);
  const set = useStore((s) => s.set);
  const markRead = useStore((s) => s.markRead);
  const markUnread = useStore((s) => s.markUnread);
  const markAllRead = useStore((s) => s.markAllRead);
  const toast = useStore((s) => s.toast);
  const showDevComments = useStore((s) => s.showDevComments);
  const settings = useStore((s) => s.settings);
  const index = useStore((s) => s.pageIndex);
  const autoPages = useStore((s) => s.autoPages);
  const navigatedAway = useStore((s) => s.navigatedAway);
  const autoStop = useStore((s) => s.autoStop);
  // viewers and view-only links read comments, they don't write them: no "Press C" and no "+ Comment"
  const canComment = useStore((s) => !s.viewOnly && s.home?.role !== "view");
  // the frame is on an address whose page isn't known yet (the project's pages are still loading)
  const undecided = useStore((s) => s.autoPages && s.frameReady && !s.navigatedAway && s.frameOwner !== s.review?.id);
  // (not while the frame is on another website: nothing is added there)
  const notAdded = isPending(review) && !navigatedAway;
  // where the first comment files a page Auto pages hasn't added yet — the server decides; this is what it will most likely say
  const addsTo = notAdded && review && index ? [index.project.name, ...placePreview(index.folders, review.url)].filter(Boolean).join(" › ") : null;
  const [openResolved, setOpenResolved] = useState(true);
  const [onlyViewport, setOnlyViewport] = useState(false);
  // every developer thread on the page, and how many the account's category / severity choice lets through
  const { devCount, devShown } = useMemo(() => {
    const dev = comments.filter((c) => c.parent_id === null && isDevComment(c));
    return { devCount: dev.length, devShown: dev.filter((c) => devCommentShown(c.anchor?.dev, settings)).length };
  }, [comments, settings]);

  const threads = useMemo(() => {
    const roots = threadRoots(comments)
      .filter((c) => showDevComments || filter === "dev" || !isDevComment(c))
      .filter((c) => !isDevComment(c) || devCommentShown(c.anchor?.dev, settings))
      .filter((c) => !onlyViewport || showsAt(c, viewport))
      .map((c) => {
        const replies = repliesOf(comments, c.id);
        const all = [c, ...replies];
        const last = all.reduce(
          (m, x) => (x.created_at > m ? x.created_at : m),
          "",
        );
        const others = all.some((x) => x.author_id !== viewer.user_id);
        const unread = isUnread(readAt, c.id, last, others);
        const mentionsMe =
          Boolean(viewer.name) &&
          all.some((x) => mentionsIn(x.body).includes(viewer.name));
        return {
          c,
          replies: replies.length,
          last,
          unread,
          mentionsMe,
          mine: all.some((x) => x.author_id === viewer.user_id),
        };
      })
      .filter((t) =>
        filter === "mine"
          ? t.mine
          : filter === "mentions"
            ? t.mentionsMe
            : filter === "unread"
              ? t.unread
              : filter === "dev"
                ? isDevComment(t.c)
                : true,
      );
    const cmp = (a: (typeof roots)[number], b: (typeof roots)[number]) =>
      sort === "oldest"
        ? a.c.created_at.localeCompare(b.c.created_at)
        : sort === "unread"
          ? Number(b.unread) - Number(a.unread) || b.last.localeCompare(a.last)
          : b.last.localeCompare(a.last);
    return roots.sort(cmp);
  }, [comments, viewer.name, viewer.user_id, readAt, filter, sort, onlyViewport, viewport, showDevComments, settings]);

  const pending = threads.filter((t) => !t.c.resolved);
  const resolved = threads.filter((t) => t.c.resolved);
  const unreadCount = threads.filter((t) => t.unread).length;

  const toggleRead = (t: { c: Comment; unread: boolean }) =>
    t.unread ? markRead(t.c.id) : markUnread(t.c.id);

  function open(c: Comment) {
    set({
      activeThread: c.id,
      draft: null,
      viewport: showsAt(c, viewport) ? viewport : c.viewport_width,
      showResolved: c.resolved ? true : useStore.getState().showResolved,
    });
    if (c.anchor) {
      const pos = frame().resolveAnchor(c.anchor);
      frame().scrollToPage(pos.y);
    }
  }

  return (
    <div className="flex h-full flex-col">
      {/* toolbar */}
      <div className="flex items-center gap-1 border-b border-line px-2 py-1.5">
        <Menu>
          <MenuTrigger asChild>
            <button
              type="button"
              className={cn(
                "flex h-7 items-center gap-1 rounded-md px-2 text-[12px] hover:bg-hover",
                filter !== "all" && "bg-active font-medium",
              )}
            >
              <Filter size={12} />
              {filter === "all"
                ? "All"
                : filter === "mine"
                  ? "Mine"
                  : filter === "mentions"
                    ? "Mentions"
                    : filter === "dev"
                      ? "Developer"
                      : "Unread"}
              <ChevronDown size={12} className="text-ink-3" />
            </button>
          </MenuTrigger>
          <MenuContent align="start">
            <MenuLabel>Show</MenuLabel>
            <MenuRadioGroup
              value={filter}
              onValueChange={(v) => set({ commentFilter: v as CommentFilter })}
            >
              {(["all", "unread", "mine", "mentions", "dev"] as const).map((v) => (
                <MenuRadioItem
                  key={v}
                  value={v}
                  className="flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-[12.5px] outline-none data-[highlighted]:bg-hover"
                >
                  <span className="w-3 text-blue">
                    {filter === v ? "•" : ""}
                  </span>
                  {v === "all"
                    ? "All comments"
                    : v === "unread"
                      ? "Unread"
                      : v === "mine"
                        ? "My threads"
                        : v === "dev"
                          ? "Developer comments (Figma)"
                          : "Mentions me"}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
            <MenuLabel>Viewport</MenuLabel>
            <MenuItem onSelect={() => setOnlyViewport((v) => !v)}>
              <span className="w-3 text-blue">{onlyViewport ? "•" : ""}</span>{" "}
              Only current ({viewport}px)
            </MenuItem>
          </MenuContent>
        </Menu>
        <Menu>
          <MenuTrigger asChild>
            <button
              type="button"
              className="flex h-7 items-center gap-1 rounded-md px-2 text-[12px] hover:bg-hover"
            >
              <ArrowDownUp size={12} />
              {sort === "newest"
                ? "Newest"
                : sort === "oldest"
                  ? "Oldest"
                  : "Unread first"}
            </button>
          </MenuTrigger>
          <MenuContent align="start">
            <MenuRadioGroup
              value={sort}
              onValueChange={(v) => set({ commentSort: v as CommentSort })}
            >
              {(["newest", "oldest", "unread"] as const).map((v) => (
                <MenuRadioItem
                  key={v}
                  value={v}
                  className="flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-[12.5px] outline-none data-[highlighted]:bg-hover"
                >
                  <span className="w-3 text-blue">{sort === v ? "•" : ""}</span>
                  {v === "newest"
                    ? "Newest activity"
                    : v === "oldest"
                      ? "Oldest first"
                      : "Unread first"}
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuContent>
        </Menu>
        <div className="flex-1" />
        {review && (
          <Tip label="Download Jira CSV" side="bottom">
            <IconButton
              size="sm"
              disabled={!threads.length && !textEditCount}
              onClick={() => {
                // copy changes ride along as their own rows
                const csv = toJiraCsv(review, comments, location.origin, {}, useStore.getState().textEdits);
                const a = document.createElement("a");
                a.href = URL.createObjectURL(
                  new Blob([csv], { type: "text/csv;charset=utf-8" }),
                );
                a.download = `${review.title.replace(/[^\w.-]+/g, "-").slice(0, 60)}-jira.csv`;
                a.click();
              }}
            >
              <Download size={14} />
            </IconButton>
          </Tip>
        )}
      </div>

      {(autoStop || undecided) && (
        <div role="status" className="mx-3 mt-2 flex items-center gap-2 rounded-md bg-hover px-2.5 py-2 text-[12px] leading-snug text-ink-2">
          <span className="min-w-0 flex-1">
            {!autoStop
              ? "Looking this address up in the project…"
              : autoStop.kind === "frozen-live"
                ? "Comments for this page are on its frozen version."
                : "You're on another website — nothing is added here, and these comments belong to the last page."}
          </span>
          {autoStop?.kind === "frozen-live" && (
            <button type="button" onClick={showFrozen} className="shrink-0 text-[11.5px] font-medium text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink">
              Show frozen version
            </button>
          )}
        </div>
      )}
      <ArrivalsLine />
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-2">
        {threads.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
            <MessageSquare size={22} className="text-ink-3" />
            <p className="text-[12.5px] text-ink-2">
              {comments.length === 0 && notAdded
                ? autoPages && canAddPages()
                  ? `Your first comment adds this page to ${addsTo || "the project"}.`
                  : "No comments on this page yet."
                : comments.length === 0
                ? "No comments yet."
                : filter === "dev" && devCount > 0 && devShown === 0
                  ? `All ${devCount} developer comment${devCount === 1 ? " is" : "s are"} hidden by your settings.`
                  : "Nothing matches this filter."}
            </p>
            {comments.length > 0 && filter === "dev" && devCount > 0 && devShown === 0 && (
              <button type="button" onClick={openSettings} className="text-[11.5px] text-[#7c3aed] underline decoration-[#7c3aed]/40 underline-offset-2 hover:text-ink">
                Choose which to show in Settings
              </button>
            )}
            {canComment && comments.length === 0 && !autoStop && !undecided && !(notAdded && !(autoPages && canAddPages())) && (
              <p className="text-[11.5px] leading-relaxed text-ink-3">
                Press <span className="kbd">C</span> and click anywhere on the
                page to leave one. Drag to comment on an area.
              </p>
            )}
          </div>
        ) : (
          <>
            <SectionHeader
              label="Pending"
              count={pending.length}
              extra={
                unreadCount ? (
                  <button
                    type="button"
                    onClick={() => {
                      markAllRead();
                      toast("All threads marked as read.", "success");
                    }}
                    className="rounded px-1 text-red normal-case tracking-normal hover:bg-hover"
                    title="Mark every thread on this page as read"
                  >
                    {unreadCount} unread · mark all read
                  </button>
                ) : undefined
              }
            />
            {pending.length === 0 && (
              <p className="px-2.5 py-2 text-[12px] text-ink-3">
                All caught up.
              </p>
            )}
            <div className="flex flex-col gap-0.5">
              {pending.map((t) => (
                <Tile
                  key={t.c.id}
                  c={t.c}
                  active={activeThread === t.c.id}
                  unread={t.unread}
                  replies={t.replies}
                  onClick={() => open(t.c)}
                  onToggleRead={() => toggleRead(t)}
                />
              ))}
            </div>
            {resolved.length > 0 && (
              <>
                <button
                  type="button"
                  onClick={() => setOpenResolved((v) => !v)}
                  className="mt-3 flex w-full items-center"
                >
                  <SectionHeader
                    label="Resolved"
                    count={resolved.length}
                    chevron={
                      openResolved ? (
                        <ChevronDown size={12} />
                      ) : (
                        <ChevronRight size={12} />
                      )
                    }
                  />
                </button>
                {openResolved && (
                  <div className="flex flex-col gap-0.5 opacity-80">
                    {resolved.map((t) => (
                      <Tile
                        key={t.c.id}
                        c={t.c}
                        active={activeThread === t.c.id}
                        unread={t.unread}
                        replies={t.replies}
                        onClick={() => open(t.c)}
                        onToggleRead={() => toggleRead(t)}
                      />
                    ))}
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>

      <div className="flex items-center gap-2 border-t border-line px-3 py-1.5 text-[11px] text-ink-3">
        {/* the two toggles stack: side by side they no longer fit once the count reads "14 of 21" */}
        <div className="flex min-w-0 flex-col gap-0.5">
          <label className="flex cursor-pointer items-center gap-1.5 whitespace-nowrap">
            <input
              type="checkbox"
              className="accent-ink"
              checked={showResolved}
              onChange={(e) => set({ showResolved: e.target.checked })}
            />
            Resolved pins on canvas
          </label>
          {devCount > 0 && (
            <div className="flex items-center gap-1">
              <label className="flex cursor-pointer items-center gap-1.5 whitespace-nowrap" title="Comments generated by Compare with Figma">
                <input
                  type="checkbox"
                  className="accent-[#7c3aed]"
                  checked={showDevComments}
                  onChange={(e) => set({ showDevComments: e.target.checked, commentFilter: !e.target.checked && filter === "dev" ? "all" : filter })}
                />
                <span className="text-[#7c3aed]">Developer comments</span> ({showDevComments && devShown !== devCount ? `${devShown} of ${devCount}` : devCount})
              </label>
              <Tip label="Which developer comments to show" side="top">
                <IconButton size="sm" className="h-5 w-5" aria-label="Which developer comments to show" onClick={openSettings}>
                  <Settings size={12} />
                </IconButton>
              </Tip>
            </div>
          )}
        </div>
        {canComment && (
          <Button size="sm" variant="ghost" className="ml-auto shrink-0" onClick={() => set({ mode: "comment" })}>
            + Comment <span className="kbd ml-1">C</span>
          </Button>
        )}
      </div>
    </div>
  );
}

function SectionHeader({
  label,
  count,
  extra,
  chevron,
}: {
  label: string;
  count: number;
  extra?: React.ReactNode;
  chevron?: React.ReactNode;
}) {
  return (
    <div className="flex w-full items-center gap-1.5 px-2.5 pb-1.5 pt-1 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-ink-3">
      {chevron}
      {label}
      <span className="num rounded-full bg-hover px-1.5 py-px text-[10px] normal-case tracking-normal text-ink-2">
        {count}
      </span>
      {extra && (
        <span className="ml-auto normal-case tracking-normal">{extra}</span>
      )}
    </div>
  );
}
