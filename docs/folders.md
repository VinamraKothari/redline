# Folders inside a project

A project can hold folders, folders can hold folders — to any depth — and a
page sits at the project root or in exactly one folder. Every member of the
project sees every folder and every page in it; folders change nothing about
who may open what.

The project page also shows, on every page card and folder card, how many
threads are still unresolved: a red count for people's comments and, only
when there are any, a violet `</>` count for developer comments from
"Compare with Figma". Hover the badge for the sentence. A folder's badges
add up every page inside it **and in all its subfolders**.

## Data model

`supabase/migration-008-folders.sql` created folders;
`supabase/migration-011-nested-folders.sql` lets them nest. Both run once in
the SQL editor, are idempotent and only add.

- `public.folders` — `id`, `project_id` (cascades with the project), `name`,
  `position` (manual order among the folders of the same parent, ties by
  `created_at`), `created_by`, timestamps, and since 011 `parent_id`: the
  folder it sits in, `null` = the top level of the project.
- `public.reviews.folder_id` — nullable reference to `folders.id` with
  `on delete set null`. `null` means "at the project root".
- Migration 011 adds `parent_id` (with an index on
  `(project_id, parent_id, position, created_at)`) and a trigger. **It changes
  no existing row**: every folder gets `parent_id = null`, the column's
  default, so it stays a top-level folder; every page keeps its `folder_id`;
  comments, drawings, copy edits and previews are untouched.
- `parent_id` references `folders.id` with `on delete cascade`, but only as
  a backstop — the app always moves children up or deletes them explicitly
  (see below).
- The trigger `folders_check_parent` (before insert, or update of
  `parent_id` / `project_id`) refuses a parent in another project, a folder
  that is its own parent, and a cycle (the new parent is the folder or one
  of its descendants, found with a recursive CTE). It takes a per-project
  advisory lock first, so two moves made at the same moment (A into B, B into
  A) can't both pass: the second waits for the first and then sees it. The
  API checks the same rules first, with a friendlier message; the trigger is
  the safety net.

The local JSON store (`.data/redline.json`) keeps a `folders` map with the
same optional `parent_id`, and refuses the same cycles in `updateFolder`.

**Before migration 011 has run on Supabase** folders keep working one level
deep: every folder reads as top-level (the rows have no `parent_id`), and
creating top-level folders, moving pages and deleting folders work as
before. Creating a folder inside a folder, or moving a folder into one,
answers 409 "Nested folders are not set up yet — run migration 011 first."
(Before migration 008 the project page shows no folders at all, and creating
one answers 409 "Folders are not set up yet — run migration 008 first.")

A refusal from the storage is the caller's to fix, never a 500: the
adapters throw a `FolderWriteError` (lib/folders.ts) with a status, which
`guarded()` answers as is — 400 for a loop the local store or the trigger
caught (two moves that cross, each having passed the route's check), 409 for
a missing migration.

No RLS changes: folders are read and written through the API (service key).

The pure tree logic — children map, path, descendants, the cycle check,
recursive counts, the preview pick, the reparent and delete plans — lives in
`src/lib/folders.ts` and is tested on its own in `tests/folders-lib.spec.ts`.

## Routes

| Where | What |
| --- | --- |
| `/p/[id]` | the project root: top-level folders first, then the pages in no folder |
| `/p/[id]/f/[fid]` | inside a folder, at any depth: its subfolders first, then its pages; "Review" and "New folder" create there |
| `GET /api/projects/[id]` | the project with `folders` (every folder at any depth, each with `parent_id`) and `counts` (`{ [reviewId]: { open, dev } }`) |
| `POST /api/projects/[id]/folders` `{ name, parent_id? }` | create (edit role; name 1–60 chars), after the parent's other folders; a `parent_id` of another project or none at all → 400 |
| `GET /api/projects/[id]/folders/[fid]` | `{ folder, path, counts: { folders, pages, comments }, canDeleteContents, reason }` — what deleting would touch, at any depth (any member) |
| `PATCH /api/projects/[id]/folders/[fid]` `{ name?, position?, parent_id? }` | rename / reorder / move (`parent_id: null` = top level); into itself or one of its own folders → 400 "A folder can't go inside itself or one of its own folders." |
| `DELETE /api/projects/[id]/folders/[fid]?contents=move\|delete` | delete (default `move`); answers `{ ok, folders, pages }` — what was removed |
| `PATCH /api/reviews/[id]` `{ folder_id }` | move a page (`null` = root); 400 when the folder belongs to another project |
| `POST /api/reviews` `{ …, folder_id }` | create a page inside a folder |

Admins and editors may create, rename, move and delete folders and move
pages; viewers only browse. Moving a page to another project clears its
folder. Folders themselves don't move between projects.

The Agent API (`docs/agent-api.md`) names a page's place by its full path:
`page.folder` is `"Shop / Checkout"`, `null` at the root.

## What deleting a folder does

The dialog asks, whenever the folder holds anything (an empty folder just
asks “Delete the empty folder “X”?”):

- **Move its contents up to "Parent"** (or "…to the project") — the default.
  Only the folder row goes. Its subfolders move into its parent, after the
  folders already there, in their order; its pages move into its parent
  too. Nothing is lost: "The 2 folders and 3 pages inside move up to "Shop"
  — nothing is deleted." Any editor may do this (`?contents=move`).
- **Delete everything inside** (`?contents=delete`) — the folder, every
  subfolder and every page in them, with their comments, drawings, copy
  edits and previews. The option shows the exact counts from
  `GET …/folders/[fid]` and the confirm button is red and says the
  consequence: "Delete the folder, 3 subfolders and 12 pages with 41
  comments" (comments = every thread and reply on those pages). Each page
  goes through the same delete as a single page (the review row, and
  everything hanging off it by its cascades); then the folders, deepest
  first. Only what the route counted and checked is deleted: it hands the
  adapter the exact page ids and folder ids (`DeepDeleteScope`). A page or
  folder that turned up inside between the check and the delete is never
  deleted — it moves up to the deleted folder's parent, as with "move". Allowed for project **admins**, and for an editor who
  **created every page** in the subtree — the rule for deleting one page,
  applied to each. Anyone else sees the option disabled with the reason, and
  the API answers 403 "Only project admins can delete pages other people
  added — move the contents up instead."

On Supabase both are a handful of round trips. The route reads the
project's folders once and hands that tree to the adapter, which reads
nothing again. "Move" moves every subfolder up in one statement
(`parent_id = <parent> where parent_id = <folder>`, so one the caller hadn't
seen yet goes up too instead of being cascaded away), then sets each one's
position (PostgREST can't add an offset in one statement), moves the pages
in one statement and deletes the row. "Delete" uses `in(…)` deletes and
updates in slices of 100. Should a page still slip into the subtree in the
last moment, its folder's delete sets its `folder_id` to null (the root): a
page is never deleted that wasn't checked.

With pages selected alongside folders, the dialog says them apart: "The
selected page is deleted with all its comments, whichever you choose below",
and the red button reads "Delete the folder (12 pages with 41 comments
inside) and 1 selected page".

Deleting the folder you are standing in (**Delete this folder…** at the
bottom of a folder page) takes you to the nearest folder above it that is
still there, or the project.

## Moving folders

Folders move like pages: by drag and drop, or with **Move to folder…**, for
one card or a whole selection of pages and folders. A folder can never go
inside itself or one of its own folders: the dialog disables those places,
the client leaves them out, the API refuses them (400) and the trigger
refuses them again. A moved folder takes everything inside it along and
lands after the folders already in its new place.

**Move to folder…** is a dialog with the project as an indented tree:
"Project root" first, then the folders, nested, each with how many pages sit
directly in it. Branches fold open and shut (all open up to 40 folders,
else only down to where the items are now). The current place is marked
"current" and disabled; a moved folder is marked "can't go inside itself"
("moving" on a phone, where the long note would squeeze the name) and the
folders below it "inside it" — on the row, since a touch screen shows no
tooltip — and all of them are disabled. Arrow keys move between the
places that can be chosen (they are radios), Enter moves; a long tree
scrolls inside the dialog.

## In the UI

- The **section heading** says what the grid below holds, the same way at
  the root and in a folder: "In this project · 2 folders · 3 pages", "In
  this folder · 1 folder", "In this folder · Empty".
- **New folder** next to the section heading — at the root and inside any
  folder, where it creates the folder in the one you're in. Type a name,
  Enter saves, Esc cancels.
- **Breadcrumb**: `‹ Projects / Project › Shop › Checkout`. Every place but
  the last is a link, and while cards are being dragged a drop target (the
  project's name puts them back at the root). A trail of more than four
  places keeps the project, the parent and this folder and folds the rest
  into a **…** menu of the folders in between; names truncate, so a phone
  never scrolls sideways.
- **Folder cards** caption what sits directly inside, file-manager style —
  "2 folders · 3 pages", "1 page", "3 folders", "Empty" — and when anything
  inside changed. The preview mosaic shows the folder's own pages first,
  then pages from its subfolders, breadth-first, so a folder that holds only
  folders still gets a picture.
- Folder card menu (⋯, or a right-click): Open, Rename, Move to folder…,
  Delete folder….
- Page card menu (⋯): **Move to folder…** opens the same tree dialog.
- **Drag and drop**: drag a page or folder card (or a selection) onto a
  folder card or onto a place in the breadcrumb. A target that would be
  invalid — the folder being dragged — shows no highlight and takes nothing.
  This is native browser drag and drop, which touch screens don't offer — on
  a phone or tablet, use "Move to folder…" instead.

## Selecting several pages and folders

Page and folder cards can be selected the way files are in a file manager,
then moved or deleted together.

- **Rubber band**: press on empty background around or between the cards
  and drag; a blue rectangle selects every card it touches, folders
  included. Hold Ctrl (Cmd on a Mac) to toggle those cards within the
  existing selection instead. Dragging near the top or bottom edge scrolls
  the page. It works with a mouse or pen; on a touch screen the finger
  scrolls instead.
- **Click** a card's preview or its padding to select just that card;
  **Ctrl/Cmd+click** adds or removes one; **Shift+click** selects the range
  from the last clicked card, in the order the grid shows them (folders
  first). The title is still a link, and a **double-click** on the preview
  opens the page or folder. On a touch screen a tap on the preview opens it.
- **Keys**: Ctrl/Cmd+A selects every card in view (folders and pages), Esc
  clears, Delete or Backspace asks to delete the selection, Enter opens the
  one selected card. A click — or a right-click — on empty background clears
  too.

With one or more cards selected, a bar at the bottom of the window says what
is selected ("2 folders, 3 pages selected") and offers **Move to folder…**,
**Move to project…** (pages only — it is hidden while folders are selected)
and **Delete** for all of them (viewers see only the count). Deleting pages
only asks in the page dialog, and only deletes what the caller may delete —
an admin any page, an editor the pages they created; the dialog says "2 of 3
can be deleted" when that is fewer than were selected. A selection with
folders in it asks in the folder dialog above, with the same choice for the
folders' contents; the pages selected alongside are deleted either way, as
far as the caller may. Each page and folder is a separate API call (pages
together, folders one after another), and failures are reported in one line
just above the bar ("Couldn't move 1 of 2 folders and 3 pages: …"); the page
reloads to show where everything really is. A card that leaves the view
(moved, deleted) also leaves the selection.

**Dragging** a selected card drags the whole selection — the pointer
carries a small stack with the count. Dragging a card that is not selected
moves only that card. The drag carries JSON arrays of ids: review ids under
`text/redline-review` (a bare id is still accepted) and folder ids under
`text/redline-folder`.

**Right-click** a card for the same actions as its ⋯ menu (pages also get
"Open in new tab"); when the card is part of a selection of several, the menu
acts on all of them ("Move 1 folder and 2 pages to folder…", "Delete 3
pages…", "Open all in new tabs" — the browser may ask to allow pop-ups for
the extra tabs). Right-click the empty background for New folder, Select
all and — inside a folder — Up to the parent folder and Back to project.
Shift+F10 or the context-menu key opens the same menu for the card that has
the keyboard focus; the ⋯ button remains the accessible path.
