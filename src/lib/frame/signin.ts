/**
 * Whether a document is a sign-in screen: a password field that is really
 * on screen, in a form that is the point of the page. Shop themes hide a
 * mini-login in every page's header, and checkout pages carry a "create an
 * account" password field below the fold — neither makes a page a sign-in
 * screen. One rule for everyone who asks (the workspace's "the site sent you
 * to its sign-in page", Auto pages' "a sign-in form is never a page").
 */

/** Rendered and visible: has boxes, a size, and isn't hidden by its styles. */
function shown(el: Element): boolean {
  if (!el.getClientRects().length) return false;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return false;
  const style = el.ownerDocument.defaultView?.getComputedStyle(el);
  return !style || (style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity) > 0.05);
}

/** Page chrome and overlays: what is in them is not what the page is about. */
const CHROME = 'header, nav, aside, footer, dialog, [role="dialog"], [hidden], [aria-hidden="true"]';

/** Forms that someone could fill in: visible, with a visible field. */
function usableForms(doc: Document): HTMLFormElement[] {
  return Array.from(doc.forms).filter((f) => shown(f) && Array.from(f.querySelectorAll("input:not([type=hidden]), textarea, select")).some(shown));
}

export function isSignInScreen(doc: Document | null | undefined): boolean {
  if (!doc) return false;
  const win = doc.defaultView;
  if (!win) return false;
  const forms = usableForms(doc);
  for (const field of Array.from(doc.querySelectorAll<HTMLInputElement>('input[type="password"]'))) {
    if (!shown(field) || field.closest(CHROME)) continue;
    const form = field.closest("form") ?? field.parentElement;
    if (!form || !shown(form)) continue;
    // near the top of the page: within the first 70% of a screen, wherever the page is scrolled
    const top = field.getBoundingClientRect().top + win.scrollY;
    if (top > win.innerHeight * 0.7) continue;
    // the page's only form, or the biggest one (a newsletter box beside a login doesn't count)
    const area = (el: Element) => {
      const r = el.getBoundingClientRect();
      return r.width * r.height;
    };
    const biggest = forms.reduce<HTMLFormElement | null>((m, f) => (!m || area(f) > area(m) ? f : m), null);
    if (forms.length > 1 && biggest && !biggest.contains(field)) continue;
    return true;
  }
  return false;
}
