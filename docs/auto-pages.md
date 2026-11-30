# Auto pages

Reviewing a website used to mean adding a Redline page for every page of the
site by hand. Auto pages lets a reviewer browse the site freely instead: a
page is added to the project the first time someone comments on it, filed in
folders that follow the site's addresses, and an address the project already
has always opens its existing page — so each page of a site exists once per
project, with all its comments together.

This document grows with the feature. **Part A (the foundation)** covers:
one page per address (also for pages added by hand), the folders, page
names, the project's switch, saved states as tabs on the project page,
migration 012 and the API the workspace uses. **Part B** is the workspace:
browsing the site and adding pages as you comment ("The workspace" below).
**Part C** is the tab strip: saved states (⇧P) as tabs of their page in the
workspace — see [Tabs](#tabs). **Part D** merges pages — see [Merge](#merge).

## The switch

Auto pages is switched on or off **per project, by an admin**, with the
"Auto pages" switch next to the members pill on the project page. When it is
on, it is on for everyone in the project: editors' comments add pages,
viewers follow into existing pages and never add any. Editors and viewers
see "Auto pages: on" there while it is on, with the same explanation in its
tooltip:

> When on, reviewers can browse the site freely — pages are added to this
> project automatically the first time someone comments on them, filed in
> folders that follow the site's addresses.

It is off for every project until an admin turns it on, and hidden until the
database has migration 012. Off means exactly what Redline did before, plus
one thing: adding an address the project already has opens that page.

The workspace has the same switch in its top bar (an icon on phones). Admins
flip it there too, or with **⇧A**; editors and viewers see "Auto pages: on"
or "off" (from md up), read-only, with the tooltip "… Set by a project
admin." Both switches are the same setting (`PATCH /api/projects/[id] {
auto_pages }`); other open workspaces pick a change up with the page index
refresh (below): within ten seconds of a switch-off, within a minute of a
switch-on, at once when their tab comes back into view.

## One page per address

Adding a page — the add-page box, "Review this page" in the workspace, the
start page after signing in — goes through one server function,
`ensurePageFor` (`src/lib/pages/ensure.ts`). When the project already has a
page for the address, that page comes back untouched (its folder and name
are not changed) and the app opens it with the note "This page is already in
the project — opened it." Pages in other projects don't count; each project
has its own. Uploaded HTML files and captured states are never deduplicated.

What counts as the same address (`src/lib/pages/key.ts`, owner's decisions
D1 and D2):

| Ignored | Kept |
| --- | --- |
| http vs https, a leading `www.`, default ports | the exact host: `staging.x.com`, `x.com` and `shop.x.com` are different websites |
| a trailing slash, duplicate slashes, `index.html` / `index.php` / `default.aspx` | the path, with its upper and lower case |
| **everything after "?"** — sorting, filters, tracking, pagination | hash routes of single-page apps (`#/orders`, `#!/orders`) |
| plain `#anchors` | language prefixes (`/en/…` and `/de/…` are different pages) |
| percent-encoding differences (`caf%C3%A9` = `café`) | |

Each address has a key, e.g. `x.com/shop/rings` or `x.com/app#/orders/7`.
Keys are worked out from the stored URL whenever needed; no URL is ever
rewritten. When a project holds several pages with the same key (made before
this release, or moved in from another project), the one that owns the key
wins, else a live page before a frozen one, else the oldest. Nothing is
merged automatically.

Two people adding the same new address at the same moment get one page: each
request inserts a page and then claims the key in `page_keys`, whose primary
key lets exactly one claim through. The other request deletes the page it
made a moment earlier — nobody has seen it and nothing is on it, which the
delete checks — and answers with the winner. This is the only delete the
feature adds.

## Where an auto-added page goes

`src/lib/pages/place.ts` (owner's decision D4):

- `/` is "Home", at the project root.
- `/s1/…/sn` goes into the folders `s1 › … › s(n-1)`:
  `/shop/rings/gold-ring` is filed in **Shop › Rings**.
- Segments that name one thing rather than a section are skipped: numbers,
  uuids and hashes, segments over 40 characters, and one- or two-letter
  segments that aren't a language code — `/p/12345` stays at the root.
  A leading language becomes a folder in capitals ("DE").
- At most three levels; deeper sections collapse into the third.
- **A section's own page goes inside its folder** when that folder exists:
  `/shop` lands in "Shop". When the folder is made later (`/about/team`
  arrives after `/about`), the section's page moves in — but only while it is
  still where Auto pages put it (`auto_placed`, set only by auto placement and
  cleared by every other change of its folder: a person moving it, even away
  and back; a folder deleted around it; a move to another project). A page a
  person added or moved is never moved. A move changes the page's folder and
  nothing else, and is logged (`page.file`).
- A new page is stored with the address that was visited, minus click-tracking
  parameters (`utm_*`, `fbclid`, `gclid`, `msclkid`, `mc_cid`, `mc_eid`,
  `_ga`, `_gl` and a few more — `withoutTracking` in `key.ts`); every other
  parameter stays, since the site may need it to show the page. This applies
  to pages added by hand too.
- Folder names come from the address: `gold-ring` → "Gold ring".

Folders are found by `folders.auto_key` — the lower-cased address section,
e.g. `/shop/rings` — not by name or place, so a folder someone renamed or
moved keeps receiving its pages, wherever it is now. A folder someone made by
hand with the section's name, in the place Auto pages would make it, is taken
over (it gets the auto key). A deleted folder is made again when the next
page of its section arrives. Two requests making the same folder at once get
one folder (a unique index on `(project_id, auto_key)`).

A page that already exists is never moved by Auto pages, wherever it is.

## Page names

`src/lib/pages/title.ts`: the page's `<title>` without the site's name —
"Gold Ring | Fixture House" with `og:site_name` "Fixture House" is "Gold
Ring". The name is split at ` | `, ` – `, ` — `, ` - `, ` · `, ` » `, ` :: `,
and parts equal to the site's name (or the host's brand, `gemhouse` for
`www.gemhouse.com`) are dropped. Without a usable title: `og:title`, the
first `<h1>`, then the address ("Gold ring"). The root page is "Home". People
can rename pages as usual.

## Saved states become tabs

Owner's decision D6: pages saved with ⇧P ("Save this state as a new page")
before tabs existed become **tabs of their page** — "Saved states now live as
tabs on their page."

- A saved state from before tabs is a row that doesn't say what it is
  (`kind` null — since migration 012 every new page, upload and capture is
  created with `kind = 'page'`, so only rows from before the migration
  qualify) and is recognised by its timing (`isLegacyState`,
  `src/lib/pages/kind.ts`): a frozen page whose snapshot
  (`<id>/frozen-<ms>.html`) was written within 2 seconds of the page itself.
  Freezing a page in place (⇧F) always happens later.
- It becomes a tab of the page at the same address in the same project,
  wherever that page can be found: the page that owns the address, else the
  only page there, else the only live one. When two pages are equally likely
  (two live copies of the address, neither claimed), nothing is guessed and
  the state stays a separate page — until one of those pages owns the address
  (it is added or opened again through the add-page box or Auto pages); the
  state is then adopted by the next pass, at most a minute later.
- Only two columns change: `kind = 'state'` and `parent_review_id`. Comments,
  replies, drawings, copy edits, read state, the snapshot, the name and the
  folder stay exactly as they were.
- It happens on the server, the first time an editor or admin opens the
  project (or the workspace's page index) after migration 012
  (`adoptLegacyStates`, `src/lib/pages/states.ts`); a viewer's visit changes
  nothing. Every adoption is logged in `page_events` (`state.adopt`, with the
  page and who opened the project). It is idempotent: a state is adopted
  once, and a state someone has made a separate page again (or a tab by hand)
  is never adopted again — "Make it a separate page" and "Make this a tab of…"
  are logged before the row changes, and a pass that changed the row at that
  moment puts it back. While a pass finds nothing to do, the next ones are
  skipped for a minute unless the project's states or pages change.

Once states have been adopted, the project page says so to each person once
(closed with ×, remembered in that browser): "Saved states now live as tabs
on their page — look for the “1 saved state” chip on the page’s card. Nothing
was deleted." On the project page a page's saved states are a chip on its
card ("2 saved states") instead of cards of their own, and the card's red badge counts
their unresolved comments too. The chip's menu opens each state and, for
editors, has **"Make it a separate page"**, which puts it back as a card in
the folder it always kept. The other way round, a frozen page's menu has
**"Make this a tab of…"** (pages at the same address first). Both are
`PATCH /api/reviews/[id] { parent_review_id }` and logged (`state.detach`,
`state.attach`).

A tab is never "the page at an address": it shares its page's URL and must
never swallow that page's comments. Saved states don't take up a page of the
plan. Deleting a page never deletes its tabs unasked: they become separate
pages, unless the person deleting picks "Delete them too" (see [Tabs](#tabs)).
Moving a page to another project leaves its tabs behind as separate pages
(and a tab moved on its own becomes a separate page first). A folder's
"Delete everything inside" doesn't count or delete a tab whose page is
elsewhere; it moves it up like anything else it wasn't asked about.

## Tabs

A saved state is a **tab of its page** in the workspace: the open cart
drawer, the dialog, the hovered card — kept for everyone, with comments that
stay anchored to it.

### Saving one (⇧P, the camera)

**⇧P**, the camera in the top bar, or **+** at the end of the strip opens
"Save this state as a tab". It snapshots the frame exactly as it is now: the
page's own copy (copy edits belong to the page, not the state), with the
hover held — pressed with the pointer on a card or menu, ⇧P holds that hover
before the dialog covers the page (the + button has the pointer on itself, so
nothing is held). The name is suggested from what is on screen: "Cart open"
for an open dialog or drawer (its label or heading), "Hover: Gold ring card"
for a held card, link or button, else "<page> — state n"; typing replaces it.

Saving: the page is added first if Auto pages hasn't yet (`ensurePage`, the
same single flight as a first comment — a sign-in screen asks first), then
`POST /api/reviews { project_id, url, html, mode: "frozen", title,
parent_review_id }`. The server checks that the parent is a page of the same
project — not a tab, not a capture from before tabs, not archived, a web page
(not an upload) — and that the caller may edit; a tab is gated like **Frozen
versions** (Free gets the upgrade dialog) and doesn't take up a page of the
plan. The row gets `kind = 'state'`, `parent_review_id`, the parent's folder,
the site address the frame was on, its own snapshot and its own thumbnail. It
is logged (`state.create`). The workspace then switches to the new tab.

"Save as a separate page instead" (the link in the dialog) is the old way: a
frozen page of its own (`kind = 'page'`, never adopted as a tab). An uploaded
page has no tabs; its dialog saves a separate page.

### The strip (`StateTabs.tsx`)

Under the top bar, only while the page has tabs or one is being saved:
**Page**, one tab per saved state (oldest first, with its open threads), and
**+**. On a phone the strip scrolls sideways inside itself; the page never
does. ←/→ (Home/End) move between the tabs, Enter or Space opens one.

Each tab's ⋯ menu (editors): **Rename**; **Make it a separate page**
(reversible with "Make this a tab of…" on the project page); **Delete tab…**,
which says what goes with it ("3 comments, 1 drawing, 0 copy changes") and is
for admins and whoever saved it — the same rule as deleting a page.

### Two frames

The workspace keeps the live frame mounted while a tab is shown, hidden
(`visibility: hidden`), and shows the tab's frozen copy in a second frame
(`tabFrame` in the store). The frame controller attaches to the frame on
screen; "Page" attaches the live frame again — its document is still loaded,
so it comes back exactly as it was (scrolled, the drawer open, signed in),
with no reload. If the live frame was on another page when the tab was
opened, or the tab was opened directly, "Page" loads the page. The markup
switches like browsing does (`openTab` / `openPageTab` in
`src/lib/pages/session.ts`), and the app's URL is `/r/<tab id>`.

Opening `/r/<tab id>` directly (a link, the project page's chip) shows the
strip with that tab picked; the live page loads only when "Page" is picked.
A link clicked in a tab's copy carries on live from the tab's page: the tab
is left. Freeze (⇧F) is hidden on a tab — a tab is frozen for good — and
works on "Page" as before. Holding a hover (H) is unchanged; commenting with
a held hover says once: "Press ⇧P to save this hover as a tab so others see
it."

### Project page, deleting, hand-off

- The page's card has the "n saved states" chip (it lists the tabs and opens
  `/r/<tab>`) and its badge counts the tabs' open threads.
- Deleting a page with tabs asks: **Keep its n saved states as separate
  pages** (the default) or **Delete them too (m comments)** — the second only
  when the person may delete every tab. `DELETE /api/reviews/[id]?states=keep
  |delete`; keep detaches each tab first (`state.detach`), delete logs
  `state.delete` with its counts. Tabs are never deleted implicitly: a
  folder's "Delete everything inside" detaches a tab whose page goes but which
  is filed elsewhere, and deletes those inside the folder, as it says.
- Deleting a tab on its own: `DELETE /api/reviews/[tab id]`, logged.
- Merging a page moves its tabs to the page that stays (see [Merge](#merge)).
- Agent API: each item's `page.state_of` is `{ review_id, title }` of the
  tab's page, else `null`; a tab's folder path is its page's.
- Jira CSV and Markdown: "Include saved states" (on by default when the page
  has tabs) adds the tabs' threads and copy changes after the page's, their
  Jira summaries prefixed "[<Page> › <State>]", in Markdown as their own part.
  From a tab with the box off, just that tab. The share link is the tab on
  screen (`/r/<id>`).
- The page switcher lists pages only, never tabs.

### Tests

`tests/states.spec.ts`, on the fixture's `/shop/cart-demo` (a button opens a
cart drawer; a card has a CSS hover state).

## Data model — migration 012

`supabase/migration-012-auto-pages.sql` runs once in the SQL editor, after
011. Idempotent and **add-only: it changes no existing row**. Every page gets
the new columns' defaults, which mean what the page is today; no comment,
drawing, copy edit, read state or preview is touched.

- `reviews.kind` — `'page'`, `'state'`, or null (from before tabs).
- `reviews.parent_review_id` — the page a state belongs to; `on delete set
  null`, so deleting a page never deletes its states.
- `reviews.auto_created` — added by Auto pages (default false).
- `reviews.auto_folder_id` — the folder Auto pages filed the page in; `on
  delete set null`.
- `reviews.auto_placed` — still where Auto pages put it (default false; see
  above).
- `reviews.archived_at`, `reviews.merged_into` — for merging (part D).
- `folders.auto_key` — the address section, unique per project.
- `projects.auto_pages` — the switch (default false).
- `page_keys (project_id, page_key) → review_id`, kind `primary` or `alias`
  (an address that redirects to the page). Cascades with the project and the
  page; removing a row never touches a page.
- `page_events` — what Auto pages did to existing pages (`state.adopt`,
  `state.attach`, `state.detach`, `page.file`): project, page, who, details,
  when. Never deleted by the app.
- `page_merges` — one row per merge with every id it moved, so undo puts
  back exactly those (see [Merge](#merge)); plus the functions
  `redline_merge_pages`, `redline_unmerge_pages` and the trigger
  `redline_follow_merge`, appended to the same file.

All new tables have RLS on and no policies: API only, like folders.

**Before migration 012** everything works as before: the adapter asks once
whether the tables and columns exist (`pagesSupport()`), and again every
minute while they don't, so running the migration needs no restart. Until
then the switch is hidden, `ensure` and `alias` answer 409 "Auto pages is
not set up yet — run migration 012 first.", nothing is adopted, and new pages
are inserted without the new columns. Adding an address the project already
has still opens the existing page (found by looking through the project's
pages, without the race-safety of `page_keys`).

## API

- `POST /api/reviews` (live) — `{ review, existing }`. With `existing: true`
  the request's `folder_id` and `title` are ignored. Pages are checked
  against the plan only when one is added, so an existing address opens even
  on a full Free project.
- `POST /api/projects/[id]/pages/ensure` `{ url, title?, site_name?,
  og_title?, h1?, viewport?, start }` (edit role) — the page of the address,
  added and filed when missing: `{ review, existing, folders }`. 409 while the
  project's switch is off. `start` (the address the review started on) is
  required, and an address on another host is refused (400): Auto pages only
  adds pages on the website you started on (D1) — folders are keyed by the
  address without its host, so another site's pages must never get in.
- `POST /api/projects/[id]/pages/alias` `{ url, review_id }` (edit role) —
  record `url` as another address of the page (a redirect target). Only an
  address without a page is taken — a page already there keeps it, claimed
  or not (pages from before migration 012 have no claim yet): `{ review_id,
  claimed }`. Same host only.
- `GET /api/projects/[id]/pages` (any member) — the page index the workspace
  resolves addresses against: every page (archived ones left out) with its
  `key`, `matchable`, `folder_path`, `mode`, `kind`, `parent_review_id`,
  `auto_created`; `keys` (claimed addresses and aliases → page);
  `auto_pages`; `features: { auto, states }`. Adopts saved states first when
  an editor or admin asks.
- `GET /api/projects/[id]` — also adopts saved states first (editors and
  admins); adds `features`, `project.auto_pages` and `adopted_states`.
- Archived (merged) pages are left out of every list by the adapter itself
  (`listReviews(projectId, { archived })`, archived only on request), and the
  projects list counts pages, not saved states.
- `PATCH /api/projects/[id] { auto_pages }` — admins only.
- `PATCH /api/reviews/[id] { parent_review_id }` — make a frozen page a tab
  of a page of the same project, or a tab a separate page again (`null`).
  Moving a page to another project (`{ project_id }`) takes its address
  along; when the other project already has a page there, the move still
  happens and the answer says which in `duplicate_of`.

Billing: a page Auto pages adds counts like any page (the Free plan stops at
three, with the usual upgrade dialog); saved states don't count.

## The workspace (part B)

The workspace is opened for one page — the `/r/<id>` of the route, called
the *start page* here — but with Auto pages on, the reviewer browses the
whole website in it, the way a visitor would. Everything lives in
`src/lib/pages/session.ts` (following), `ensure-client.ts` (adding) and
`resolve.ts` (the pure lookups).

**Following.** Every address the frame reaches is looked up in the
project's page index (`GET /api/projects/[id]/pages`, cached in the store)
and the workspace switches to that page:

- a link, a GET form, a site script's `location.href` (the bridge reports
  them as before);
- the **address field** in the top bar (`AddressField.tsx`, where the host
  link was): click it, type `/shop/rings`, `shop/rings` or a full address,
  press Enter;
- a single-page app's router — `pushState`, `replaceState`, `popstate` and
  hash routes. The bridge (version 2, `src/bridge/bridge.ts`) reports
  them as `location` messages, and the document's title changes as
  `title` messages; `__redline.currentUrl()` says where the document is
  at any moment;
- the browser's **Back and Forward**;
- the page switcher: a page of the website opens right here, like a link
  (other websites' pages and uploads open as their own review, as before).
  It lists the project's index — saved states and merged pages are not in
  it;
- a same-site link meant for a new tab opens here ("Opened here instead of
  a new tab."); pop-ups and other websites still open a real tab.

Switching changes the comments, drawings, copy edits, read marks, the
realtime channel and presence, the tab's title and the app URL — never the
frame. The frame loads exactly once per site navigation; a router move
inside a single-page app keeps its document (and everything the site's
scripts hold) as it is. Pins of the page left disappear, and those of the
next page come from what this tab last showed of it, then from the server.
Copy edits of the page left go back to the site's own copy (the next pass
over the document has none of them). Thumbnails are only captured for the
page the workspace was opened for and for a page when it is added.

**Pending pages.** An address the project has no page for is shown as a
*pending* page: the top bar names it as the site does (the cleaned title,
read again when a client-rendered site renames the document), with a grey
"Not in the project yet" chip ("New page" on phones) and, for editors,
**Add now**. The comments
panel says where the first comment will file it: "Your first comment adds
this page to Gold House › Shop › Rings." — worked out in the browser from
the index's folders (`placePreview`), an approximation; the server decides.
The app URL is `/r/<last real page>?u=<address>`, so a reload comes back to
the same place.

**Adding.** `ensurePage()` sits in front of every write: a comment
(including Figma's developer comments), a drawing, a copy change, Freeze,
⇧P, a screen recording. For a pending page it calls ensure with the address
the frame shows at that moment, the start page as `start`, and the
document's `title`, `og:site_name`, `og:title` and first `h1` read right
then; the page that comes back is the page the markup goes to. One request
per address at a time, so a comment and a drawing made together land on one
page. When it fails (the plan is full, offline, a server error) nothing is
posted and nothing is lost: the composer keeps its text, the Text tool keeps
the edit open with the new copy in it, a drawing is taken back with a
toast. Share and PNG export on a pending page say "Add this page first",
with **Add now**. A comment being written when the site moves on keeps its
composer (it says "Saves to “Home”, where you started it") and is saved to
the page it was started on.

**Markup belongs to the page it was started on.** The frame's document is
a page's only once follow has decided it for the address the frame is on
(`frameOwner` in the store). Until then — a new address, or the page index
still loading after a reload — no pins are drawn, the tools draw nothing,
the panel says "Looking this address up in the project…", Freeze, ⇧P,
Compare with Figma and recordings wait ("The page is still loading — try
again in a moment."), and the page isn't renamed after the frame's title.
Every gesture binds its page when it starts: a new comment when its pin is
placed, a drawing at pointer-down, a copy edit when the block is opened, a
freeze when it starts. A comment is saved to its page even if the site has
moved on meanwhile; a stroke or a copy edit still under way when the page
on screen changes is not saved at all — the stroke is dropped, the edit
ends with "The page changed while you were editing, so your copy change to
… wasn't saved." and a "Copy the text" button. A half-written reply is kept
for its thread and is back when the thread is opened again. A recording
belongs to its comment's page (a new comment's, or the thread's), and an
image attached on a page that isn't in the project yet adds the page first
and is uploaded to it (never kept inside the comment instead). Rows that
come back after the site moved on — a resolve, an edit, a reaction — only
ever land in their own page's lists, never in the one on screen.

**Who adds.** Editors and admins. Viewers, and anyone on a view-only link,
follow into existing pages and never add one; on a pending page the panel
says "No comments on this page yet." and their tools are off as always.

**Redirects and the site's own moves.** When the site answers an address
from another one (`/old-shop` → 302 `/shop`), or moves its own address on
boot before anyone has used the page (a canonical path with
`replaceState`), it is the page that was asked for — also when the other
address has a page of its own. When the address it landed on has none, it is
recorded as another address of that page (the alias API) a second after the
document has loaded, so browsing there later opens the same page.

**Sign-in screens.** A sign-in screen is a page whose point is a sign-in
form: a password field that is really on screen, in the page's main content
(not a header, menu, sidebar or dialog — shop themes hide a mini-login in
every header), near the top, in the page's only or biggest form — so a
checkout's "create an account" field far below doesn't count
(`src/lib/frame/signin.ts`, the one rule for the workspace's sign-in banner
and for Auto pages). A sign-in form is never another address of a page, and no alias leads anywhere while one is shown. A
redirect or a client-side guard (`history.replaceState` to `/login` after
the page's scripts ran) that ends on a sign-in form is the page that was
asked for — the app URL keeps that address — with the usual "The site sent
you to its sign-in page" banner. A sign-in screen browsed to directly is a
pending page like any other, but the first markup on it asks first: "This
looks like a sign-in screen — add it to the project as a page anyway?"
(**Add as a page**); what was made waits meanwhile and goes through on yes
(the comment is sent, the drawing saved, the copy change made). The answer
is remembered per project for the tab's session.

**Another website (D1).** Only the start page's exact host counts (`www.`
ignored). Anywhere else the markup is hidden and nothing is added:
"You've left x.com — Auto pages only adds pages on x.com", with **Back**
(the last address on the start website) and, when the project has a page
for that exact address, **Open “<title>”**, which opens it as its own
review; Back from there returns to the last address on the start website.

**Frozen pages (D7).** A page frozen in place, reached while browsing,
opens its frozen copy straight away (the live page isn't loaded first) and
browsing pauses there: "Frozen version of “<title>” · Back to the live
site". Comments are made on the frozen copy, as on any frozen page. "Back
to the live site" shows the live address again — with the markup hidden and
"“<title>” is frozen in Redline — its comments are on the frozen version.
· Show frozen version", the panel saying the same, and no Freeze button or
Frozen chip, since the frame shows no page of the project — and browsing
goes on from there. A link clicked
inside the frozen copy goes on live at its target. Saved states (tabs)
never open by themselves. Freezing a page reached by browsing adds it if
needed and freezes that page.

**Reload, scripts, freeze.** R reloads the address the frame is on (not
the start page); the scripts switch, freeze and unfreeze, a crash and a page
that escaped after a login all load the frame the same single way
(`FrameController.load`).

**Browser history.** Each load gets a fresh `<iframe>` (keyed by its load),
which adds no entry to the browser's history; the workspace pushes one entry
per site navigation itself, carrying the address in `history.state`, and
loads it again on Back and Forward. Moves inside a single-page app are the
frame's own history entries, and Back steps through them natively. The app
URL follows the page on screen with `history.replaceState`, which Next.js 16
takes as a same-tree restore: the workspace is never rebuilt. (Next reloads
the whole page on Back to an entry without its own mark, `__NA`; the
workspace's first entry gets that mark only after the router's effects, so
the address is merged into it once the mark is there — `markEntry` in
session.ts explains the contract, and the Back step of the "following a
link" test catches a regression.) (The plan's
fallback, `/r/<start>?p=<id>`, wasn't needed; the spike and the tests check
that the workspace's elements and the frame's document survive a switch,
Back and Forward.)

**Two reviewers.** Two people commenting on the same new address at once
get one page (ensure's `page_keys` claim). Each workspace learns of pages
added elsewhere from the project channel (a Supabase broadcast) or a poll of
the index — every ten seconds while the switch is on, once a minute while
it is off (only to notice the switch), never before migration 012 — and
when the tab comes back into view; a pending page someone else has added
becomes that page, with their pins.

**Off.** With the switch off the workspace behaves as before: leaving the
page shows "You've left the reviewed page — … Comments are hidden.", with
Back and "Review this page" — or **Open “<title>”** when the project has a
page for that address already. (Two small changes apply either way: Back
and Forward now step through the frame's addresses, and pages added by hand
are named after the site the way Auto pages names pages: "Acme — Fixture
page" becomes "Acme".)

## Tests

- `tests/page-key-lib.spec.ts` — tables of addresses that are and aren't the
  same page, folder plans, page names, `isLegacyState`.
- `tests/autopages-api.spec.ts` — ensure, races, folders and section pages,
  renamed and moved folders, manual dedupe, hosts, aliases, roles, the Free
  plan, adoption with markup untouched, detach, ambiguity, uploads, and the
  project page (chip, badges, "Make it a separate page", "Make this a tab
  of…", the switch).
- `tests/autopages.spec.ts` — the workspace: following links, the mega
  menu, the address field, single-page app routes, hash routes, Back and
  Forward; one load per navigation and the same document across a switch;
  pending pages, the first comment / drawing / copy change adding the page
  in its folders; redirects, boot-time moves and sign-in redirects; another
  website; new-tab links; two reviewers at once and the index refresh;
  viewers; a draft surviving a navigation; a failing ensure; Share on a
  pending page; Freeze; frozen pages reached by browsing; the top bar's
  switch; the page switcher.
- The fixture server (`tests/fixtures/server.py`) serves "Fixture House", a
  small shop at clean paths (`/`, `/shop`, `/shop/rings/gold-ring`, …,
  `/old-shop` → `/shop`, a link to `127.0.0.1` as another website). It
  replaced the directory listing at `/`, which nothing used.
- Because a project now holds one page per address, specs that add several
  pages to one project give each its own address (a hash route of the
  fixture, or another fixture file).

## Known limits

- A form the browser submits itself (a POST login) still adds a history
  entry inside the frame, as before; Back from the page it led to reloads
  that frame's previous address outside the proxy.
- The folder preview on a pending page is worked out in the browser; when
  the server files the page elsewhere (a folder renamed by someone else a
  moment ago), the toast after the first comment says where it really went.
- A tab's open-thread badge comes from the page index (refreshed every ten
  seconds to a minute); the tab on screen counts live.
- The hidden live frame keeps running behind a tab. When it moved by itself
  meanwhile (a timer, a redirect), "Page" follows it to where it is now.
- If `/about` is being added at the very moment `/about/team` makes the
  "About" folder, `/about` can end up at the root; it is never wrong, just
  not tidied.
- Pages added before migration 012 claim their address lazily, the first
  time it is looked up.

## Merge

Two pages of the same website that should be one — a page added twice
before Auto pages existed, an old address and a new one, staging pages
moved in from another project — are merged: everything on one page (the
*source*) moves onto the other (the *target*), and the source is tucked away
under **Merged pages**, from where the merge can be undone. Nothing is ever
deleted by a merge (owner's decision D5).

### Where

- A page card's menu (⋯ or right-click): **Merge into another page…**
- With two or more pages selected: **Merge pages…** in the selection bar
  (and the selection's right-click menu) — pick the page that stays.
- A link to `/p/<project>?merge=<page>` opens the dialog for that page on the
  project page (once; the parameter is dropped). `openMergeDialog(projectId,
  pageId, router?)` and `mergeHref()` in `src/components/home/MergeDialog.tsx`
  build it. The workspace shows editors a quiet chip "2 pages share this
  address · Merge…" (on a phone, the merge icon and the count) whenever the
  address on screen belongs to two or more pages of the project, and it
  links there (`components/workspace/DuplicateChip.tsx`).

Editors and admins merge; it needs edit access to **both** pages' projects.

### Step 1: the page that stays

This project first: pages at the **same address** at the top, then the
folder tree; then the other projects the caller can edit (opened one at a
time). Some pages can't be picked, and say why on their row (and in a
sentence on hover):

| Note | Why |
| --- | --- |
| this page | the page being merged |
| other website | a different host, `www.` ignored (D1): staging and live are never merged — `staging.x.com`, `x.com` and `shop.x.com` each keep their own comments |
| saved state | a tab of a page; make it a separate page first |
| uploaded file / website page | an uploaded file only merges with another uploaded file |

### Step 2: what moves

The dialog says exactly what moves — "Moves 12 comments (4 replies), 3
drawings, 2 copy changes and 1 saved state from “Rings (old)” into “Rings”.
“Rings (old)” goes to Merged pages — you can undo this." — and, when it
applies:

- **Also move developer comments from “Compare with Figma”** (off by
  default). Left off, they stay with the merged page: a later comparison on
  the target would find them stale and remove them.
- **Different addresses on the same website** (D8): a warning that some pins
  may not line up, and the button says **Merge anyway** (the API needs
  `confirm: true`).
- **Copy changes that stay**: a copy edit of a text block the target already
  changes stays on the merged page (one edit per block and page), listed by
  name.
- **Another project**: its members will see the comments there, and they
  leave this project.

### What moves, exactly

| Thing | |
| --- | --- |
| Comments | by thread: each root with all its replies; ids, authors, times, attachments unchanged. Developer threads only when ticked |
| Drawings | all, with their viewport |
| Copy edits | all but conflicting ones (above), which stay on the source |
| Saved states (tabs) | become tabs of the target; across projects they take the target's project and folder (undo gives theirs back) |
| Read state | per person, the marks of the moved threads are merged into the target's, the later mark winning; the source's own rows are left as they are |
| Addresses | the source's claims in `page_keys` point at the target (as aliases — or primary, for the target's own address), and the source's own address is claimed for it when nobody had; so `/r/…` links, the add-page box and Auto pages all land on the target. Claims in another project than the target's are removed (and come back on undo) |
| Title, folder, preview, viewport | the target keeps its own |
| Attachments, recordings, snapshots | not moved: they are storage URLs, and storage is never deleted |

The source afterwards: `archived_at` and `merged_into` set, nothing else
changed. It is left out of every list and count — the project page,
folders' counts and "Delete everything inside", the page switcher, the
projects list, the plan's page limit, the page index, the Agent API — and of
address matching. `/r/<source>[?c=…]` redirects to `/r/<target>[?c=…]` (following later
merges), where a one-time note says "“Rings (old)” was merged into this
page." Every per-page API call on it answers **410**, with `merged_into` and
the target's name — but only for someone who is in the target's project.
Anyone else (a cross-project merge) learns only that it went elsewhere: the
link takes them to the source's project, which says "This page was merged
into a page in another project you don't have access to." (likewise when
the target was deleted since).

Every merge writes a `page_merges` row (every moved id) and a `page_events`
row `page.merge` in the source's project — and one in the target's, when it
is another. The admin audit log is about accounts and plans, so merges are
not written there.

### Merged pages, undo, delete permanently

"**Merged pages (n)**" is a quiet link at the bottom of the project page
(next to "Delete this project…"); the project carries only the count
(`merged_count`), and the list is fetched when it opens. Each merged page shows where it went,
when and by whom, what moved and what stayed on it, and:

- **Undo merge** (editors with edit access to both projects, room in the plan): the page is a
  page again, in its folder, and gets back exactly the logged rows that are
  still on the target — plus replies written since to its threads, which
  belong with them. A thread or drawing added to the target after the merge
  stays there. Its tabs, address claims and read marks go back the same way.
  Logged as `page.unmerge`. A page merged into a page that was itself merged
  on is undone in reverse order (undo the later merge first). Right after a
  merge, the notice by the selection bar offers **Undo** too.
- **Delete permanently** (project admins, or whoever added the page — the
  rule of deleting any page): after a confirmation that says what stayed on
  it (copy changes that conflicted, developer comments left behind) is
  deleted with it, and that what was merged stays on the target. Logged as
  `page.purge`. Short of deleting the whole project, nothing else deletes a
  merged page.

Decisions where the spec was open:

- **Plan limits**: a merged page never counts and merging needs no room. Undo
  does: bringing a page back needs room like adding one (otherwise merge, add,
  undo would grow a Free project forever). Without room it answers 402 with
  the upgrade dialog — "The Free plan includes 3 pages per project. Delete or
  merge a page, or upgrade to Pro, to bring “X” back." — and the page waits in
  Merged pages, untouched.
- **"Delete everything inside" a folder** never deletes a merged page filed
  in it (it isn't counted either); it moves up with anything else the delete
  wasn't asked about — to the deleted folder's parent — so undo brings the
  page back there.
- **The target deleted** (with its comments, as any page delete): the merged
  page stays in Merged pages ("The page it went into was deleted since, with
  what was moved onto it. Undo brings this page back with what stayed on
  it."), and can be undone or deleted. Someone who isn't in the target's
  project sees "It went into a page in another project you don't have
  access to." instead of its name.

### Open workspaces

A workspace still open on the merged page learns of it from its next request
(410; polling clients on their next round), or at once from the `merged`
broadcast the merge dialog sends on the page's realtime channel (Supabase),
which only makes it ask — the 410 says where to, to those who may know.
`components/workspace/MergeFollow.tsx` — which is about the page on screen,
also one the site was browsed into with Auto pages — then:

- with nothing being written, goes to the target (`?merged=<source>` for the
  one-time note there);
- while a comment box holds text, a recording runs or an upload is on its way
  — or a write was just refused with 410, whose box gets its text back — it
  stays, and a bar says "This page was merged into “Rings”. What you're
  writing goes along." with **Go there**. What was typed goes along
  (`lib/pages/merge-carry.ts`, sessionStorage keyed by both pages) and is
  back in its box on the target: a new comment at its pin, a reply in its
  thread (threads keep their ids).

Workspaces on the target get the moved rows through the change feed, a
`markup-moved` broadcast makes them fetch at once (an undo moves rows away,
which the feed doesn't report), and the 30-second reconcile is the backstop.
A workspace still showing a drawing that moved since (a merge, an undo) can't
pull it back by saving it: the save answers 409 and the workspace reloads its
drawings. (Comments and copy edits are changed by their own id, wherever they
are, and a reply always lands with its thread.)

### Atomicity and races

On Supabase a merge is one call to `redline_merge_pages` (plpgsql,
`security definer`, execute revoked from `public`, `anon` and
`authenticated`, granted to `service_role`): it locks both page rows in id order — so A→B and B→A at
once queue instead of deadlocking, and the second finds its page merged and
is refused — re-checks what can change (both pages there, neither archived
nor a tab), moves the rows, logs them and archives the source, in one
transaction. `redline_unmerge_pages` undoes one the same way. The local
store (development and tests) does the same in one locked step.

A comment, drawing or copy edit written at the very moment its page is
merged away (the API let it through just before) would otherwise land on
the archived page. The trigger `redline_follow_merge` on `comments`,
`shapes` and `text_edits` waits for a merge holding the page and then
sends the row where the page went; a reply always goes with its thread,
also during an undo. The local store does the same.

Before migration 012 the merge items don't show, and the API answers 409
"Merging pages is not set up yet — run migration 012 first."

### API

- `GET /api/reviews/[id]/merge?into=<page>` — the summary: `same_address`,
  `warning`, `moves`, `dev`, `conflicts`; 400 with the reason when the two
  can't be merged.
- `POST /api/reviews/[id]/merge { into, include_dev?, confirm? }` — merges;
  409 `needs_confirm` for different addresses without `confirm`; 409 when
  something changed in between.
- `GET /api/projects/[id]/merges` — Merged pages (`GET /api/projects/[id]`
  carries `merged_count`).
- `POST /api/merges/[id]/undo` — undo (402 without room in the plan).
- `DELETE /api/reviews/[id]` — also deletes a merged page (Delete
  permanently).

### Tests

- `tests/merge.spec.ts` — ids moved and put back exactly, conflicts, read
  marks, tabs, lists and counts, 410s and redirects, different hosts and
  addresses, states and uploads, cross-project rights, Delete permanently,
  the plan limit, folder deletes, crossed merges, the dialogs, open
  workspaces following, the Agent API.
- The SQL functions were run on a scratch Postgres 16 (schema + 002–012,
  012 twice): merge then undo restores every row exactly (also across
  projects and in a chain), crossed A→B / B→A merges (one wins, the other
  is refused, no deadlock in 40 tries), writes racing a merge or an undo,
  conflicting copy edits, and the revoked execute rights.
