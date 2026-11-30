import { expect, test } from "@playwright/test";
import { pageIdentity, pageKey, sameHost, withoutTracking } from "../src/lib/pages/key";
import { folderPlan, humanize, isIdLike, movesIntoNewFolder } from "../src/lib/pages/place";
import { pageTitle } from "../src/lib/pages/title";
import { isLegacyState, isMatchablePage, isState, type KindFields } from "../src/lib/pages/kind";
import { placePreview, resolveAddress, resolvePage } from "../src/lib/pages/resolve";
import type { PageIndexRow } from "../src/lib/pages/listing";

/**
 * The pure rules behind Auto pages (src/lib/pages): which addresses are the
 * same page (owner's decisions D1: the exact host, `www.` aside; D2: nothing
 * after "?" counts; hash routes do), where an auto page is filed (D4), what
 * it is called, and which rows are saved states from before tabs (D6). No
 * browser, no server — tables of inputs and what they must give.
 */

test("the same page: scheme, www., default ports, case of the host, trailing slash, index files, anything after ? and plain #anchors don't count", () => {
  const same: [string, string][] = [
    ["https://x.com/shop", "http://x.com/shop"],
    ["https://www.x.com/shop", "https://x.com/shop/"],
    ["https://WWW.X.COM/shop", "https://x.com/shop"],
    ["https://x.com:443/shop", "http://x.com:80/shop"],
    ["https://x.com/shop?sort=price", "https://x.com/shop?utm_source=mail&utm_medium=x"],
    ["https://x.com/shop?p=2", "https://x.com/shop"],
    ["https://x.com/shop#reviews", "https://x.com/shop"],
    ["https://x.com/shop/index.html", "https://x.com/shop"],
    ["https://x.com/index.php", "https://x.com/"],
    ["https://x.com", "https://x.com/"],
    ["https://x.com//shop//rings/", "https://x.com/shop/rings"],
    ["https://x.com/caf%C3%A9", "https://x.com/café"],
    ["https://x.com/%7Euser", "https://x.com/~user"],
    ["https://x.com/#/orders", "https://x.com/#!/orders/"],
    ["https://x.com/app#/orders?tab=2", "https://x.com/app#/orders"],
    ["https://x.com/#/", "https://x.com/"],
    ["https://x.com.", "https://x.com/"],
  ];
  for (const [a, b] of same) expect(pageKey(a), `${a} = ${b}`).toBe(pageKey(b));

  const different: [string, string][] = [
    ["https://x.com/Shop", "https://x.com/shop"], // paths keep their case
    ["https://staging.x.com/shop", "https://x.com/shop"], // D1: another host is another website
    ["https://shop.x.com/a", "https://x.com/a"],
    ["http://localhost:3999/shop", "http://127.0.0.1:3999/shop"],
    ["http://localhost:3999/shop", "http://localhost:4000/shop"],
    ["https://x.com/#/a", "https://x.com/#/b"], // hash routes are screens of their own
    ["https://x.com/app#/orders", "https://x.com/app"],
    ["https://x.com/en/shop", "https://x.com/de/shop"],
    ["https://x.com/a%2Fb", "https://x.com/a/b"], // an escaped slash is part of the name
    ["https://x.com/shop/rings", "https://x.com/shop"],
  ];
  for (const [a, b] of different) expect(pageKey(a), `${a} ≠ ${b}`).not.toBe(pageKey(b));

  expect(pageKey("https://www.Gem.com/Shop/?x=1#top")).toBe("gem.com/Shop");
  expect(pageKey("http://localhost:3999/")).toBe("localhost:3999/");
  expect(pageKey("https://x.com/app/#!/orders/7/")).toBe("x.com/app#/orders/7");
  expect(pageKey("https://x.com/a b")).toBe("x.com/a%20b");
});

test("only web pages have an identity: uploads, about:, data:, mail links and garbage don't", () => {
  for (const u of ["upload://page.html", "about:blank", "data:text/html,hi", "mailto:a@b.co", "javascript:void(0)", "not a url", "", "ftp://x.com/a"]) {
    expect(pageIdentity(u), u).toBeNull();
    expect(pageKey(u), u).toBeNull();
  }
  const id = pageIdentity("https://www.shop.x.com:8443/Shop/Rings/gold-ring/?q=1#/detail/7")!;
  expect(id).toEqual({ host: "shop.x.com:8443", path: "/Shop/Rings/gold-ring", route: "/detail/7", key: "shop.x.com:8443/Shop/Rings/gold-ring#/detail/7", segments: ["Shop", "Rings", "gold-ring", "detail", "7"] });
  expect(sameHost("https://www.x.com/a", "http://x.com/b?c")).toBe(true);
  expect(sameHost("https://staging.x.com/a", "https://x.com/a")).toBe(false);
  expect(sameHost("upload://a", "upload://a")).toBe(false);
});

test("folders follow the address: sections become folders, ids and one-letter prefixes are skipped, three levels at most", () => {
  const plan = (path: string) => {
    const p = folderPlan(pageIdentity("https://x.com" + path)!);
    return { chain: p.chain.map((s) => `${s.name}@${s.autoKey}`), own: p.own };
  };
  const table: [string, string[], string | null][] = [
    ["/", [], null],
    ["/shop", [], "/shop"],
    ["/shop/rings/gold-ring", ["Shop@/shop", "Rings@/shop/rings"], "/shop/rings/gold-ring"],
    ["/Shop/Rings/Gold-Ring", ["Shop@/shop", "Rings@/shop/rings"], "/shop/rings/gold-ring"],
    ["/education/diamonds", ["Education@/education"], "/education/diamonds"],
    ["/about", [], "/about"],
    ["/about/team", ["About@/about"], "/about/team"],
    ["/p/12345", [], null],
    ["/shop/12345", ["Shop@/shop"], null],
    ["/orders/7/items/blue-vase", ["Orders@/orders", "Items@/orders/items"], "/orders/items/blue-vase"],
    ["/orders/7/items/x", ["Orders@/orders", "Items@/orders/items"], null],
    ["/blog/550e8400-e29b-41d4-a716-446655440000/edit", ["Blog@/blog"], "/blog/edit"],
    ["/products/a1b2c3d4e5/reviews", ["Products@/products"], "/products/reviews"],
    ["/x/gold_ring-sale/item", ["Gold ring sale@/gold_ring-sale"], "/gold_ring-sale/item"],
    ["/de/shop/rings", ["DE@/de", "Shop@/de/shop"], "/de/shop/rings"],
    ["/pt_br/loja", ["PT-BR@/pt_br"], "/pt_br/loja"],
    ["/de", [], "/de"],
    ["/a/b/c", [], null], // "a", "b", "c" are one-letter prefixes
    ["/one/two/three", ["One@/one", "Two@/one/two"], "/one/two/three"],
    ["/one/two/three/four", ["One@/one", "Two@/one/two", "Three@/one/two/three"], null],
    ["/one/two/three/four/five", ["One@/one", "Two@/one/two", "Three@/one/two/three"], null],
    ["/app#/orders/7", ["App@/app", "Orders@/app/orders"], null],
    [`/${"long".repeat(11)}/page`, [], "/page"],
  ];
  for (const [path, chain, own] of table) expect(plan(path), path).toEqual({ chain, own });

  for (const [s, idLike] of [
    ["12345", true],
    ["deadbeef1", true],
    ["deadbeef", false], // a word, not a hash
    ["p", true],
    ["x1", true],
    ["en", false],
    ["de", false],
    ["shop", false],
    ["550e8400-e29b-41d4-a716-446655440000", true],
    ["a".repeat(41), true],
  ] as const)
    expect(isIdLike(s), s).toBe(idLike);
  expect(humanize("gold-ring")).toBe("Gold ring");
  expect(humanize("about_us")).toBe("About us");
  expect(humanize("x".repeat(80))).toHaveLength(60);
});

test("a new section folder takes in its page only while it is still where Auto pages put it", () => {
  const table: [Parameters<typeof movesIntoNewFolder>[0], boolean][] = [
    [{ auto_placed: true, folder_id: null, auto_folder_id: null }, true],
    [{ auto_placed: true, folder_id: "f1", auto_folder_id: "f1" }, true],
    [{ auto_placed: true }, true],
    [{ auto_placed: true, folder_id: "f2", auto_folder_id: "f1" }, false],
    [{ auto_placed: true, folder_id: null, auto_folder_id: "f1" }, false],
    // a person moved it — even away and back to where it was — or a folder was deleted around it
    [{ auto_placed: false, folder_id: null, auto_folder_id: null }, false],
    [{ auto_placed: false, folder_id: "f1", auto_folder_id: "f1" }, false],
    [{ folder_id: null }, false], // a person added it
  ];
  for (const [page, moves] of table) expect(movesIntoNewFolder(page), JSON.stringify(page)).toBe(moves);
});

test("a new page keeps its address but not the first visit's tracking parameters", () => {
  const table: [string, string][] = [
    ["https://x.com/shop?utm_source=mail&utm_medium=email&utm_campaign=x", "https://x.com/shop"],
    ["https://x.com/shop?sort=price&utm_source=mail", "https://x.com/shop?sort=price"],
    ["https://x.com/shop?fbclid=abc&gclid=1&msclkid=2&mc_cid=3&mc_eid=4&_ga=5&_gl=6&yclid=7&dclid=8&igshid=9", "https://x.com/shop"],
    ["https://x.com/p?id=12&UTM_Source=x#/detail", "https://x.com/p?id=12#/detail"],
    ["https://x.com/shop?ref=menu&page=2", "https://x.com/shop?ref=menu&page=2"], // not tracking: the site may need them
    ["https://x.com/shop?q=gold%20ring", "https://x.com/shop?q=gold%20ring"],
    // what is kept stays exactly as written: no re-encoding of spaces, order or empty values
    ["https://x.com/shop?q=gold%20ring&utm_source=x&b=a+b&flag", "https://x.com/shop?q=gold%20ring&b=a+b&flag"],
    ["https://x.com/shop?utm%5Fsource=x&c=%E2%9C%93", "https://x.com/shop?c=%E2%9C%93"],
    ["https://x.com/shop", "https://x.com/shop"],
    ["upload://page.html", "upload://page.html"],
    ["not a url", "not a url"],
  ];
  for (const [url, kept] of table) expect(withoutTracking(url), url).toBe(kept);
  // the same page either way
  expect(pageKey(withoutTracking(table[1][0]))).toBe(pageKey(table[1][0]));
});

test("page names are the site's title without the site's name", () => {
  const url = "http://localhost:3999/shop/rings/gold-ring";
  const table: [Parameters<typeof pageTitle>[0], string][] = [
    [{ docTitle: "Gold Ring | Fixture House", ogSiteName: "Fixture House", url }, "Gold Ring"],
    [{ docTitle: "Fixture House | Gold Ring", ogSiteName: "Fixture House", url }, "Gold Ring"],
    [{ docTitle: "  Gold   Ring  —  FIXTURE HOUSE ", ogSiteName: "Fixture House", url }, "Gold Ring"],
    [{ docTitle: "Pricing – Stripe", url: "https://stripe.com/pricing" }, "Pricing"],
    [{ docTitle: "Sign in - Acme", url: "https://www.acme.co.uk/login" }, "Sign in"],
    [{ docTitle: "Rings · Gem House", url: "https://gemhouse.com/rings" }, "Rings"],
    [{ docTitle: "Fixture House", ogSiteName: "Fixture House", url: "http://localhost:3999/" }, "Home"],
    [{ docTitle: "Fixture House", ogSiteName: "Fixture House", ogTitle: "Fixture House", h1: "Fine jewellery", url: "http://localhost:3999/" }, "Home"],
    [{ docTitle: "Welcome to the shop", url: "http://localhost:3999/" }, "Welcome to the shop"],
    [{ docTitle: "", ogTitle: "The Gold Ring", url }, "The Gold Ring"],
    [{ docTitle: "Fixture House", ogSiteName: "Fixture House", h1: "Gold ring", url }, "Gold ring"],
    [{ docTitle: null, url }, "Gold ring"],
    [{ url: "https://x.com/docs/getting-started.html" }, "Getting started"],
    [{ url: "https://x.com/shop/rings/12345" }, "Rings"],
    [{ docTitle: "x".repeat(300), url }, "x".repeat(200)],
  ];
  for (const [src, title] of table) expect(pageTitle(src), JSON.stringify(src)).toBe(title);
});

test("saved states from before tabs are told by their timing; tabs, uploads and archived pages are never the page at an address", () => {
  const created = "2026-11-01T10:00:00.000Z";
  const at = Date.parse(created);
  const row = (o: Partial<KindFields>): KindFields => ({ url: "https://x.com/shop", mode: "frozen", snapshot_path: `abc/frozen-${at + 400}.html`, created_at: created, ...o });
  const legacy: [Partial<KindFields>, boolean][] = [
    [{}, true],
    [{ snapshot_path: `abc/frozen-${at - 1500}.html` }, true],
    [{ snapshot_path: `abc/frozen-${at + 2000}.html` }, true],
    [{ snapshot_path: `abc/frozen-${at + 2500}.html` }, false], // frozen in place later (⇧F)
    [{ snapshot_path: `abc/frozen-${at + 86_400_000}.html` }, false],
    [{ kind: "state" }, false], // already a tab: says so itself
    [{ kind: "page" }, false],
    [{ mode: "live" }, false],
    [{ mode: "upload", snapshot_path: "abc/upload.html" }, false],
    [{ snapshot_path: null }, false],
    [{ snapshot_path: "abc/frozen-soon.html" }, false],
    [{ created_at: "yesterday-ish" }, false], // a time that can't be read: not guessed
  ];
  for (const [o, is] of legacy) expect(isLegacyState(row(o)), JSON.stringify(o)).toBe(is);

  expect(isState({ kind: "state", parent_review_id: "p1" })).toBe(true);
  expect(isState({ kind: "state", parent_review_id: null })).toBe(false); // its page was deleted: a page of its own now
  expect(isState({ kind: null, parent_review_id: "p1" })).toBe(false);

  const matchable: [Partial<KindFields>, boolean][] = [
    [{ mode: "live", snapshot_path: null }, true],
    [{ mode: "frozen", snapshot_path: `abc/frozen-${at + 60_000}.html` }, true], // a page frozen in place is still the page
    [{ mode: "live", snapshot_path: null, kind: "page" }, true],
    [{}, false], // a capture from before tabs
    [{ mode: "live", snapshot_path: null, kind: "state", parent_review_id: "p1" }, false],
    [{ mode: "live", snapshot_path: null, kind: "state", parent_review_id: null }, false],
    [{ mode: "live", snapshot_path: null, archived_at: created }, false],
    [{ mode: "upload", url: "upload://page.html", snapshot_path: "abc/upload.html" }, false],
  ];
  for (const [o, is] of matchable) expect(isMatchablePage(row(o)), JSON.stringify(o)).toBe(is);
});

test("the workspace's lookups: the address field's input, which page an address means, where a pending page would go", () => {
  const here = "https://shop.x.com/shop/rings?sort=1";
  const typed: [string, string | null][] = [
    ["/education/diamonds", "https://shop.x.com/education/diamonds"],
    ["education/diamonds", "https://shop.x.com/education/diamonds"],
    ["  /about  ", "https://shop.x.com/about"],
    ["#/orders", "https://shop.x.com/shop/rings?sort=1#/orders"],
    ["https://x.com/a", "https://x.com/a"],
    ["x.com/a", "https://x.com/a"],
    ["localhost:3999/shop", "https://localhost:3999/shop"],
    ["index.html", "https://shop.x.com/index.html"],
    ["mailto:a@x.com", null],
    ["javascript:alert(1)", null],
    ["ftp://x.com/a", null],
    ["", null],
  ];
  for (const [input, out] of typed) expect(resolveAddress(input, here), input).toBe(out);

  const row = (id: string, url: string, extra: Partial<PageIndexRow> = {}): PageIndexRow => ({
    id, url, title: id, key: pageKey(url), matchable: true, folder_id: null, folder_path: [], mode: "live", snapshot_path: null, default_viewport: 1440,
    created_by_id: null, kind: "page", parent_review_id: null, auto_created: false, open: 0, thumbnail_url: null, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", ...extra,
  });
  const pages = [
    row("frozen-old", "https://x.com/shop", { mode: "frozen", created_at: "2025-01-01T00:00:00Z" }),
    row("live-new", "https://x.com/shop/", { created_at: "2026-02-01T00:00:00Z" }),
    row("live-old", "https://www.x.com/shop?a=1"),
    row("tab", "https://x.com/shop", { kind: "state", parent_review_id: "live-old", matchable: false }),
    row("moved", "https://x.com/new-shop"),
  ];
  // live before frozen, then the oldest; a tab never; a page on screen or picked wins over a duplicate; a claim (or an alias) first
  expect(resolvePage({ pages, keys: {} }, "x.com/shop")?.id).toBe("live-old");
  expect(resolvePage({ pages, keys: {} }, "x.com/shop", ["live-new"])?.id).toBe("live-new");
  expect(resolvePage({ pages, keys: { "x.com/shop": "frozen-old" } }, "x.com/shop")?.id).toBe("frozen-old");
  expect(resolvePage({ pages, keys: { "x.com/old-shop": "moved" } }, "x.com/old-shop")?.id).toBe("moved");
  expect(resolvePage({ pages, keys: {} }, "x.com/nothing")).toBeNull();

  const f = (id: string, name: string, auto_key: string | null, parent_id: string | null = null) => ({ id, name, auto_key, parent_id, position: 0, created_at: "2026-01-01T00:00:00Z" });
  expect(placePreview([], "https://x.com/shop/rings/gold-ring")).toEqual(["Shop", "Rings"]);
  expect(placePreview([], "https://x.com/about")).toEqual([]);
  // a renamed, moved section folder keeps receiving its pages; a section's page goes into its own folder
  const folders = [f("a", "Archive", null), f("s", "Jewellery", "/shop", "a")];
  expect(placePreview(folders, "https://x.com/shop/rings/gold-ring")).toEqual(["Archive", "Jewellery", "Rings"]);
  expect(placePreview(folders, "https://x.com/shop")).toEqual(["Archive", "Jewellery"]);
});
