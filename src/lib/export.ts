import type { Comment, TextEdit } from "./types";
import { handoffText, STATUS_LABEL } from "./text-edits/format";
import { KIND_LABEL, kindsInRange, viewportExportLabel, viewportRange } from "./viewports";
import type { PublicReview } from "./review";

/* ─── shared ─────────────────────────────────────────────────────────────── */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Jira's default import date format: dd/MMM/yy h:mm a */
export function jiraDate(iso: string): string {
  const d = new Date(iso);
  const dd = String(d.getDate()).padStart(2, "0");
  const mon = MONTHS[d.getMonth()];
  const yy = String(d.getFullYear()).slice(-2);
  let h = d.getHours();
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12 || 12;
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${dd}/${mon}/${yy} ${h}:${mm} ${ampm}`;
}

/** Mentions are stored as `@[Name]`; exports show them as `@Name`. */
export function plain(text: string): string {
  return text.replace(/@\[([^\]]+)\]/g, "@$1");
}

/**
 * One CSV cell. A cell starting with = + - @ (or a tab / carriage return)
 * would be a formula to Excel and Sheets — titles, labels and names are typed
 * by users — so it gets a leading apostrophe, which spreadsheets show as text.
 */
export function csvCell(v: string | number | null | undefined): string {
  let s = v == null ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export interface ThreadBundle {
  root: Comment;
  replies: Comment[];
}

export function bundle(comments: Comment[]): ThreadBundle[] {
  const roots = comments.filter((c) => !c.parent_id).sort((a, b) => a.created_at.localeCompare(b.created_at));
  return roots.map((root) => ({
    root,
    replies: comments.filter((c) => c.parent_id === root.id).sort((a, b) => a.created_at.localeCompare(b.created_at)),
  }));
}

/** Where a copy edit opens in Redline: its page, with the Copy tab on that edit. */
export function copyEditLink(origin: string, reviewId: string, edit: Pick<TextEdit, "id">): string {
  return `${origin}/r/${reviewId}?copy=${edit.id}`;
}

/* ─── Jira CSV ───────────────────────────────────────────────────────────── */

/** The Jira summary: the thread's title, or an auto-generated one from the first line. */
export function jiraSummary(review: PublicReview, root: Comment, statePrefix?: string): string {
  // a saved state's threads always say whose state they are: "[Shop › Cart open] …"
  if (root.title) return statePrefix ? `[${statePrefix}] ${root.title}` : root.title;
  if (statePrefix) return jiraSummary({ ...review, title: statePrefix }, root);
  const firstLine = plain(root.body).split("\n")[0].trim() || (root.attachments?.some((a) => a.kind === "video") ? "Screen recording" : root.attachments?.length ? "Image comment" : "Comment");
  return `[${review.title}] ${firstLine.length > 110 ? firstLine.slice(0, 107) + "…" : firstLine}`;
}

/** Public URL of an attachment (served by /api/attachments — Jira downloads it from here). */
export function attachmentUrl(origin: string, comment: Comment, att: Comment["attachments"][number]): string {
  return `${origin}/api/attachments/${comment.id}/${att.id}`;
}

/**
 * Jira's CSV importer takes attachments as "dd/MMM/yy h:mm a;author;filename;url"
 * (or a bare URL) in one or more "Attachment" columns and downloads each file
 * from the URL while importing.
 */
function jiraAttachment(origin: string, c: Comment, att: Comment["attachments"][number]): string {
  if (att.kind === "video") {
    const vext = /\.mp4(\?|$)/i.test(att.url) ? "mp4" : "webm";
    const vbase = (att.name || "recording").replace(/[^\w.-]+/g, "-").replace(/\.[^.]+$/, "") || "recording";
    return `${jiraDate(c.created_at)};${c.author_name};${vbase}.${vext};${absolute(origin, att.url)}`;
  }
  const ext = att.url.startsWith("data:image/png") ? "png" : att.url.startsWith("data:image/webp") ? "webp" : /\.png(\?|$)/i.test(att.url) ? "png" : "jpg";
  const base = (att.name || "image").replace(/[^\w.-]+/g, "-").replace(/\.[^.]+$/, "") || "image";
  return `${jiraDate(c.created_at)};${c.author_name};${base}.${ext};${fileUrl(origin, c, att)}`;
}

/** Storage URLs are absolute in production; the local adapter serves relative ones. */
function absolute(origin: string, url: string): string {
  return url.startsWith("/") ? origin + url : url;
}

/**
 * A downloadable absolute URL for any attachment: files already in storage are
 * public; inline (older) data: images are served by /api/attachments.
 */
export function fileUrl(origin: string, c: Comment, att: Comment["attachments"][number]): string {
  if (/^https?:\/\//i.test(att.url)) return att.url;
  if (att.url.startsWith("/")) return absolute(origin, att.url);
  return attachmentUrl(origin, c, att);
}

/** Order of threads in the CSV = numbering of the markers on the rendered screenshots. */
export function threadOrder(comments: Comment[]): Comment[] {
  return bundle(comments).map((t) => t.root);
}

/** A saved state (tab) of the exported page, with its markup — exported after the page's own rows. */
export interface StateExport {
  review: PublicReview;
  comments: Comment[];
  textEdits: TextEdit[];
}

/**
 * One row per thread in the shape Jira Cloud's CSV importer maps directly:
 * Summary, Description, Issue Type, Priority, Status, Labels (×2), Reporter,
 * Created, Comment (×N, "date;author;body"), Attachment (×N), plus extra
 * columns you can map to custom fields or skip. Copy edits follow the
 * threads, one row each, labelled `copy-change`.
 */
export function toJiraCsv(review: PublicReview, comments: Comment[], origin: string, screenshots: Record<string, string> = {}, textEdits: TextEdit[] = [], states: StateExport[] = []): string {
  const parts = [{ review, comments, textEdits, prefix: undefined as string | undefined }, ...states.map((x) => ({ ...x, prefix: `${review.title} › ${x.review.title}` }))];
  const threads = parts.flatMap((part) => bundle(part.comments).map((t) => ({ ...t, part })));
  const maxReplies = Math.max(0, ...threads.map((t) => t.replies.length));
  const attachmentsOf = ({ root, replies }: ThreadBundle) => {
    // (screenshots are rendered for the page on screen only)
    const n = threads.findIndex((t) => t.root.id === root.id) + 1;
    const shot = screenshots[root.id];
    return [
      ...(shot ? [`${jiraDate(root.created_at)};${root.author_name};redline-${n}.jpg;${shot}`] : []),
      ...[root, ...replies].flatMap((c) => (c.attachments || []).map((a) => jiraAttachment(origin, c, a))),
    ];
  };
  const recordingsOf = ({ root, replies }: ThreadBundle) =>
    [root, ...replies].flatMap((c) => (c.attachments || []).filter((a) => a.kind === "video" && /^(https?:\/\/|\/)/i.test(a.url)).map((a) => ({ c, a: { ...a, url: absolute(origin, a.url) } })));
  const maxAttachments = Math.max(0, ...threads.map((t) => attachmentsOf(t).length));
  const header = [
    "Summary",
    "Description",
    "Issue Type",
    "Priority",
    "Status",
    "Labels",
    "Labels",
    "Reporter",
    "Created",
    ...Array.from({ length: maxReplies }, () => "Comment"),
    ...Array.from({ length: maxAttachments }, () => "Attachment"),
    "Redline URL",
    "Element",
    "Viewport",
    "Page URL",
  ];
  const rows = threads.map((t) => {
    const { root, replies, part } = t;
    const review = part.review;
    const link = `${origin}/r/${review.id}?c=${root.id}`;
    const atts = attachmentsOf(t);
    const description = [
      plain(root.body),
      "",
      `*Page:* ${review.url}`,
      root.anchor?.element_label ? `*Element:* {{${root.anchor.element_label}}}` : null,
      `*Viewport:* ${viewportExportLabel(root)}`,
      root.anchor?.region ? `*Region:* ${Math.round(root.anchor.region.w)}×${Math.round(root.anchor.region.h)}px` : null,
      `*Open in Redline:* ${link}`,
      screenshots[root.id] ? `*Screenshot:* ${screenshots[root.id]}` : null,
      ...recordingsOf(t).map(({ c, a }, i) => `*Recording ${i + 1}:* [${a.duration ? `${Math.floor(a.duration / 60)}:${String(a.duration % 60).padStart(2, "0")} by ${c.author_name}` : c.author_name}|${a.url}] — opens in the browser`),
      atts.length ? `*Attachments:* ${atts.length} file(s) attached to this issue` : null,
    ]
      .filter((x) => x !== null)
      .join("\n");
    const cells = [
      jiraSummary(review, root, part.prefix),
      description,
      "Task",
      root.anchor?.dev ? { high: "High", medium: "Medium", low: "Low" }[root.anchor.dev.severity] ?? "Medium" : "Medium",
      root.resolved ? "Done" : "To Do",
      root.anchor?.dev ? "figma-diff" : "redline",
      viewportRange(root) ? `viewport-${kindsInRange(viewportRange(root)!).map((k) => KIND_LABEL[k].toLowerCase()).join("-")}` : `viewport-${root.viewport_width}`,
      root.author_name,
      jiraDate(root.created_at),
      ...Array.from({ length: maxReplies }, (_, k) => {
        const r = replies[k];
        return r ? `${jiraDate(r.created_at)};${r.author_name};${plain(r.body).replace(/\r?\n/g, " ")}` : "";
      }),
      ...Array.from({ length: maxAttachments }, (_, k) => atts[k] || ""),
      link,
      root.anchor?.element_label || "",
      viewportExportLabel(root),
      review.url,
    ];
    return cells.map(csvCell).join(",");
  });
  const copyRows = parts.flatMap((part) =>
    [...part.textEdits]
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .map((e) => {
      const review = part.review;
      const link = copyEditLink(origin, review.id, e);
      const description = [handoffText(e, review.title, review.url, { format: "jira", status: STATUS_LABEL[e.status] }), `*Open in Redline:* ${link}`].join("\n");
      const cells = [
        `${part.prefix ? `[${part.prefix}] ` : ""}Copy change: ${e.label || "text block"}`.slice(0, 250),
        description,
        "Task",
        "Medium",
        e.status === "done" ? "Done" : "To Do",
        "copy-change",
        "",
        e.author_name,
        jiraDate(e.created_at),
        ...Array.from({ length: maxReplies }, () => ""),
        ...Array.from({ length: maxAttachments }, () => ""),
        link,
        e.label || e.selector,
        "All viewports",
        review.url,
      ];
      return cells.map(csvCell).join(",");
    }),
  );
  return "﻿" + [header.map(csvCell).join(","), ...rows, ...copyRows].join("\r\n");
}

/* ─── Markdown ───────────────────────────────────────────────────────────── */

export function toMarkdown(review: PublicReview, comments: Comment[], origin: string, textEdits: TextEdit[] = [], states: StateExport[] = []): string {
  return [
    markdownOf(review, comments, origin, textEdits, `# Design feedback — ${review.title}`),
    // each saved state (tab) of the page after it, as its own part
    ...states.map((x) => markdownOf(x.review, x.comments, origin, x.textEdits, `# Saved state “${x.review.title}” of ${review.title}`)),
  ].join("\n");
}

function markdownOf(review: PublicReview, comments: Comment[], origin: string, textEdits: TextEdit[], heading: string): string {
  const threads = bundle(comments);
  const pending = threads.filter((t) => !t.root.resolved);
  const resolved = threads.filter((t) => t.root.resolved);
  const section = (title: string, list: ThreadBundle[]) => {
    if (!list.length) return "";
    const out = [`## ${title} (${list.length})`, ""];
    list.forEach(({ root, replies }, i) => {
      out.push(`### ${i + 1}. ${root.title || plain(root.body).split("\n")[0].slice(0, 90) || "Image comment"}`);
      out.push(`- **By:** ${root.author_name} · ${new Date(root.created_at).toLocaleString()}`);
      if (root.anchor?.element_label) out.push(`- **Element:** \`${root.anchor.element_label}\``);
      out.push(`- **Viewport:** ${viewportExportLabel(root)}`);
      out.push(`- **Link:** ${origin}/r/${review.id}?c=${root.id}`);
      out.push("");
      out.push(plain(root.body));
      const vids = [root, ...replies].flatMap((c) => (c.attachments || []).filter((a) => a.kind === "video"));
      const imgs = root.attachments?.filter((a) => a.kind !== "video") ?? [];
      if (imgs.length) out.push(`\n_${imgs.length} image attachment(s)_`);
      vids.forEach((a, k) => out.push(`- **Recording ${k + 1}:** ${absolute(origin, a.url)}`));
      if (replies.length) {
        out.push("");
        replies.forEach((r) => out.push(`> **${r.author_name}** (${new Date(r.created_at).toLocaleString()}): ${plain(r.body).replace(/\n/g, "\n> ")}`));
      }
      out.push("");
    });
    return out.join("\n");
  };
  return [
    heading,
    "",
    `Page: ${review.url}  `,
    `Review: ${origin}/r/${review.id}  `,
    `Exported: ${new Date().toLocaleString()}`,
    "",
    section("Pending", pending),
    section("Resolved", resolved),
    copySection(review, textEdits, origin),
  ].join("\n");
}

function copySection(review: PublicReview, edits: TextEdit[], origin: string): string {
  if (!edits.length) return "";
  const sorted = [...edits].sort((a, b) => a.created_at.localeCompare(b.created_at));
  return [
    `## Copy changes (${sorted.length})`,
    "",
    ...sorted.flatMap((e, i) => [
      `### ${i + 1}. ${e.label || "Text block"}`,
      "",
      // every line of the block is a hard line break in Markdown
      `${handoffText(e, review.title, review.url, { page: false, status: STATUS_LABEL[e.status] })}\nLink: ${copyEditLink(origin, review.id, e)}`.replace(/(?<! {2})\n/g, "  \n"),
      "",
    ]),
  ].join("\n");
}
