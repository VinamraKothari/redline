import { promises as fs } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";

/**
 * The read-only agent API (/api/agent/bugs). scripts/e2e.sh starts the server
 * with REDLINE_AGENT_TOKEN / REDLINE_AGENT_PROJECT; this spec seeds that
 * project straight into the local store (.data/redline.json, re-read by the
 * server on every request) so its id is known in advance.
 */

const TOKEN = process.env.REDLINE_AGENT_TOKEN || "";
const PROJECT = process.env.REDLINE_AGENT_PROJECT || "";
const FILE = path.join(process.cwd(), ".data", "redline.json");
const auth = { authorization: `Bearer ${TOKEN}` };

const now = "2026-11-01T10:00:00.000Z";
const later = "2026-11-01T11:00:00.000Z";
const latest = "2026-11-01T12:00:00.000Z";
const PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function review(id: string, project_id: string, folder_id: string | null = null) {
  return {
    id, project_id, folder_id, url: `https://example.test/${id}`, title: `Page ${id}`, mode: "live", snapshot_path: null,
    default_viewport: 1440, created_by: "Priya", created_by_id: null, owner_key: "secret-owner-key", thumbnail_url: null,
    thumbnail_at: null, created_at: now, updated_at: now,
  };
}

function comment(id: string, review_id: string, extra: Record<string, unknown> = {}) {
  return {
    id, review_id, parent_id: null, author_id: "u1", author_name: "Priya", author_color: "#e2342b", title: null,
    body: "Something is off", anchor: null, viewport_width: 1440, resolved: false, reactions: {}, attachments: [],
    edited_at: null, created_at: now, ...extra,
  };
}

test.beforeAll(async () => {
  test.skip(!TOKEN || !PROJECT, "agent API not configured (run through scripts/e2e.sh)");
  let store: Record<string, Record<string, unknown>> = {};
  try {
    store = JSON.parse(await fs.readFile(FILE, "utf8"));
  } catch {
    /* fresh run */
  }
  for (const k of ["projects", "folders", "reviews", "comments", "textEdits"]) store[k] = store[k] || {};
  store.projects[PROJECT] = { id: PROJECT, name: "Redline bugs", created_by: "u1", created_at: now, updated_at: now };
  store.projects.otherproj = { id: "otherproj", name: "Someone else", created_by: "u2", created_at: now, updated_at: now };
  // nested: the page's `folder` is the whole path
  store.folders.agfolder0 = { id: "agfolder0", project_id: PROJECT, parent_id: null, name: "Shop", position: 0, created_by: "u1", created_at: now, updated_at: now };
  store.folders.agfolder1 = { id: "agfolder1", project_id: PROJECT, parent_id: "agfolder0", name: "Checkout", position: 0, created_by: "u1", created_at: now, updated_at: now };
  store.reviews.agpage001 = review("agpage001", PROJECT, "agfolder1");
  store.reviews.agpage002 = review("agpage002", PROJECT);
  store.reviews.agother01 = review("agother01", "otherproj");
  store.comments.agthread1 = comment("agthread1", "agpage001", {
    title: "Button overlaps price",
    body: "On phones the button covers the price, ask @[Sam]",
    viewport_width: 390,
    anchor: {
      selector: "main > section.hero > button", fx: 0.5, fy: 0.5, px: 120, py: 640,
      region: { x: 100, y: 600, w: 200, h: 80 }, element_label: "main › section.hero › button",
      viewports: { min: 0, max: 699 },
    },
    attachments: [{ id: "att1", name: "shot.png", url: PIXEL, w: 1, h: 1 }],
  });
  store.comments.agreply01 = comment("agreply01", "agpage001", { parent_id: "agthread1", body: "Same on tablet", author_name: "Sam", created_at: later });
  store.comments.agthread2 = comment("agthread2", "agpage002", { body: "Fixed already", resolved: true, created_at: later });
  store.comments.agthread3 = comment("agthread3", "agother01", { body: "Not for the agent" });
  const copyEdit = {
    id: "agcopy001", review_id: "agpage002", selector: "main > h1", label: "the heading “Log in”",
    before_html: "Log in to view your orders", before_text: "Log in to view your orders",
    after_html: '<strong>Sign in</strong> to view <a href="/orders">your orders</a>', after_text: "Sign in to view your orders",
    viewport_width: 1440, status: "open", note: "New tone of voice", author_id: "u1", author_name: "Priya", author_color: "#e2342b",
    created_at: latest, updated_at: latest,
  };
  store.textEdits.agcopy001 = copyEdit;
  store.textEdits.agcopy002 = { ...copyEdit, id: "agcopy002", review_id: "agother01" };
  await fs.mkdir(path.dirname(FILE), { recursive: true });
  await fs.writeFile(FILE, JSON.stringify(store, null, 1), "utf8");
});

test("rejects requests without the right token", async ({ request }) => {
  expect((await request.get("/api/agent/bugs")).status()).toBe(401);
  expect((await request.get("/api/agent/bugs", { headers: { authorization: `Bearer ${TOKEN}x` } })).status()).toBe(401);
  expect((await request.get("/api/agent/bugs", { headers: { authorization: TOKEN } })).status()).toBe(401);
  expect((await request.get("/api/agent/bugs/agthread1")).status()).toBe(401);
});

test("lists open threads of the configured project with full context", async ({ request }) => {
  const res = await request.get("/api/agent/bugs", { headers: auth });
  expect(res.status()).toBe(200);
  expect(res.headers()["cache-control"]).toContain("no-store");
  const body = await res.json();
  expect(body.project).toEqual({ id: PROJECT, name: "Redline bugs" });
  expect(body.count).toBe(2);
  expect(body.threads.map((x: { id: string }) => x.id)).toEqual(["agthread1", "agcopy001"]);
  const t = body.threads[0];
  expect(t).toMatchObject({
    id: "agthread1",
    status: "open",
    kind: "comment",
    copy: null,
    title: "Button overlaps price",
    body: "On phones the button covers the price, ask @Sam",
    page: { review_id: "agpage001", url: "https://example.test/agpage001", folder: "Shop / Checkout" },
    viewport: { written_at: 390, range: { min: 0, max: 699 } },
    element: { label: "main › section.hero › button", selector: "main > section.hero > button" },
    region: { x: 100, y: 600, w: 200, h: 80 },
    replies: [{ id: "agreply01", author: "Sam", body: "Same on tablet" }],
  });
  expect(t.link).toMatch(/\/r\/agpage001\?c=agthread1$/);
  // inline images come back as a downloadable URL, never as a data: blob
  expect(t.attachments[0].url).toMatch(/\/api\/attachments\/agthread1\/att1$/);
  expect(JSON.stringify(body)).not.toContain("data:image");
  expect(JSON.stringify(body)).not.toContain("secret-owner-key");
  // the image itself downloads
  expect((await request.get(new URL(t.attachments[0].url).pathname)).headers()["content-type"]).toBe("image/png");
});

test("filters by status and page, and never leaves the project", async ({ request }) => {
  const all = await (await request.get("/api/agent/bugs?status=all", { headers: auth })).json();
  expect(all.threads.map((t: { id: string }) => t.id)).toEqual(["agthread1", "agthread2", "agcopy001"]);
  const resolved = await (await request.get("/api/agent/bugs?status=resolved", { headers: auth })).json();
  expect(resolved.threads.map((t: { id: string }) => t.id)).toEqual(["agthread2"]);
  const page = await (await request.get("/api/agent/bugs?status=all&review=agpage002", { headers: auth })).json();
  expect(page.count).toBe(2);
  expect((await request.get("/api/agent/bugs?review=agother01", { headers: auth })).status()).toBe(404);
  expect((await request.get("/api/agent/bugs?status=nope", { headers: auth })).status()).toBe(400);
});

test("returns one thread by its id or a reply's id", async ({ request }) => {
  const byRoot = await (await request.get("/api/agent/bugs/agthread1", { headers: auth })).json();
  expect(byRoot.thread.id).toBe("agthread1");
  const byReply = await (await request.get("/api/agent/bugs/agreply01", { headers: auth })).json();
  expect(byReply.thread.id).toBe("agthread1");
  // threads in other projects look exactly like missing ones
  expect((await request.get("/api/agent/bugs/agthread3", { headers: auth })).status()).toBe(404);
  expect((await request.get("/api/agent/bugs/nosuchid", { headers: auth })).status()).toBe(404);
});

test("lists copy edits as kind \"copy\" with before and after in every form", async ({ request }) => {
  const body = await (await request.get("/api/agent/bugs?review=agpage002", { headers: auth })).json();
  expect(body.count).toBe(1);
  const c = body.threads[0];
  expect(c).toMatchObject({
    id: "agcopy001",
    kind: "copy",
    status: "open",
    title: "Copy change: the heading “Log in”",
    author: "Priya",
    page: { review_id: "agpage002", url: "https://example.test/agpage002" },
    viewport: { written_at: 1440, applies_to: "All viewports", range: null },
    element: { label: "the heading “Log in”", selector: "main > h1" },
    position: null,
    figma: null,
    replies: [],
    copy: {
      label: "the heading “Log in”",
      selector: "main > h1",
      status: "open",
      note: "New tone of voice",
      before: { html: "Log in to view your orders", markdown: "Log in to view your orders", text: "Log in to view your orders" },
      after: {
        html: '<strong>Sign in</strong> to view <a href="/orders">your orders</a>',
        markdown: "**Sign in** to view [your orders](/orders)",
        text: "Sign in to view your orders",
      },
    },
  });
  expect(c.body).toContain("After: **Sign in** to view [your orders](/orders)");
  expect(c.link).toMatch(/\/r\/agpage002\?copy=agcopy001$/);
  // by id too; another project's edit is as missing as a made-up one
  expect((await (await request.get("/api/agent/bugs/agcopy001", { headers: auth })).json()).thread.kind).toBe("copy");
  expect((await request.get("/api/agent/bugs/agcopy002", { headers: auth })).status()).toBe(404);
});

test("a saved state's items say whose tab they are (state_of) and carry its page's folder", async ({ request }) => {
  // seeded here and removed again, so the lists above stay as they are
  const store = JSON.parse(await fs.readFile(FILE, "utf8"));
  store.reviews.agstate01 = { ...review("agstate01", PROJECT), title: "Cart open", mode: "frozen", kind: "state", parent_review_id: "agpage001", url: "https://example.test/agpage001" };
  store.comments.agthread4 = comment("agthread4", "agstate01", { body: "The drawer covers the total" });
  await fs.writeFile(FILE, JSON.stringify(store, null, 1), "utf8");
  try {
    const one = await (await request.get("/api/agent/bugs/agthread4", { headers: auth })).json();
    expect(one.thread.page).toMatchObject({ review_id: "agstate01", folder: "Shop / Checkout", state_of: { review_id: "agpage001", title: "Page agpage001" } });
    const list = await (await request.get("/api/agent/bugs", { headers: auth })).json();
    const items = list.threads as { id: string; page: { state_of: unknown } }[];
    expect(items.find((t) => t.id === "agthread4")!.page.state_of).toEqual({ review_id: "agpage001", title: "Page agpage001" });
    expect(items.find((t) => t.id === "agthread1")!.page.state_of).toBeNull();
  } finally {
    const after = JSON.parse(await fs.readFile(FILE, "utf8"));
    delete after.reviews.agstate01;
    delete after.comments.agthread4;
    await fs.writeFile(FILE, JSON.stringify(after, null, 1), "utf8");
  }
});
