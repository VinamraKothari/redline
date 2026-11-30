"use client";

import { Wand2 } from "lucide-react";
import { Tip } from "@/components/ui/primitives";
import { cn } from "@/lib/util";

/** What the switch does, in the words of someone who has never heard of it. */
export const AUTO_PAGES_TIP =
  "When on, reviewers can browse the site freely — pages are added to this project automatically the first time someone comments on them, filed in folders that follow the site's addresses.";

/**
 * The project's Auto pages switch, beside the members pill. Admins flip it
 * for everyone in the project; everyone else sees "Auto pages: on" while it
 * is on (and nothing while it is off). The project page only shows it once
 * the database has migration 012.
 */
export function AutoPagesSwitch({ on, admin, busy, onChange }: { on: boolean; admin: boolean; busy?: boolean; onChange: (on: boolean) => void }) {
  if (!admin && !on) return null;
  const tip = <span className="block max-w-[280px] whitespace-normal font-normal leading-snug">{admin ? AUTO_PAGES_TIP : `${AUTO_PAGES_TIP} Set by an admin.`}</span>;
  if (!admin) {
    return (
      <Tip label={tip} side="bottom">
        <span data-testid="auto-pages-state" tabIndex={0} className="flex shrink-0 items-center gap-1.5 rounded-lg bg-panel px-2.5 py-1.5 text-[12.5px] text-ink hairline outline-none focus-visible:shadow-[0_0_0_2px_var(--blue)] sm:mt-0.5">
          <Wand2 size={13} className="text-ink-2" /> Auto pages: on
        </span>
      </Tip>
    );
  }
  return (
    <Tip label={tip} side="bottom">
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label="Auto pages"
        disabled={busy}
        onClick={() => onChange(!on)}
        className="flex shrink-0 items-center gap-2 rounded-lg bg-panel px-2.5 py-1.5 text-[12.5px] text-ink hairline hover:bg-hover disabled:opacity-60 sm:mt-0.5"
      >
        <span aria-hidden className={cn("relative h-[14px] w-[24px] shrink-0 rounded-full transition-colors", on ? "bg-ink" : "bg-line-strong")}>
          <span className={cn("absolute top-[2px] h-[10px] w-[10px] rounded-full bg-panel shadow-sm transition-[left]", on ? "left-[12px]" : "left-[2px]")} />
        </span>
        Auto pages
      </button>
    </Tip>
  );
}
