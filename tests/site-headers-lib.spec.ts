import { expect, test } from "@playwright/test";
import { hasSiteHeaders, siteHeadersFor } from "../src/lib/proxy/site-headers";

const H = { "x-site-access": "t0k3n" };
const set = (v: string | undefined) => {
  if (v === undefined) delete process.env.REDLINE_SITE_HEADERS;
  else process.env.REDLINE_SITE_HEADERS = v;
};

test.afterEach(() => set(undefined));

test("unset: nothing is sent", () => {
  set(undefined);
  expect(hasSiteHeaders()).toBe(false);
  expect(siteHeadersFor("https://staging.example.com/")).toBeNull();
});

test("only the exact host, over https (http only to localhost)", () => {
  set(JSON.stringify({ "Staging.Example.com": H, localhost: H }));
  expect(siteHeadersFor("https://staging.example.com/rings?x=1")).toEqual(H);
  expect(siteHeadersFor("https://STAGING.example.com.:443/")).toEqual(H);
  expect(siteHeadersFor("http://localhost:8790/")).toEqual(H);
  for (const other of [
    "http://staging.example.com/",
    "https://cdn.staging.example.com/",
    "https://example.com/",
    "https://staging.example.com.evil.com/",
    "https://staging.example.com@evil.com/",
  ]) {
    expect(siteHeadersFor(other), other).toBeNull();
  }
});

test("a malformed setting sends nothing", () => {
  for (const bad of ["{", "[1]", JSON.stringify({ "staging.example.com": { a: "x\r\ny: z" } })]) {
    set(bad);
    expect(siteHeadersFor("https://staging.example.com/"), bad).toBeNull();
  }
});
