import sharp from "sharp";
import { interceptForSiteHeaders, launchBrowser, NAV_TIMEOUT } from "./screenshot";
import { PIN_SIZE, pinCentre } from "./pin";

/**
 * Full-page renders of a review snapshot with the markup drawn on top.
 * Used for the PNG export (page in numbered sections) and for the Jira CSV
 * (one crop per comment). The snapshot is the reviewer's own DOM (see
 * serializeDocument), so what the export shows is what they saw — including
 * locked hover states and frozen pages.
 */

export interface RenderPin {
  id: string;
  /** 1-based number shown in the marker (= row order of the CSV) */
  n: number;
  x: number;
  y: number;
  color: string;
  region?: { x: number; y: number; w: number; h: number } | null;
}

export interface RenderInput {
  html: string;
  /** the page's own URL — resolves any relative reference left in the snapshot */
  baseUrl: string;
  width: number;
  pins: RenderPin[];
  /** the drawing layer as an <svg> string in page coordinates (optional) */
  overlaySvg?: string | null;
}

export interface FullRender {
  /** PNG of the whole page with markup */
  png: Buffer;
  width: number;
  height: number;
}

const MAX_HEIGHT = 40_000;
const FULLPAGE_LIMIT = 16_000;

/** Undo the proxy's URL rewriting so a browser outside Redline can load the assets straight from the site. */
export function unproxyHtml(html: string, baseUrl: string): string {
  let out = html.replace(/https?:\/\/[^/"'\s)]+\/api\/proxy\?url=([^"'\s)&]+)/g, (_m, enc: string) => {
    try {
      return decodeURIComponent(enc);
    } catch {
      return enc;
    }
  });
  // the bridge is meaningless outside the reviewer; keep the rest of the scripts out too
  out = out.replace(/<script\b[^>]*\bsrc=["'][^"']*\/bridge\.js["'][^>]*>\s*<\/script>/gi, "");
  out = out.replace(/<script\b[\s\S]*?<\/script>/gi, "");
  const extra = `<base href="${baseUrl.replace(/"/g, "&quot;")}"><style data-redline-render>
html{scrollbar-width:none}html::-webkit-scrollbar{display:none}
*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}
[data-redline-hover-lock]{}
</style>`;
  return /<head[^>]*>/i.test(out) ? out.replace(/<head[^>]*>/i, (m) => m + extra) : extra + out;
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * Numbered markers (and dashed region boxes) as an SVG the size of the page.
 * Drawn like the workspace pins: a circle centred on the anchor with a 2px
 * white ring (an SVG stroke straddles the edge, hence the radius + 1).
 */
export function pinsSvg(pins: RenderPin[], width: number, height: number): string {
  const r = PIN_SIZE / 2 + 1;
  const parts: string[] = [];
  for (const p of pins) {
    // same edge handling as the workspace (1:1 here), and kept off the bottom edge of the image too
    const c = pinCentre(p.x, p.y, 1, width);
    const x = c.x;
    const y = Math.min(height - (r + 1), c.y);
    if (p.region) {
      parts.push(
        `<rect x="${p.region.x}" y="${p.region.y}" width="${p.region.w}" height="${p.region.h}" fill="${esc(p.color)}" fill-opacity="0.08" stroke="${esc(p.color)}" stroke-width="2" stroke-dasharray="6 4" rx="3"/>`,
      );
    }
    parts.push(
      `<g><circle cx="${x}" cy="${y}" r="${r}" fill="${esc(p.color)}" stroke="#fff" stroke-width="2"/>` +
        `<text x="${x}" y="${y + 4.5}" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="13" font-weight="700" fill="#fff">${p.n}</text></g>`,
    );
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${parts.join("")}</svg>`;
}

/** Make the client's drawing SVG self-contained (namespace, size, no CSS variables). */
function normalizeOverlay(svg: string, width: number, height: number): string {
  let s = svg.trim();
  s = s.replace(/<svg\b([^>]*)>/, (_m, attrs: string) => {
    const cleaned = attrs
      .replace(/\s(width|height|viewBox|class|style|data-[\w-]+)(="[^"]*"|='[^']*')?/g, "")
      .replace(/\sxmlns="[^"]*"/g, "");
    return `<svg xmlns="http://www.w3.org/2000/svg"${cleaned} width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`;
  });
  s = s.replace(/var\(--font-ui\)[^;"']*/g, "Helvetica, Arial, sans-serif").replace(/var\(--[\w-]+\)/g, "#2563eb");
  return s;
}

export async function renderFull(input: RenderInput): Promise<FullRender> {
  const width = Math.max(320, Math.min(input.width, 2560));
  const browser = await launchBrowser(width, 1000, 1);
  try {
    const page = await browser.newPage();
    page.on("dialog", (d) => d.dismiss().catch(() => {}));
    await interceptForSiteHeaders(page);
    await page.setContent(unproxyHtml(input.html, input.baseUrl), { waitUntil: "load", timeout: NAV_TIMEOUT }).catch(() => {});
    const waitForAssets = () =>
      page
        .evaluate(
          () =>
            Promise.race([
              Promise.all([
                document.fonts?.ready ?? Promise.resolve(),
                ...Array.from(document.images)
                  .filter((i) => !i.complete)
                  .map((i) => new Promise<void>((r) => ((i.onload = () => r()), (i.onerror = () => r())))),
              ]),
              new Promise((r) => setTimeout(r, 8000)),
            ]),
        )
        .catch(() => {});
    const settle = (ms: number) => page.evaluate((t) => new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, t))), ms);

    // snapshots taken before revealHidden() existed, and any reveal-on-scroll
    // element left in its hidden state: show it (there is no script to do so)
    await page
      .evaluate(() => {
        // same heuristic as revealHidden() in frame/dom.ts (older snapshots may predate it)
        const reveal = (el: HTMLElement) => {
          const st = el.style;
          if (parseFloat(st.opacity) !== 0) return false;
          if (el.getAttribute("aria-hidden") === "true" || el.hasAttribute("inert") || el.hasAttribute("hidden")) return false;
          if (/dialog|menu|listbox|tooltip/.test(el.getAttribute("role") || "")) return false;
          if (/drawer|modal|overlay|sidebar|dropdown|popover|toast|backdrop|offcanvas|flyout|sheet/i.test(String(el.className) + " " + el.id)) return false;
          const t = (st.transform || "").trim();
          if (!t || t === "none") return true;
          const num = (v: string) => Math.abs(parseFloat(v) || 0);
          let m = t.match(/^translateY\((-?[\d.]+)(px|%)?\)$/);
          if (m) return num(m[1]) <= (m[2] === "%" ? 40 : 200);
          m = t.match(/^translate\((-?[\d.]+)(?:px)?,\s*(-?[\d.]+)(px|%)?\)$/);
          if (m) return num(m[1]) <= 20 && num(m[2]) <= 200;
          m = t.match(/^translate3d\((-?[\d.]+)(?:px)?,\s*(-?[\d.]+)(?:px)?,\s*[-\d.]+(?:px)?\)$/);
          if (m) return num(m[1]) <= 20 && num(m[2]) <= 200;
          m = t.match(/^scale\(([\d.]+)\)$/);
          if (m) return parseFloat(m[1]) >= 0.8 && parseFloat(m[1]) <= 1.2;
          m = t.match(/^matrix\(1,\s*0,\s*0,\s*1,\s*(-?[\d.]+),\s*(-?[\d.]+)\)$/);
          if (m) return num(m[1]) <= 20 && num(m[2]) <= 200;
          return false;
        };
        document.querySelectorAll<HTMLElement>('[style*="opacity"]').forEach((el) => {
          if (reveal(el)) {
            el.style.opacity = "1";
            el.style.transform = "none";
          }
        });
        document.querySelectorAll("[data-aos]").forEach((el) => el.classList.add("aos-animate"));
        // lazy images: everything is "in view" for a full-page render
        document.querySelectorAll("img[loading='lazy']").forEach((i) => i.setAttribute("loading", "eager"));
      })
      .catch(() => {});
    await waitForAssets();
    await settle(300);
    // Fixed elements (sticky headers, open drawers, chat bubbles) would grow
    // with the tall capture viewport — a 100vh drawer becomes a 16000px white
    // column. Pin them where they are at the reviewer's viewport height.
    await page
      .evaluate(() => {
        const list: { el: HTMLElement; r: DOMRect }[] = [];
        document.querySelectorAll<HTMLElement>("body *").forEach((el) => {
          if (getComputedStyle(el).position !== "fixed") return;
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) return;
          list.push({ el, r });
        });
        // outermost fixed elements only — a fixed child keeps following its parent
        const outer = list.filter(({ el }) => !list.some((o) => o.el !== el && o.el.contains(el)));
        for (const { el, r } of outer) {
          el.style.setProperty("position", "absolute", "important");
          el.style.setProperty("top", `${r.top}px`, "important");
          el.style.setProperty("left", `${r.left}px`, "important");
          el.style.setProperty("width", `${r.width}px`, "important");
          el.style.setProperty("height", `${r.height}px`, "important");
          el.style.setProperty("right", "auto", "important");
          el.style.setProperty("bottom", "auto", "important");
          el.style.setProperty("max-height", "none", "important");
          el.style.setProperty("margin", "0", "important");
          // absolute is relative to the nearest positioned ancestor: correct for it
          const now = el.getBoundingClientRect();
          el.style.setProperty("top", `${r.top - (now.top - r.top)}px`, "important");
          el.style.setProperty("left", `${r.left - (now.left - r.left)}px`, "important");
        }
      })
      .catch(() => {});
    await settle(100);
    const height = Math.min(
      MAX_HEIGHT,
      Math.max(400, await page.evaluate(() => Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0))),
    );

    let base: Buffer;
    if (height <= FULLPAGE_LIMIT) {
      await page.setViewport({ width, height, deviceScaleFactor: 1 });
      // the taller viewport brings every lazy image into view — let them arrive
      await waitForAssets();
      await settle(300);
      const shot = await page.screenshot({ type: "png", clip: { x: 0, y: 0, width, height }, captureBeyondViewport: true });
      base = Buffer.from(shot as Uint8Array);
    } else {
      // very long page: stitch viewport-sized slices
      const slice = 4000;
      await page.setViewport({ width, height: slice, deviceScaleFactor: 1 });
      const parts: { input: Buffer; top: number; left: number }[] = [];
      for (let y = 0; y < height; y += slice) {
        const h = Math.min(slice, height - y);
        await page.evaluate((yy) => window.scrollTo(0, yy), y);
        await waitForAssets();
        await settle(150);
        const shot = await page.screenshot({ type: "png", clip: { x: 0, y: 0, width, height: h } });
        parts.push({ input: Buffer.from(shot as Uint8Array), top: y, left: 0 });
      }
      base = await sharp({ create: { width, height, channels: 3, background: "#fff" } })
        .composite(parts)
        .png()
        .toBuffer();
    }

    const pinLayer = input.pins.length ? [{ input: Buffer.from(pinsSvg(input.pins, width, height)), top: 0, left: 0 }] : [];
    let png = base;
    if (input.overlaySvg) {
      // a drawing that librsvg can't parse must not sink the whole export
      try {
        png = await sharp(base)
          .composite([{ input: Buffer.from(normalizeOverlay(input.overlaySvg, width, height)), top: 0, left: 0 }, ...pinLayer])
          .png()
          .toBuffer();
        return { png, width, height };
      } catch (e) {
        console.warn("[redline] drawing overlay skipped:", (e as Error).message);
      }
    }
    if (pinLayer.length) png = await sharp(base).composite(pinLayer).png().toBuffer();
    return { png, width, height };
  } finally {
    await browser.close().catch(() => {});
  }
}

/** Cut a full render into sections of at most `maxH` px (PNG). */
export async function sections(full: FullRender, maxH = 5000): Promise<{ n: number; y: number; height: number; png: Buffer }[]> {
  const out: { n: number; y: number; height: number; png: Buffer }[] = [];
  const count = Math.ceil(full.height / maxH);
  for (let i = 0; i < count; i++) {
    const y = i * maxH;
    const h = Math.min(maxH, full.height - y);
    const png = await sharp(full.png).extract({ left: 0, top: y, width: full.width, height: h }).png().toBuffer();
    out.push({ n: i + 1, y, height: h, png });
  }
  return out;
}

/** A crop around one pin (or its region) as JPEG. */
export async function cropAround(full: FullRender, pin: RenderPin, w = 960, h = 600): Promise<Buffer> {
  let box: { left: number; top: number; width: number; height: number };
  if (pin.region) {
    // the region plus context around it, never smaller than a regular crop
    const m = 80;
    const bw = Math.max(pin.region.w + 2 * m, w);
    const bh = Math.max(pin.region.h + 2 * m, h);
    box = { left: pin.region.x + pin.region.w / 2 - bw / 2, top: pin.region.y + pin.region.h / 2 - bh / 2, width: bw, height: bh };
  } else {
    box = { left: pin.x - w / 2, top: pin.y - h * 0.42, width: w, height: h };
  }
  box.width = Math.min(box.width, full.width);
  box.height = Math.min(box.height, full.height);
  box.left = Math.round(Math.max(0, Math.min(full.width - box.width, box.left)));
  box.top = Math.round(Math.max(0, Math.min(full.height - box.height, box.top)));
  box.width = Math.round(box.width);
  box.height = Math.round(box.height);
  return sharp(full.png).extract(box).jpeg({ quality: 86 }).toBuffer();
}
