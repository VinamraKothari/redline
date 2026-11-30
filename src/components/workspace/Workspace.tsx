"use client";

import { useEffect } from "react";
import type { PublicReview } from "@/lib/review";
import { RealtimeContext } from "@/lib/realtime";
import { loadReadState, useStore } from "@/lib/store";
import { TooltipProvider } from "@/components/ui/primitives";
import { TopBar } from "./TopBar";
import { StateTabs } from "./StateTabs";
import { LeftRail } from "./LeftRail";
import { Stage } from "./Stage";
import { RightPanel } from "./panels/RightPanel";
import { DrawToolbar } from "./DrawToolbar";
import { Toasts } from "./Toasts";
import { useMe } from "@/components/home/AccountMenu";
import { SettingsDialogHost } from "@/components/settings/SettingsDialog";
import { useShortcuts } from "@/lib/hooks/useShortcuts";
import { useTextEdits } from "@/lib/text-edits/useTextEdits";
import { OPENED_EXISTING, takeOpenedExisting } from "@/lib/pages/opened";
import { startSession, usePageSession } from "@/lib/pages/session";
import { cn } from "@/lib/util";
import { PanelRightOpen } from "lucide-react";
import { IconButton, Tip } from "@/components/ui/primitives";

export { RealtimeContext };

export function Workspace({
  initial,
  viewOnly,
  focusComment,
  openAt,
  autoPages,
}: {
  initial: PublicReview;
  viewOnly: boolean;
  focusComment: string | null;
  /** `?u=`: the address on the page's website the reviewer was browsing (Auto pages) */
  openAt: string | null;
  /** the project's Auto pages switch as the page was served (the page index keeps it current) */
  autoPages: boolean;
}) {
  const set = useStore((s) => s.set);
  const fullscreen = useStore((s) => s.fullscreen);
  const mode = useStore((s) => s.mode);
  const panel = useStore((s) => s.panel);

  // initial state
  useEffect(() => {
    set({
      review: initial,
      viewOnly,
      viewport: initial.default_viewport,
      readAt: loadReadState(initial.id),
      mode: viewOnly ? "browse" : "comment",
      panel: "comments",
      activeThread: focusComment,
      // the previous page's markup must not flash on this one while it loads
      comments: [],
      shapes: [],
      // copy edits belong to the page: the next one starts without them (useTextEdits loads its own)
      textEdits: [],
      textEditStatus: {},
      textView: "edited",
      textFlash: null,
      // what belonged to the previous page's frame: "Review this page" from a
      // page that failed to load must not bring along its "You've left" banner
      navigatedAway: null,
      loginPage: false,
      frameError: null,
      hoverLocked: false,
      hover: null,
      selected: null,
      measureTarget: null,
      draft: null,
    });
    startSession(initial, { openAt, autoPages });
    // the add-page box (or "Review this page") found this address already in the project
    if (takeOpenedExisting(initial.id)) useStore.getState().toast(OPENED_EXISTING, "success");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initial.id]);

  // the page on screen (which browsing changes): its markup and realtime; the project's page index
  usePageSession();
  useShortcuts();
  useMe();
  useTextEdits();

  // keep presence in sync once the profile arrives (or changes)
  useEffect(() => {
    let prev = useStore.getState().viewer;
    return useStore.subscribe((s) => {
      if (s.viewer.user_id !== prev.user_id || s.viewer.name !== prev.name || s.viewer.color !== prev.color) {
        prev = s.viewer;
        RealtimeContext.current?.track({ user_id: s.viewer.user_id, name: s.viewer.name, color: s.viewer.color, avatar_url: s.viewer.avatar_url });
      }
    });
  }, []);

  return (
    <TooltipProvider>
      <div className={cn("flex h-full flex-col overflow-hidden bg-paper", fullscreen && "bg-canvas")}>
        {!fullscreen && <TopBar />}
        {!fullscreen && <StateTabs />}
        <div className="relative flex min-h-0 flex-1">
          {!fullscreen && <LeftRail />}
          <Stage />
          {!fullscreen && panel && <RightPanel />}
          {!fullscreen && !panel && (
            <div className="absolute right-3 top-3 z-30">
              <Tip label="Show panel" side="left">
                <IconButton className="bg-panel shadow-pop hairline" onClick={() => set({ panel: mode === "inspect" ? "inspect" : mode === "text" ? "copy" : "comments" })}>
                  <PanelRightOpen size={15} />
                </IconButton>
              </Tip>
            </div>
          )}
        </div>
        {mode === "draw" && !fullscreen && <DrawToolbar />}
        <Toasts />
        {/* outlives the top bar, so Settings works in full-screen mode too */}
        <SettingsDialogHost />
      </div>
    </TooltipProvider>
  );
}
