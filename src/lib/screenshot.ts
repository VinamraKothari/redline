import puppeteer, { type Browser, type CookieParam, type HTTPRequest, type Page } from "puppeteer-core";
import { fetchableUrl } from "./proxy/hosts";
import { hasSiteHeaders, siteHeadersFor } from "./proxy/site-headers";
import type { SiteCookie } from "./types";

/**
 * Server-side page previews with headless Chromium.
 *
 * On Vercel the browser comes from @sparticuz/chromium (a Lambda-compatible
 * build); anywhere else set REDLINE_CHROME_PATH to a Chrome/Chromium binary.
 * Rendering in a real browser on the server keeps the reviewer's tab free —
 * DOM-to-image capture in the client froze large commerce pages for a minute.
 */

export interface ShotOptions {
  /** page to open (live / frozen-by-url reviews) */
  url?: string;
  /** raw HTML to render instead (uploaded files, stored snapshots) */
  html?: string;
  /** CSS viewport width of the review */
  width: number;
  /** how much of the page to show, in CSS px */
  height?: number;
  /** output width in device px */
  outWidth?: number;
  /** the account's session on the site (lib/proxy/cookies.ts), so a page behind a login shows the page, not the sign-in form */
  cookies?: SiteCookie[];
}

export interface Shot {
  bytes: Uint8Array;
  /** the site redirected to a sign-in form (a password field on another path) instead of showing the page */
  loginForm: boolean;
}

const pathOf = (u: string) => {
  try {
    const x = new URL(u);
    return x.origin + x.pathname.replace(/\/$/, "");
  } catch {
    return u;
  }
};

/** Puppeteer's shape of a jar cookie: host-only cookies by URL, domain cookies with the leading dot. */
function cookieParam(c: SiteCookie, origin: string): CookieParam {
  return {
    name: c.name,
    value: c.value,
    ...(c.hostOnly ? { url: origin } : { domain: "." + c.domain }),
    path: c.path,
    httpOnly: c.httpOnly,
    secure: c.secure,
    ...(c.expires ? { expires: Math.floor(c.expires / 1000) } : {}),
  };
}

/**
 * Third-party widgets that would sit on top of every preview: cookie banners,
 * chat launchers, marketing pop-ups. A preview is a picture of the design,
 * not of the consent flow, so their scripts are not loaded.
 */
const NOISE_HOSTS =
  /(^|\.)(cookiebot\.com|consentcdn\.cookiebot\.com|cookielaw\.org|onetrust\.com|cookieyes\.com|usercentrics\.eu|app\.usercentrics\.eu|privacy-center\.org|didomi\.io|quantcast\.mgr\.consensu\.org|consensu\.org|trustarc\.com|iubenda\.com|cookie-script\.com|osano\.com|termly\.io|klaro\.kiprotect\.com|cookiefirst\.com|cookiehub\.com|consentmanager\.net|intercom\.io|intercomcdn\.com|drift\.com|driftt\.com|crisp\.chat|hs-scripts\.com|hubspot\.com|tawk\.to|zdassets\.com|zendesk\.com|freshchat\.com|livechatinc\.com|tidio\.co|gorgias\.chat|hotjar\.com|klaviyo\.com|privy\.com|justuno\.com|optinmonster\.com|wisepops\.com)$/i;
const NOISE_PATHS = /(cookieconsent|cookie-consent|cookiebanner|cookie-banner|consent-manager|cmp\.js|intercom|livechat|chat-widget)/i;

function isNoise(url: string): boolean {
  try {
    const u = new URL(url);
    return NOISE_HOSTS.test(u.hostname) || NOISE_PATHS.test(u.pathname) || isTracker(u);
  } catch {
    return false;
  }
}

/**
 * Analytics and ad-measurement beacons: they draw nothing on the page, but
 * each one runs script and keeps the network busy, so the browser waits
 * longer for `networkidle2` and burns server CPU meanwhile (CPU time is
 * what the host bills previews by). Only measurement endpoints are listed:
 * anything that can put something on screen — tag managers, A/B testing
 * tools, ad slots, social embeds, fonts — still loads.
 */
const TRACKER_HOSTS =
  /(^|\.)(google-analytics\.com|analytics\.google\.com|stats\.g\.doubleclick\.net|googleadservices\.com|clarity\.ms|bat\.bing\.com|analytics\.tiktok\.com|ct\.pinterest\.com|snap\.licdn\.com|px\.ads\.linkedin\.com|sc-static\.net|tr\.snapchat\.com|static\.ads-twitter\.com|analytics\.twitter\.com|cdn\.segment\.com|api\.segment\.io|cdn\.mxpnl\.com|api-js\.mixpanel\.com|cdn\.amplitude\.com|api2?\.amplitude\.com|heapanalytics\.com|fullstory\.com|mouseflow\.com|luckyorange\.(com|net)|js-agent\.newrelic\.com|bam(-cell)?\.nr-data\.net|monorail-edge\.shopifysvc\.com|plausible\.io|cdn\.usefathom\.com|static\.cloudflareinsights\.com)$/i;

function isTracker(u: URL): boolean {
  if (TRACKER_HOSTS.test(u.hostname)) return true;
  // the Meta pixel (its script and its beacon) — not the rest of facebook.net, which also serves embeds
  if (/(^|\.)connect\.facebook\.net$/i.test(u.hostname) && /\/(fbevents\.js|signals\/)/i.test(u.pathname)) return true;
  if (/(^|\.)facebook\.com$/i.test(u.hostname) && u.pathname === "/tr") return true;
  return false;
}

/** Continue an intercepted request, adding the site's access header only for exactly its host (each redirect hop is its own request; never setExtraHTTPHeaders, which sends to every host). */
export function proceed(r: HTTPRequest): void {
  const extra = siteHeadersFor(r.url());
  (extra ? r.continue({ headers: { ...r.headers(), ...extra } }) : r.continue()).catch(() => {});
}

/** Stored pages load the site's assets too: intercept only when REDLINE_SITE_HEADERS is set. */
export async function interceptForSiteHeaders(page: Page): Promise<void> {
  if (!hasSiteHeaders()) return;
  await page.setRequestInterception(true);
  page.on("request", proceed);
}

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 Redline/1.0 (+design review preview)";
export const NAV_TIMEOUT = 15_000;
const TOTAL_TIMEOUT = 40_000;

function onLambda(): boolean {
  return !!process.env.VERCEL || !!process.env.AWS_LAMBDA_FUNCTION_NAME || !!process.env.AWS_EXECUTION_ENV;
}

export function screenshotsAvailable(): boolean {
  return !!process.env.REDLINE_CHROME_PATH || onLambda();
}

export async function launchBrowser(width: number, height: number, scale: number): Promise<Browser> {
  const local = process.env.REDLINE_CHROME_PATH;
  if (local) {
    return puppeteer.launch({
      executablePath: local,
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--hide-scrollbars"],
      defaultViewport: { width, height, deviceScaleFactor: scale },
    });
  }
  if (!onLambda()) throw new Error("No browser for previews: set REDLINE_CHROME_PATH.");
  const chromium = (await import("@sparticuz/chromium")).default;
  return puppeteer.launch({
    executablePath: await chromium.executablePath(),
    headless: true,
    args: [...chromium.args, "--hide-scrollbars"],
    defaultViewport: { width, height, deviceScaleFactor: scale },
  });
}

/** JPEG bytes of the top of the page. Throws if nothing could be rendered. */
export async function screenshotPage(opts: ShotOptions): Promise<Shot> {
  const width = Math.max(320, Math.min(opts.width, 2560));
  const height = Math.max(400, Math.min(opts.height ?? Math.round(width * 0.75), 2000));
  const scale = Math.min(1, (opts.outWidth ?? 800) / width);

  const browser = await launchBrowser(width, height, scale);
  const killer = setTimeout(() => browser.close().catch(() => {}), TOTAL_TIMEOUT);
  try {
    const page = await browser.newPage();
    await page.setUserAgent(UA);
    page.on("dialog", (d) => d.dismiss().catch(() => {}));
    if (opts.html != null) {
      await interceptForSiteHeaders(page);
      await page.setContent(opts.html, { waitUntil: "load", timeout: NAV_TIMEOUT }).catch(() => {});
    } else if (opts.url) {
      if (!fetchableUrl(opts.url)) throw new Error("That address can't be rendered.");
      if (opts.cookies?.length) {
        const origin = new URL(opts.url).origin;
        await page.setCookie(...opts.cookies.map((c) => cookieParam(c, origin))).catch(() => {});
      }
      // the page may redirect or load sub-resources from private hosts; never follow those
      await page.setRequestInterception(true);
      page.on("request", (r) => {
        const u = r.url();
        if (u.startsWith("data:") || u.startsWith("blob:")) return void r.continue().catch(() => {});
        if (!fetchableUrl(u) || (r.resourceType() !== "document" && isNoise(u))) return void r.abort().catch(() => {});
        proceed(r);
      });
      // a slow page is still worth a picture; an unreachable one is not
      await page.goto(opts.url, { waitUntil: "networkidle2", timeout: NAV_TIMEOUT }).catch((e: Error) => {
        if (/net::ERR_|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION/.test(String(e.message))) throw new Error(`the page could not be opened (${(e.message.match(/net::ERR_[A-Z_]+/) || [e.message])[0]})`);
      });
    } else {
      throw new Error("Nothing to capture.");
    }
    // self-hosted cookie banners / overlays that made it through: hide anything
    // fixed-position whose id or class talks about cookies or consent
    await page
      .evaluate(() => {
        const sel = '[id*="cookie" i],[class*="cookie" i],[id*="consent" i],[class*="consent" i],[id*="gdpr" i],[class*="gdpr" i],[aria-label*="cookie" i]';
        document.querySelectorAll<HTMLElement>(sel).forEach((el) => {
          const pos = getComputedStyle(el).position;
          if (pos === "fixed" || pos === "sticky") el.style.setProperty("display", "none", "important");
        });
        document.body.style.overflow = "";
      })
      .catch(() => {});
    // let lazy images in the first screen start, then settle
    await page.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => setTimeout(r, 600))));
    // a review *of* a login page keeps its preview; one that was sent to a login page does not
    const loginForm =
      !!opts.url && pathOf(page.url()) !== pathOf(opts.url) && (await page.evaluate(() => Boolean(document.querySelector('input[type="password"]'))).catch(() => false));
    const shot = await page.screenshot({ type: "jpeg", quality: 80, clip: { x: 0, y: 0, width, height }, captureBeyondViewport: false });
    return { bytes: shot instanceof Uint8Array ? shot : new Uint8Array(shot as ArrayBuffer), loginForm };
  } finally {
    clearTimeout(killer);
    await browser.close().catch(() => {});
  }
}
