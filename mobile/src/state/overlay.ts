import { create } from 'zustand';

type OverlayState = {
  count: number;
  enter: () => void;
  leave: () => void;
};

export const useOverlayStore = create<OverlayState>(set => ({
  count: 0,
  enter: () => set(state => ({ count: state.count + 1 })),
  leave: () => set(state => ({ count: Math.max(0, state.count - 1) })),
}));
