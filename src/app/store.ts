import { create } from "zustand";
import type { CanvasEngine } from "@/canvas/CanvasEngine";

interface AppStore {
  engine: CanvasEngine | null;
  setEngine: (e: CanvasEngine | null) => void;
  paletteOpen: boolean;
  setPaletteOpen: (v: boolean) => void;
  sidebarOpen: boolean;
  toggleSidebar: () => void;
  chatOpen: boolean;
  setChatOpen: (v: boolean) => void;
  // Short, transient message shown in the status bar (e.g. "Spacing fixed").
  notice: string | null;
  setNotice: (v: string | null) => void;
  historyOpen: boolean;
  setHistoryOpen: (v: boolean) => void;
  iconsOpen: boolean;
  setIconsOpen: (v: boolean) => void;
  confluenceOpen: boolean;
  setConfluenceOpen: (v: boolean) => void;
  // Set while viewing a past version / diff (read-only); null = live editing.
  preview: { label: string; legend?: { color: string; text: string }[] } | null;
  setPreview: (v: AppStore["preview"]) => void;
}

export const useApp = create<AppStore>((set) => ({
  engine: null,
  setEngine: (engine) => set({ engine }),
  paletteOpen: false,
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  sidebarOpen: true,
  toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
  chatOpen: false,
  setChatOpen: (chatOpen) => set({ chatOpen }),
  notice: null,
  setNotice: (notice) => set({ notice }),
  historyOpen: false,
  setHistoryOpen: (historyOpen) => set({ historyOpen }),
  iconsOpen: false,
  setIconsOpen: (iconsOpen) => set({ iconsOpen }),
  confluenceOpen: false,
  setConfluenceOpen: (confluenceOpen) => set({ confluenceOpen }),
  preview: null,
  setPreview: (preview) => set({ preview }),
}));
