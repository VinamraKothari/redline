/**
 * What changed, in product language. One entry per release day, newest
 * first; the changelog page groups them by month.
 */
export interface ChangelogEntry {
  /** ISO date, YYYY-MM-DD */
  date: string;
  title: string;
  /** one short paragraph per change */
  items: string[];
  /** a small label for the kind of release */
  tag?: "new" | "improved" | "fixed";
}

export const CHANGELOG: ChangelogEntry[] = [
  {
    date: "2026-11-30",
    title: "Copy or move markup to the right page",
    tag: "improved",
    items: [
      "“Copy or move to…” on a page's menu takes its comments to the page with the same address in the project you pick. Comments made on /diamonds land on that project's /diamonds — never on its landing page. When the project has no page for that address yet, one is made for it, filed by its address the way Auto pages files pages — the dialog says exactly where, at the top level or in a folder.",
      "Copy is the default: the original stays exactly as it is, and the copy gets its own comments from now on. Move takes everything along, and can always be undone — anything people added to the page in the other project since stays there.",
      "Undo is where you'd look for it: on the notice right after, under “Brought in” at the bottom of the project the comments went to, under “Moved away” (formerly Merged pages) in the project they came from, and in a quiet line above the page's comments.",
      "You can still pick a specific page instead — in this project or another, even one with a different address. Then Redline says clearly that comments made on /diamonds will show on, say, “Home”, and that pins may land on the wrong elements. Pages of another website stay out of reach.",
    ],
  },
  {
    date: "2026-11-30",
    title: "Auto pages: browse a whole site, review every page",
    tag: "new",
    items: [
      "Turn on Auto pages for a project (admins, next to Members) and just browse the site in Redline: the first comment, drawing or copy change on a page adds it to the project, filed in folders that follow the site's addresses. Pages you only look at aren't added.",
      "Every page of a site exists once per project. Opening an address the project already has — by browsing, from the page switcher or by pasting it — shows its existing page with all its comments, even when the address has a slash, a query or a different spelling.",
      "Save a state as a tab: open the cart drawer, a dialog or hover a card, press ⇧P, and it's kept as a tab of the page for everyone, named for what's on screen (“Cart open”). Pick “Page” to go back to the live page exactly as you left it. Saved states from before now live as tabs too — nothing was deleted.",
      "Two pages that are really the same one can be merged: everything on them moves to the page that stays, and the merge can be undone from Merged pages.",
      "Exports and the agent API know about tabs: the Jira CSV and Markdown can include a page's saved states, and deleting a page asks whether to keep its tabs as separate pages or delete them too.",
    ],
  },
  {
    date: "2026-11-29",
    title: "Folders inside folders",
    tag: "new",
    items: [
      "Folders can now hold folders — as deep as you like. Press New folder inside any folder; the breadcrumb shows the whole way down (Project › Shop › Checkout), and every step of it is a link and a place to drop cards.",
      "Folders move like pages: select them with a click, Ctrl/Shift-click, Ctrl+A or a rectangle, drag them onto another folder or the breadcrumb, or use Move to folder…, which now shows the whole project as a tree.",
      "Deleting a folder asks what happens to what's inside: move it all up one level (nothing is lost), or delete everything inside — with the exact number of folders, pages and comments on the red button. Only admins, or whoever added every page inside, can do the second.",
      "A folder card adds up the unresolved comments of everything inside it, shows previews from its subfolders when it has no pages of its own, and says what it holds: “2 folders · 3 pages”.",
    ],
  },
  {
    date: "2026-11-29",
    title: "Freeze keeps the hover",
    tag: "fixed",
    items: [
      "Freezing a page (⇧F) no longer fails with “The site returned 404” and a “You've left the reviewed page” banner, and the frozen copy opens at the spot you were scrolled to.",
      "Press ⇧F (or ⇧P to save a state as a new page) with the pointer on a card or menu and the copy keeps it hovered — styles from the page's :hover rules, Tailwind's included, and menus its scripts opened. The toast tells you when it kept a hover.",
      "Freezing again right after unfreezing shows the new copy, and unfreezing opens the live page where you were scrolled to.",
      "A page you clicked through to is no longer frozen under this page's address: the toast offers “Review this page” instead. If you moved to another address inside the site (a link its router handled), ⇧F asks first and “Freeze anyway” goes ahead.",
    ],
  },
  {
    date: "2026-11-24",
    title: "Change the copy of any page",
    tag: "new",
    items: [
      "Change the copy of any page right in Redline: press T, click any text and type — like a text layer in Figma. The new words keep the page's exact font, size and spacing; bold, italic, underline and links are a shortcut away, and ⌘Z works while you type and after you've saved. Nothing changes on the live site.",
      "Switch between Original, Edited and Changes at the top: Edited shows the page exactly as it would read with the new copy, Changes marks what was added and struck through. The new Copy tab lists every change with its before and after, ready to copy for a developer — and notices when the site already says the new text.",
    ],
  },
  {
    date: "2026-11-21",
    title: "Select several pages, pins where you click, complete account pages",
    tag: "improved",
    items: [
      "Comment pins now sit exactly where you click and drag smoothly: the marker is a circle centred on the spot you commented on, and a pin you drag stays under the pointer where you grabbed it instead of jumping up.",
      "Pages whose addresses look like Redline's own (/account, /pricing, …) now load all their images and icons — a shop's account page no longer shows broken product images or missing icons.",
      "Select several pages at once — drag a rectangle around them, Ctrl/Shift-click, or Ctrl+A — then move or delete them together; right-click any card for its actions.",
    ],
  },
  {
    date: "2026-11-20",
    title: "Review pages behind a login",
    tag: "new",
    items: [
      "Review pages behind a login — sign in once in Browse mode; Redline keeps the session for your account. The top bar shows “Signed in to <site>” while it does; “Forget login” signs you out again. Teammates sign in themselves — nobody shares a session.",
      "Forms inside a reviewed page now work the way the site built them: a React or Vue login posts as it would on the real site, and a classic form submits to the site and shows the next page. Before, every form was blocked or turned into a query string.",
    ],
  },
  {
    date: "2026-11-16",
    title: "Shared links work the moment you're invited",
    tag: "fixed",
    items: [
      "Inviting someone who already uses Redline adds them to the project right away — before, their access only arrived after they had opened another Redline page, so a shared link could look dead.",
      "Opening a project or review you're not a member of now says so, shows which account you're signed in with, and offers to switch accounts — instead of a generic “doesn't exist” page.",
    ],
  },
  {
    date: "2026-11-04",
    title: "Folders inside projects and unresolved-comment badges on page cards",
    tag: "new",
    items: [
      "Group the pages of a project into folders: create one next to the page list, drag pages onto it or pick “Move to folder…” from a page's menu, and open it like any page. Deleting a folder puts its pages back in the project — nothing is lost.",
      "Every page card (and folder card) shows a small red count of unresolved comment threads, and a violet count of open developer comments when there are any, so you can see at a glance what's still pending without opening the page.",
    ],
  },
  {
    date: "2026-09-30",
    title: "Plans, a pricing page and a proper site",
    tag: "new",
    items: [
      "Free, Pro and Team plans, with limits on projects, pages, people and Figma comparisons. Pay by card via Stripe; manage your plan under Account → Billing. Card details never touch Redline.",
      "Settings (press ,) choose which developer comments you see, by category and severity.",
      "New pages around the app: pricing, how it works, this changelog, and the privacy, terms and imprint pages.",
    ],
  },
  {
    date: "2026-09-27",
    title: "Developer comments speak plainly",
    tag: "improved",
    items: [
      "Every difference between the page and its Figma frame is now one comment with one cause, written the way you would say it to a colleague: “Reads ‘Ship faster’, the design says ‘Ship better’.”",
      "Findings are labelled by category (copy, typography, spacing, …) and severity, so a long list can be triaged at a glance.",
    ],
  },
  {
    date: "2026-09-18",
    title: "Compare with Figma",
    tag: "new",
    items: [
      "Paste a link to the Figma frame of the page you are reviewing (⇧G). Redline compares the live page with the design and pins a violet developer comment on every element that differs — copy, font size and weight, colours, spacing, position, images, buttons and section sizes.",
      "Developer comments live in the same panel as everyone else's, can be replied to, resolved and exported to Jira.",
    ],
  },
  {
    date: "2026-09-12",
    title: "Recordings that last",
    tag: "fixed",
    items: [
      "Each clip gets its own recorder, so back-to-back recordings no longer bleed into each other. Clips are smaller and their duration shows correctly in every player.",
      "When a recording can't start — a blocked screen-share permission, an unsupported browser — Redline now says why.",
    ],
  },
  {
    date: "2026-09-11",
    title: "Recordings, viewport ranges, read & unread",
    tag: "new",
    items: [
      "Record your screen straight into a comment: a short clip says more than three paragraphs about a broken animation.",
      "A thread can apply to several viewports at once (“Desktop + Tablet”) and follows its element to each of them.",
      "Threads with new replies are flagged unread; U toggles a thread, ⇧U marks everything read, and the state follows you between devices.",
      "Save the current state as a new page (⇧P): open drawers, dialogs and locked menus become a frozen page everyone can comment on.",
      "Lock hover (H) keeps a CSS or script-driven menu open while you move the pointer to comment on it.",
      "Every action has a shortcut; press ? in a review to see them.",
      "PNG and Jira exports are rendered on the server: scroll-animated sections are revealed and lazy images are waited for, so the screenshots show the whole page.",
      "Pins stay in sync while the page scrolls, and saved states and exports are sturdier on long pages.",
    ],
  },
  {
    date: "2026-09-09",
    title: "Sign in with Google, projects and roles",
    tag: "new",
    items: [
      "Everyone signs in with Google. Reviews live in projects; invite people by e-mail as viewers, editors or admins and they see every page in the project.",
      "Live cursors show who is looking where; comments can carry a title, and Jira exports include the attachments.",
      "A landing page with a URL box: paste an address, sign in, and the review opens right after.",
      "Page previews are rendered on the server, so project pages show a thumbnail of every page.",
      "Client-side apps run for real: scripts, fetch calls and dynamic chunks go through the proxy, and a page whose scripts crash falls back to a static render instead of a blank frame.",
      "Pages and projects can be renamed and pages moved between projects. Consent managers no longer block a site's own scripts.",
    ],
  },
  {
    date: "2026-09-08",
    title: "Redline 0.1",
    tag: "new",
    items: [
      "The first release: load any live website through Redline's proxy, pin comments to elements, draw on the page, inspect typography, colours and spacing, measure between elements and share the marked-up canvas with a link.",
      "Hosted on Vercel with Supabase for data and realtime; without a database configured it runs from a local file.",
    ],
  },
];
