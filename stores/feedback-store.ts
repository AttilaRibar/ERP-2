import { create } from "zustand";

/** Opens the global feedback dialog from anywhere (top bar, feedback list). */
interface FeedbackStore {
  open: boolean;
  /** Increments after every successful submission so lists can refresh. */
  submissionCount: number;
  openDialog: () => void;
  closeDialog: () => void;
  markSubmitted: () => void;
}

export const useFeedbackStore = create<FeedbackStore>((set) => ({
  open: false,
  submissionCount: 0,
  openDialog: () => set({ open: true }),
  closeDialog: () => set({ open: false }),
  markSubmitted: () => set((s) => ({ submissionCount: s.submissionCount + 1 })),
}));
