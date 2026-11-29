import { expect, test } from "@playwright/test";
import {
  INSIDE_ITSELF,
  buildTree,
  contentsLabel,
  deletionLevels,
  descendantIds,
  directContents,
  folderPath,
  folderPathLabel,
  moveRefusal,
  nextPosition,
  previewPick,
  reparentPlan,
  subtreeIds,
  subtreeOpenThreads,
  type TreeFolder,
} from "../src/lib/folders";

/**
 * The pure tree logic behind nested folders (src/lib/folders.ts): paths,
 * descendants, the cycle refusal, recursive counts and the preview pick. No
 * browser, no server — just imports and assertions.
 */

let clock = 0;
function f(id: string, parent_id: string | null = null, position = 0): TreeFolder {
  return { id, name: id.toUpperCase(), parent_id, position, created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString() };
}

// shop ─ checkout ─ payment
//      └ cart
// blog
// legacy (no parent_id at all: a row from before migration 011)
const folders = [f("shop", null, 0), f("checkout", "shop", 1), f("cart", "shop", 0), f("payment", "checkout"), f("blog", null, 1), { ...f("legacy", null, 2), parent_id: undefined }];
const tree = buildTree(folders);

test("buildTree orders children by position, then age; a missing parent_id is top level", () => {
  expect((tree.children.get(null) ?? []).map((x) => x.id)).toEqual(["shop", "blog", "legacy"]);
  expect((tree.children.get("shop") ?? []).map((x) => x.id)).toEqual(["cart", "checkout"]);
  expect(tree.parentOf.get("legacy")).toBeNull();
});

test("buildTree keeps folders whose parent is gone, or that sit in a loop, at the top level", () => {
  const broken = buildTree([f("a", "ghost"), f("x", "y"), f("y", "x"), f("ok", "a")]);
  expect((broken.children.get(null) ?? []).map((x) => x.id).sort()).toEqual(["a", "x", "y"]);
  expect(broken.parentOf.get("ok")).toBe("a");
  // and nothing loops forever
  expect(folderPath(broken, "y").map((x) => x.id)).toEqual(["y"]);
});

test("folderPath and folderPathLabel go from the top down to the folder", () => {
  expect(folderPath(tree, "payment").map((x) => x.id)).toEqual(["shop", "checkout", "payment"]);
  expect(folderPath(tree, null)).toEqual([]);
  expect(folderPath(tree, "nope")).toEqual([]);
  expect(folderPathLabel(tree, "payment")).toBe("SHOP / CHECKOUT / PAYMENT");
  expect(folderPathLabel(tree, "blog")).toBe("BLOG");
  expect(folderPathLabel(tree, null)).toBeNull();
  expect(folderPathLabel(tree, undefined)).toBeNull();
});

test("descendants are every folder inside, breadth-first; the subtree adds the folder itself", () => {
  expect(descendantIds(tree, "shop")).toEqual(["cart", "checkout", "payment"]);
  expect(descendantIds(tree, "payment")).toEqual([]);
  expect(subtreeIds(tree, "checkout")).toEqual(["checkout", "payment"]);
});

test("moveRefusal: never into itself or a descendant; anywhere else is fine", () => {
  expect(moveRefusal(tree, "shop", "shop")).toBe(INSIDE_ITSELF);
  expect(moveRefusal(tree, "shop", "payment")).toBe(INSIDE_ITSELF);
  expect(moveRefusal(tree, "shop", "checkout")).toBe(INSIDE_ITSELF);
  expect(moveRefusal(tree, "shop", null)).toBeNull();
  expect(moveRefusal(tree, "shop", "blog")).toBeNull();
  // the other way round is fine: a folder may go into a sibling of its ancestor, or up
  expect(moveRefusal(tree, "payment", "shop")).toBeNull();
  expect(moveRefusal(tree, "payment", "cart")).toBeNull();
});

test("directContents counts what sits directly in each place, and contentsLabel says it", () => {
  const pages = [{ folder_id: "shop" }, { folder_id: "shop" }, { folder_id: "payment" }, { folder_id: null }, {}, { folder_id: "deleted-meanwhile" }];
  const c = directContents(tree, pages);
  expect(c.get("shop")).toEqual({ folders: 2, pages: 2 });
  expect(c.get("checkout")).toEqual({ folders: 1, pages: 0 });
  expect(c.get("payment")).toEqual({ folders: 0, pages: 1 });
  // the root: three folders, and the pages without a (known) folder
  expect(c.get(null)).toEqual({ folders: 3, pages: 3 });
  expect(contentsLabel(c.get("shop"))).toBe("2 folders · 2 pages");
  expect(contentsLabel(c.get("checkout"))).toBe("1 folder");
  expect(contentsLabel(c.get("payment"))).toBe("1 page");
  expect(contentsLabel(c.get("blog"))).toBe("Empty");
  expect(contentsLabel({ folders: 3, pages: 0 })).toBe("3 folders");
});

test("subtreeOpenThreads adds every page in the folder and all its subfolders", () => {
  const pages = [
    { id: "p1", folder_id: "payment" },
    { id: "p2", folder_id: "checkout" },
    { id: "p3", folder_id: "cart" },
    { id: "p4", folder_id: "blog" },
    { id: "p5", folder_id: null },
  ];
  const counts = { p1: { open: 2, dev: 5 }, p2: { open: 1, dev: 0 }, p3: { open: 0, dev: 1 }, p5: { open: 9, dev: 9 } };
  const sums = subtreeOpenThreads(tree, pages, counts);
  expect(sums.payment).toEqual({ open: 2, dev: 5 });
  expect(sums.checkout).toEqual({ open: 3, dev: 5 });
  expect(sums.shop).toEqual({ open: 3, dev: 6 });
  expect(sums.blog).toEqual({ open: 0, dev: 0 });
  expect(sums.legacy).toEqual({ open: 0, dev: 0 });
});

test("previewPick takes the folder's own pages first, then its subfolders' breadth-first, up to the limit", () => {
  const pagesIn: Record<string, { t: string | null }[]> = {
    shop: [{ t: "shop-1" }, { t: null }],
    cart: [{ t: "cart-1" }],
    checkout: [{ t: "checkout-1" }, { t: "checkout-2" }],
    payment: [{ t: "payment-1" }],
  };
  const pick = (id: string, limit?: number) => previewPick(tree, id, (fid) => pagesIn[fid] ?? [], (p) => p.t, limit);
  expect(pick("shop")).toEqual(["shop-1", "cart-1", "checkout-1", "checkout-2"]);
  expect(pick("shop", 2)).toEqual(["shop-1", "cart-1"]);
  // a folder holding only folders still gets a picture: from two levels down here
  expect(pick("checkout")).toEqual(["checkout-1", "checkout-2", "payment-1"]);
  expect(pick("blog")).toEqual([]);
});

test("deleting a folder: its subfolders move up after the parent's own folders; a deep delete goes deepest first", () => {
  // shop's children go to the top level, after shop's siblings (blog 1, legacy 2) — so from 3, in their order
  expect(reparentPlan(tree, "shop")).toEqual({ parent: null, folders: [{ id: "cart", position: 3 }, { id: "checkout", position: 4 }] });
  expect(reparentPlan(tree, "checkout")).toEqual({ parent: "shop", folders: [{ id: "payment", position: 1 }] });
  expect(reparentPlan(tree, "payment")).toEqual({ parent: "checkout", folders: [] });
  expect(deletionLevels(tree, "shop")).toEqual([["payment"], ["cart", "checkout"], ["shop"]]);
  expect(deletionLevels(tree, "blog")).toEqual([["blog"]]);
  expect(nextPosition(tree, "shop")).toBe(2);
  expect(nextPosition(tree, "blog")).toBe(0);
});
