/**
 * A name for a saved state (⇧P) that says what is on screen: "Cart open"
 * for an open drawer or dialog, "Hover: Gold ring" for a card the pointer
 * holds, else "<page> — state n". Read from the frame's document as the
 * capture dialog opens (the hover is held by then, see TopBar); the person
 * can type over it.
 */

const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
const cut = (s: string, n = 36) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);

/** Rendered: has boxes and isn't hidden by its styles. */
function shown(el: Element): boolean {
  if (!el.getClientRects().length) return false;
  const style = el.ownerDocument.defaultView?.getComputedStyle(el);
  return !style || (style.visibility !== "hidden" && style.display !== "none");
}

/** What an element is called: its label, its first heading, or its text. */
function nameOf(el: Element): string {
  const label = clean(el.getAttribute("aria-label")) || clean(el.getAttribute("title"));
  if (label) return label;
  const heading = el.querySelector("h1, h2, h3, h4, [role=heading]");
  if (heading && clean(heading.textContent)) return clean(heading.textContent);
  return clean(el.textContent);
}

/** An overlay that is open: a dialog, a modal, a drawer or an off-canvas panel. */
function openOverlay(doc: Document): Element | null {
  const candidates = doc.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"], [class*="drawer" i], [class*="modal" i], [class*="offcanvas" i]');
  for (const el of Array.from(candidates)) {
    if (el.closest("[data-redline-ui]") || !shown(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 120 || r.height < 80) continue;
    return el;
  }
  return null;
}

export function suggestStateName(doc: Document | null | undefined, pageTitle: string, n: number): string {
  if (doc) {
    const overlay = openOverlay(doc);
    if (overlay) {
      const name = cut(nameOf(overlay), 28);
      if (name) return `${name.charAt(0).toUpperCase()}${name.slice(1)} open`;
    }
    // the innermost held element with something to call it by (the card, not the page around it)
    const held = Array.from(doc.querySelectorAll("[data-redline-hover]")).reverse();
    const thing = held.find((el) => el.matches('a, button, article, li, [role="menuitem"], [class*="card" i], [class*="product" i]'));
    for (const el of thing ? [thing, ...held] : held) {
      if (el === doc.body || el === doc.documentElement) continue;
      const name = nameOf(el);
      if (name && name.length <= 80) return `Hover: ${cut(name)}`;
    }
  }
  return `${pageTitle} — state ${n}`;
}
