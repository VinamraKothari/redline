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
workspace — see [Tabs](#tabs). **Part D** merges pages, and copies or moves them between projects — see [Copy or move](#copy-or-move).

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
Moving a page to another project with "Copy or move to…" takes its tabs
along (and "Undo move" brings them back); before migration 013, "Move to
project…" left them behind as separate pages (and a tab moved on its own
becomes a separate page first). A folder's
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
- Merging a page moves its tabs to the page that stays (see [Copy or move](#copy-or-move)).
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
  back exactly those (see [Copy or move](#copy-or-move)); plus the functions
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

## Copy or move

Markup belongs to the page with its **address**. "Copy or move to…" takes a
page's markup to the page with the same address in the project you pick — the
one that is there, or a new one filed by its address — or onto a specific
page someone picks, in this project or another; never onto a page with
another address unless someone picked exactly that page, after a warning. Two pages
of a project that should be one are **merged**. Every copy, move and merge
is logged and can be undone from where people look for it.

The owner's rule: **a copy never touches the source, a move is always
undoable, and nothing is lost.** "Remove copies" is the one place where
Redline deletes markup on its own account, and it only ever deletes copies
— exactly the rows one copy made, while nobody has worked on them.

### Where

- A page card's menu (⋯ or right-click): **Copy or move to…** (in place of
  the former "Move to project…" and "Merge into another page…").
- With two or more pages selected: **Merge pages…** in the selection bar
  (pick the page that stays, same project); **Move to project…** moves each
  page the way "Copy or move to…" moves it, and the notice after it undoes
  them all.
- A link to `/p/<project>?merge=<page>` opens the merge dialog for that page
  (once; the parameter is dropped) — `openMergeDialog()` / `mergeHref()` in
  `src/components/home/MergeDialog.tsx`. The workspace shows editors a quiet
  chip "2 pages share this address · Merge…" whenever the address on screen
  belongs to two or more pages of the project, and it links there
  (`components/workspace/DuplicateChip.tsx`). Opened this way the dialog
  lists **only this project's other pages at the same address** — the chip
  is about exactly those; another address or project goes through "Copy or
  move to…", with its warning. Before migration 013 the card's "Merge into
  another page…" still offers every page, and a different address gets the
  same red warning and a button that says what it means ("Merge anyway:
  comments made on /a will show on “B” (/b) — pins may land on the wrong
  elements"); so does "Merge pages…" on a selection.

Editors and admins copy and move; it needs edit access to both projects.
Before migration 013 the card keeps "Move to project…" and "Merge into
another page…" as they were, and the API answers 409 "Copying and moving
pages between projects is not set up yet — run migration 013 first."

### The dialog (`components/home/TransferDialog.tsx`)

**Step 1 — where to**, two kinds of destination (the owner's correction):

- **A project** — listed first, "recommended": this project ("this
  project"), then every other project the caller can edit. Redline finds
  the page with the same address there (step 2). This project can only be
  picked when another of its pages has the address (a merge); otherwise its
  row is greyed out and says "No other page has this address here." A project whose pages are
  all on another website (D1: another host, `www.` ignored) can't be
  picked: "“Gem House (Live)” is for another website (gemhouse.com), so
  markup from staging.gemhouse.com can't go there — each website keeps its
  own comments." An empty project takes any website.
- **Or a specific page** — "Pick a page, in this project or another…" opens
  the page picker (`TargetPicker`): this project's pages at the same
  address first, then its folders, then the other projects the caller can
  edit, opened one at a time. Nothing is picked for you. Pages of another
  website, the page itself and saved states can't be picked (a note says
  why). This works whether Auto pages is on or off.

**Step 2 — what happens**, resolved by address (`pageKey`, the canonical
page rules of `ensure.ts`; `lib/pages/transfer.ts#planTransfer`):

| There | Copy | Move |
| --- | --- | --- |
| another project has a page at this address — "The markup goes onto “Diamonds” (/diamonds) in Gem House (Staging) › Diamonds." | copies onto it | a merge onto it: the original goes to Moved away in its project |
| another project has none — "A new page “Diamond Listing Page” will be created in Gem House (Staging) › Diamonds." (or "…at the top level of Gem House (Staging).") | a new page with the copies | the page itself goes (same row, everything on it) — "“Diamond Listing Page” moves to the top level of Gem House (Staging), with everything on it." |
| this project has another page at this address | — | today's duplicate merge |
| this project has no other page at it | — | nothing to do; "Choose another page instead…" |
| a page picked (any project, any address of the same website) — "The markup goes onto “Home” (/) in Gem House (Staging)." | copies onto it | a merge onto it |

A new page — or the page moved — is filed exactly as Auto pages would file
it (`place.ts`, auto folders, `auto_placed`), whether Auto pages is on in
that project or not: `/diamonds` goes inside the "Diamonds" section folder
when the project has it, and at the root otherwise (D4: `/about` alone
stays at the root) — and the dialog says which. Filing can also move a
section page the project already had into a folder made for its section
(`/shop` into a new "Shop" when `/shop/rings` arrives, D4). Both are logged
(`folders_created`, `refiled`: each moved page with its old folder, auto
folder and `auto_placed`), and undo takes them back (`redline_unfile`): the
section page returns to where it was while it still sits where filing put
it and that folder holds nothing else, and the folders made go while they
are empty. A copy or move that is refused takes its filing back the same
way.

**Step 3 — copy or move**, radio buttons, **Copy** first and preselected:

- "Copy — The original stays exactly as it is in Shopping Pages; the copy
  gets its own comments from now on."
- "Move — Everything goes there; the original is kept under Moved away in
  Shopping Pages and can be undone." (with no page there: "The page itself
  goes there with everything on it, and can be moved back.")

Below: the counts ("Copies 48 comments (6 replies), 3 drawings and 1 copy
change."), developer comments from "Compare with Figma" as a checkbox (off),
the copy changes that don't go because the page there already changes the
same text, and where Undo lives. The button says what happens: "Copy 48
comments to “Diamonds”", "Copy 48 comments to Gem House (Staging)", "Move
everything onto “Diamonds”", "Move the page to Gem House (Staging)",
"Merge into “Rings”".

**A different address** only on purpose: a page picked in step 1 ("Choose
another page instead…" in step 2 goes back there with the pages open). A
picked page at another address is never picked for you, and gets a red
warning — "“Home” is a different page of the website (/). Comments made on
/diamonds will show on “Home” (/) — pins may land on the wrong elements." —
and the button says it too: "Copy anyway: comments made on /diamonds will
show on “Home” (/) — pins may land on the wrong elements" (or "Move
anyway: …"). Copy and move both work; the API needs `confirm: true`
(409 `needs_confirm` until then). A copy onto another address doesn't claim
the address for that page, so `/diamonds` still gets its own page later.
Another website stays refused, for a project and for a page.

### What a copy makes

| Thing | |
| --- | --- |
| Comments | by thread, each root with all its replies, with **new ids**; author, time, resolved, anchor, viewports, title, reactions and attachments as they were. Developer threads only when ticked |
| Drawings | all, new ids, same viewport |
| Copy edits | all but those of a text block the page there already changes (its own wins; they're listed) |
| Saved states (tabs) | copied as tabs of the target, with their markup — when that project's plan has saved states (frozen versions); otherwise left out, and the dialog says so. Each gets its own copy of its preview file |
| Read state | not copied: the copies are new to everyone |
| Attachments, recordings, snapshots | the copies point at the same stored files. Storage is never deleted — nothing in the app removes a stored file: not deleting a page, not "Delete permanently" of a merged page, not deleting a project — so a copy's images and recordings keep opening after its original is deleted (`/api/attachments/<comment>/<id>` serves inline images from the comment row itself, and redirects to the stored file otherwise) |
| Preview | a page the copy makes gets its own copy of the preview file (previews are rewritten in place under their page's id); without one it captures its own when first opened |
| Address | the project claims it for the target when it is the target's own address. A new page claims it before anything else, in the same transaction: when two copies of one page to one project race, the second finds the claim taken and is refused — "Someone added a page for this address to “Gem House (Staging)” at the same moment — try again: the markup will go onto that page." — so a project never gets two pages for one address. A move to another project is refused the same way |

The source is only read — not even its `updated_at` changes. Logged:
`page_merges` with `mode = 'copy'` and `copied` (every new id with the id it
came from and a fingerprint of the row as made, the tabs made, whether the
page was made, the folders made, the claims added), and `page.copy` in
`page_events`.

### Moving a page to another project

With no page at its address there, the page itself goes: its row changes
project and folder (filed by its address), its tabs go along, its address
claims in the old project are dropped and the address is claimed in the
new one — every comment, drawing, copy edit and read mark stays on it.
Logged as a move whose source and target are the page itself (`moved.relocate`,
`moved.tabs`, the claims), `page.move` in both projects. It needs room in
the target's plan (402), as moving a page always did; **Undo move** needs
room back home and puts it in its old folder (the root when that folder is
gone), with its tabs and claims; it is refused (409) once the page was moved
on to yet another project.

What people added to the page in the other project after the move **stays
there**, the way a merge's undo leaves later threads on the target — those
people may not be in the project it came from. Threads started after the
move (with all their replies), drawings, copy edits and tabs made since go
onto a new page at the same address, in the same folder, which takes over
the page's claims there and the read marks of those threads. Replies added
to the page's older threads go back with their thread. The undo says so:
"“Diamond Listing Page” is back in its project. 3 comments added in the
other project since the move stayed there, on a page at the same address."
(`undone.stayed`, and `stayed_on` in the `page.unmove` event.)

A link to a moved page opened by someone who is in the project it came from
but not in the one it went to leads to the project it came from, which says
"This page was moved to another project." (`/p/<id>?merged=moved`).

### Merging

Everything on one page (the source) moves onto the other (the target), and
the source is tucked away under **Moved away** in its project — archived,
never deleted on its own (D5):

| Thing | |
| --- | --- |
| Comments | by thread: each root with all its replies; ids, authors, times, attachments unchanged. Developer threads only when ticked |
| Drawings | all, with their viewport |
| Copy edits | all but conflicting ones, which stay on the source |
| Saved states (tabs) | become tabs of the target; across projects they take the target's project and folder (undo gives theirs back) |
| Read state | per person, the marks of the moved threads are merged into the target's, the later mark winning |
| Addresses | the source's claims point at the target; claims in another project are removed (and come back on undo) |
| Title, folder, preview, viewport | the target keeps its own |

The source afterwards: `archived_at` and `merged_into` set, nothing else
changed. It is left out of every list and count — the project page,
folders' counts and "Delete everything inside", the page switcher, the
projects list, the plan's page limit, the page index, the Agent API — and of
address matching. `/r/<source>[?c=…]` redirects to `/r/<target>[?c=…]`
(following later merges), where a one-time note says "“Rings (old)” was
merged into this page." Every per-page API call on it answers **410**, with
the target's name only for someone in the target's project; anyone else
learns only that it went elsewhere. Logged: `page_merges` (every moved id)
and `page.merge` in both projects.

### Undo — where it lives

- **The notice** after every copy, move and merge: what happened, **Undo**
  and **Open** (the page that has the markup now). It stays until dismissed.
- **"Brought in (n)"** at the bottom of the project the markup went to: every
  copy, move and merge into it from another project that isn't undone, with
  where it came from, when and by whom — **Remove copies**, **Undo move**,
  **Undo merge**.
- **"Moved away (n)"** (formerly "Merged pages") at the bottom of the project
  it came from: merged pages (Undo merge, Delete permanently) and pages moved
  to another project (Undo move).
- **The line on the page's comments panel**, for editors: "48 comments were
  moved here from “Diamond Listing Page” (Shopping Pages) · Undo", for copies
  "…copied here from… · Remove copies", for a page moved in "This page was
  moved here from Shopping Pages · Undo". Each viewer can dismiss it (kept in
  the browser).

**Remove copies** deletes exactly the logged copies — and only while all of
them are as they were made. When someone replied to a copied thread, or
edited, resolved, reacted to or moved a copied comment, changed a copied
drawing or copy edit, or added something to a copied tab, nothing is
deleted: "3 copied threads were replied to since — remove them by hand if
you're sure." A page the copy made goes too, when nothing else was put on
it (no other markup, no page merged or copied into it since); folders the
copy made go when they're empty. Needs edit access to the project the
copies are in.

**Undo merge** (edit access to both projects, room in the plan): the page is
a page again and gets back exactly the logged rows still on the target, plus
replies written since to its threads; a thread or drawing added to the
target since stays there. A chain is undone in reverse order. **Delete
permanently** (project admins, or whoever added the page) deletes a merged
page with what stayed on it, after a confirmation; what was merged stays on
the target (`page.purge`).

Plan limits: a merged page never counts and merging needs no room; bringing
one back does (402: "The Free plan includes 3 pages per project. Delete or
merge a page, or upgrade to Pro, to bring “X” back."). A copy that makes a
page needs room like adding one (402); a copy onto the page that is there
doesn't. "Delete everything inside" a folder never deletes a merged page
filed in it.

### Open workspaces

A workspace still open on a merged page learns of it from its next request
(410), or at once from the `merged` broadcast; `MergeFollow.tsx` then goes to
the target — or, while a comment box holds text, a recording runs or an
upload is on its way, a bar says "This page was merged into “Rings”. What
you're writing goes along." and the text goes along (`merge-carry.ts`).
Workspaces on the target get the moved rows through the change feed and a
`markup-moved` broadcast; a stale drawing save answers 409. Copies arrive as
new rows; removed copies disappear on the next fetch.

### Atomicity and races (migration 013)

Each is one call to a plpgsql function (`security definer`, `search_path`
set, execute revoked from `public`, `anon` and `authenticated`, granted to
`service_role`), and the local store does the same in one locked step:

- `redline_copy_markup` locks the source `for share` (people keep commenting
  on it meanwhile; a merge of it waits) and the target `for update`, in id
  order; creates the new page first when there is none; copies; claims;
  logs. A comment written on the source during a copy is saved and isn't
  copied when it wasn't there yet.
- `redline_uncopy_markup` locks the target, the copied tabs and every copied
  row before it checks them, so a reply or an edit being saved at that
  moment is waited for and then seen (and the removal refused) — or, when the
  removal came first, the reply to a removed copy is refused. It raises
  `redline:copy:changed:replied=…,comments=…,drawings=…,copy=…,states=…`.
- `redline_relocate_page` / `redline_unrelocate_page` move the page row, its
  tabs and claims, and log it; the undo leaves later markup on a new page
  in the other project (above).
- `redline_unfile` takes back how a copy or move filed its page.
- `redline_merge_pages` / `redline_unmerge_pages` (012) as before; the
  trigger `redline_follow_merge` sends a write racing a merge where the page
  went, and doesn't touch copies (they go to a live page).

### API

- `GET /api/reviews/[id]/transfer` — the projects it can go to (`refusal`
  for another website); `?to=<project>` or `?page=<page>` — the plan:
  `target` or `placed`, `picked`, `warning`, `modes`, counts, `dev`,
  `conflicts`, `states_note`.
- `POST /api/reviews/[id]/transfer { to | page, mode: "copy" | "move",
  include_dev?, confirm? }` — answers `{ merge, kind: "copy" | "merge" |
  "move", page, page_created, counts }`; 402 without room; 400 for another
  website; 409 `needs_confirm` for a picked page at another address.
- `GET /api/reviews/[id]/merge?into=…`, `POST /api/reviews/[id]/merge` — the
  merge (another address with `confirm: true`).
- `POST /api/merges/[id]/undo` — Undo merge, Remove copies or Undo move,
  whichever it was (409 with the reason when it can't).
- `GET /api/projects/[id]/merges` — Moved away (`pages`, `moved`); with
  `?dir=in`, Brought in (`arrivals`). `GET /api/projects/[id]` carries
  `moved_away` and `brought_in`.
- `GET /api/reviews/[id]/arrivals` — the panel line (empty for viewers).

### Tests

- `tests/copy.spec.ts` — the owner's case both ways (copy: copies of every
  comment, reply, drawing, copy edit and attachment on a new page filed by
  its address, the source compared row by row, Auto pages finding them at
  `/diamonds` and none on `/`, Remove copies restoring the project exactly,
  and the copied page moving into "Diamonds" when Auto pages makes that
  folder later; move: the page row to the other project and back into its
  old folder),
  copy and move onto a page that is there with a conflict, the address
  rules (a project never onto its landing page; a picked page at another
  address in another project after the warning, copy and move; another
  website never), refusals after a reply or an edit, attachments after the original
  is deleted, viewers, the Free plan; a section page moved into a new folder
  by the filing put back on undo (copy and move); three copies of one page
  racing to one project making one page; undo move leaving what was added
  in the other project there; an old link of a moved page for someone only
  in the project it left; copied tabs' own previews.
- `tests/merge.spec.ts` — merges: ids moved and put back exactly, conflicts,
  read marks, tabs, lists and counts, 410s and redirects, hosts and
  addresses, cross-project rights, Delete permanently, the plan limit,
  crossed merges, the dialogs (including a picked page at another address
  in the same project: copied onto and moved onto after the warning, never
  picked for you, both undone from the notice), open workspaces, the Agent
  API.
- On a scratch Postgres 16 (schema + 002–013, 012 and 013 twice): copy then
  Remove copies restores every row (also with tabs, a made page and an
  existing target with a conflicting edit), refusals after a reply, a
  resolve or a redrawn shape, a page that got more since kept, move and undo
  move (also with its folder gone, or moved on), the revoked rights; and
  races — commenting on the source during a copy (not blocked, not copied),
  a reply or an edit while copies are removed (waited for, then refused; or
  the reply refused), a merge of the source racing a copy, a merge of the
  copy's target racing it (the copies go along; Remove copies waits for that
  merge's undo), 20 copies racing 20 comments, two new-page copies (and a
  move and a copy) of one address to one project at once — one page, the
  other refused `busy` — plus filing undone (`redline_unfile`) and undo move
  leaving later markup on a new page, with its replies and read marks.
