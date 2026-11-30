"use client";

import { useEffect, useRef, useState } from "react";
import { ExternalLink } from "lucide-react";
import { useStore } from "@/lib/store";
import { navigateFrame } from "@/lib/pages/session";
import { resolveAddress } from "@/lib/pages/resolve";

/** "host/path" of an address, as the field shows it at rest (a port is part of the host). */
function shortOf(url: string): string {
  try {
    const u = new URL(url);
    const rest = u.pathname + u.search + u.hash;
    return u.host.replace(/^www\./, "") + (rest === "/" ? "" : rest);
  } catch {
    return url;
  }
}

/**
 * Where the frame is, and a way to go somewhere else on the site: click it,
 * type `/shop/rings`, `shop/rings` or a full address, press Enter. With Auto
 * pages the workspace follows to that page (or adds it with the first
 * comment); without, the frame shows the address with the usual "You've
 * left the reviewed page" banner. The icon opens the real page in a new tab.
 * From md up, where the host link used to be.
 */
export function AddressField() {
  const review = useStore((s) => s.review);
  const siteUrl = useStore((s) => s.siteUrl);
  const navigatedAway = useStore((s) => s.navigatedAway);
  const [value, setValue] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const shown = navigatedAway || siteUrl || review?.url || "";
  const editing = value !== null;

  // the whole address is selected when editing starts, so typing replaces it
  useEffect(() => {
    if (editing) input.current?.select();
  }, [editing]);

  if (!shown) return null;

  function go() {
    const url = value === null ? null : resolveAddress(value, shown);
    setValue(null);
    if (!url) {
      if (value?.trim()) useStore.getState().toast("That isn't a web address — try /shop or https://example.com/shop.", "error");
      return;
    }
    navigateFrame(url, "here");
  }

  return (
    <span className="hidden min-w-0 items-center gap-0.5 md:flex">
      {value === null ? (
        <button
          type="button"
          onClick={() => setValue(shown)}
          title={`${shown} — click to go to another address`}
          aria-label="Address"
          className="h-7 max-w-[260px] truncate rounded-md px-1.5 text-left text-[12px] text-ink-3 hover:bg-hover hover:text-ink lg:max-w-[340px]"
        >
          {shortOf(shown)}
        </button>
      ) : (
        <input
          ref={input}
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              go();
            }
            if (e.key === "Escape") {
              e.preventDefault();
              setValue(null);
            }
          }}
          onBlur={() => setValue(null)}
          aria-label="Go to address"
          placeholder="/shop or a full address"
          spellCheck={false}
          className="h-7 w-[260px] rounded-md bg-panel px-1.5 text-[12px] text-ink hairline outline-none focus:shadow-[0_0_0_2px_var(--blue)] lg:w-[340px]"
        />
      )}
      <a href={shown} target="_blank" rel="noreferrer" title="Open the real page in a new tab" aria-label="Open the real page in a new tab" className="flex h-7 w-6 shrink-0 items-center justify-center rounded-md text-ink-3 hover:bg-hover hover:text-ink">
        <ExternalLink size={12} />
      </a>
    </span>
  );
}
