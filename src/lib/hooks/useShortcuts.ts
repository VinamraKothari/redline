"use client";

import { useEffect } from "react";
import { useStore, threadRoots } from "@/lib/store";
import { showsAt } from "@/lib/viewports";
import { stopRecording } from "@/lib/recorder";
import { frame } from "@/lib/frame/controller";
import { VIEWPORTS } from "@/lib/types";
import { cycleTextView } from "@/lib/text-edits/useTextEdits";
import { copyStepFirst } from "@/lib/text-edits/actions";
import { setAutoPages } from "@/lib/pages/session";

function isTyping(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  const tag = t.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t.isContentEditable;
}

/** Global keyboard shortcuts (also receives forwarded key events from the iframe). */
export function useShortcuts() {
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const st = useStore.getState();
      // modifier tracking for inspect
      if (e.key === "Control" || e.key === "Meta") st.set({ deepSelect: true });

      if (isTyping(e)) {
        if (e.key === "Escape") (e.target as HTMLElement).blur();
        return;
      }
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();

      if (e.key === "Escape") {
        if (st.recording) return stopRecording();
        if (st.hoverLocked) return frame().lockHover(false);
        if (st.fullscreen) return st.set({ fullscreen: false });
        if (st.draft) return st.set({ draft: null });
        if (st.activeThread) return st.set({ activeThread: null });
        if (st.selected || st.measureTarget) return st.set({ selected: null, measureTarget: null });
        if (st.selectedShape) return st.set({ selectedShape: null });
        if (st.mode !== "browse") return st.setMode("browse");
        return;
      }

      if (mod && k === "z") {
        e.preventDefault();
        // copy changes in the Text tool, drawings in the Draw tool; elsewhere whichever was done last
        const dir = e.shiftKey ? "redo" : "undo";
        const copy = st.mode === "text" || (st.mode !== "draw" && copyStepFirst(dir));
        window.dispatchEvent(new CustomEvent(`redline:${copy ? "text-" : ""}${dir}`));
        return;
      }
      if (e.ctrlKey && !e.metaKey && k === "y" && (st.mode === "text" || (st.mode !== "draw" && copyStepFirst("redo")))) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("redline:text-redo"));
        return;
      }
      if (mod && (k === "=" || k === "+")) {
        e.preventDefault();
        st.set({ zoom: Math.min(3, st.zoom * 1.2), fitZoom: false });
        return;
      }
      if (mod && k === "-") {
        e.preventDefault();
        st.set({ zoom: Math.max(0.2, st.zoom / 1.2), fitZoom: false });
        return;
      }
      if (mod && k === "0") {
        e.preventDefault();
        st.set({ fitZoom: true });
        return;
      }
      if (mod && k === "1") {
        e.preventDefault();
        st.set({ zoom: 1, fitZoom: false });
        return;
      }
      if (mod) return;

      // viewports: 1 = desktop, 2 = tablet, 3 = phone (repeat to cycle sizes of that kind)
      if (k === "1" || k === "2" || k === "3") {
        const kind = k === "1" ? "desktop" : k === "2" ? "tablet" : "mobile";
        const list = VIEWPORTS.filter((v) => v.kind === kind);
        const i = list.findIndex((v) => v.width === st.viewport);
        const next = list[(i + 1) % list.length];
        st.set({ viewport: next.width, fitZoom: true, selected: null, hover: null, measureTarget: null });
        return;
      }
      if (k === "r" && !e.shiftKey && st.mode !== "draw") {
        window.dispatchEvent(new CustomEvent("redline:reload"));
        return;
      }
      if (e.shiftKey && k === "s") {
        // the dialog it opens focuses a field at once: the key's "S" must not land in it
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("redline:share"));
        return;
      }
      // account settings are personal, so the comma works in view-only mode too
      if (k === "," && !e.shiftKey && !e.altKey) {
        window.dispatchEvent(new CustomEvent("redline:settings"));
        return;
      }

      // Original · Edited · Changes — viewers too
      if (e.shiftKey && k === "t" && !e.altKey) {
        cycleTextView();
        return;
      }

      if (st.viewOnly) {
        if (k === "f") st.set({ fullscreen: !st.fullscreen });
        if (k === "h" && st.frameReady) frame().lockHover(!st.hoverLocked);
        return;
      }
      if (e.shiftKey && k === "f") {
        window.dispatchEvent(new CustomEvent("redline:freeze"));
        return;
      }
      if (e.shiftKey && k === "p") {
        // the dialog it opens focuses a field at once: the key's "P" must not land in it
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("redline:capture-state"));
        return;
      }
      if (e.shiftKey && k === "g") {
        // the dialog it opens focuses a field at once: the key's "G" must not land in it
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("redline:figma"));
        return;
      }
      if (e.shiftKey && k === "j") {
        window.dispatchEvent(new CustomEvent("redline:scripts"));
        return;
      }
      // Auto pages on or off for the project — admins only; for anyone else ⇧A is A
      if (e.shiftKey && k === "a" && st.home?.role === "admin" && st.pageIndex?.features.auto) {
        void setAutoPages(!st.autoPages);
        return;
      }

      switch (k) {
        case "v":
          st.setMode("browse");
          break;
        case "c":
          if (e.shiftKey) st.set({ showComments: !st.showComments });
          else st.setMode("comment");
          break;
        case "d":
          st.setMode("draw");
          break;
        case "i":
          st.setMode("inspect");
          break;
        case "f":
          st.set({ fullscreen: !st.fullscreen });
          break;
        case "n": {
          const roots = threadRoots(st.comments).filter((c) => st.showResolved || !c.resolved);
          if (!roots.length) break;
          const idx = roots.findIndex((c) => c.id === st.activeThread);
          const next = e.shiftKey
            ? roots[(idx - 1 + roots.length) % roots.length]
            : roots[(idx + 1) % roots.length];
          st.set({ activeThread: next.id, viewport: showsAt(next, st.viewport) ? st.viewport : next.viewport_width });
          if (next.anchor) {
            const pos = frame().resolveAnchor(next.anchor);
            frame().scrollToPage(pos.y);
          }
          break;
        }
        case "p":
          if (st.mode === "draw") st.set({ tool: "pen" });
          break;
        case "h":
          if (st.mode === "draw") st.set({ tool: "highlighter" });
          else if (st.frameReady) frame().lockHover(!st.hoverLocked);
          break;
        case "l":
          if (st.mode === "draw") st.set({ tool: "line" });
          break;
        case "a":
          if (st.mode === "draw") st.set({ tool: "arrow" });
          break;
        case "r":
          if (st.mode === "draw") st.set({ tool: "rect" });
          break;
        case "o":
          if (st.mode === "draw") st.set({ tool: "ellipse" });
          break;
        case "t":
          if (st.mode === "draw") st.set({ tool: "text" });
          else st.setMode("text");
          break;
        case "s":
          if (st.mode === "draw") st.set({ tool: "select" });
          break;
        case "u": {
          // read / unread on the open thread; ⇧U marks every thread read
          if (e.shiftKey) {
            st.markAllRead();
            st.toast("All threads marked as read.", "success");
            break;
          }
          if (!st.activeThread) break;
          if (st.readAt[st.activeThread]?.startsWith("!")) {
            st.markRead(st.activeThread);
            st.toast("Marked as read.", "success");
          } else {
            st.markUnread(st.activeThread);
            st.toast("Marked as unread — it stays flagged until you open it again.", "success");
          }
          break;
        }
        case "delete":
        case "backspace":
          if (st.mode === "draw" && st.selectedShape) window.dispatchEvent(new CustomEvent("redline:delete-shape"));
          break;
        case "?":
          window.dispatchEvent(new CustomEvent("redline:help"));
          break;
      }
    };
    const up = (e: KeyboardEvent) => {
      if (e.key === "Control" || e.key === "Meta") useStore.getState().set({ deepSelect: false });
    };
    const blur = () => useStore.getState().set({ deepSelect: false });
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", blur);
    };
  }, []);
}
