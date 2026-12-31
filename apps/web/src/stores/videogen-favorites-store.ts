import { create } from "zustand";
import { persist } from "zustand/middleware";

interface VideogenFavoritesState {
  /** Job ids the user starred in AI Studio, kept across sessions. */
  favoriteVideogenJobIds: string[];
  toggleFavorite: (jobId: string) => void;
  isFavorite: (jobId: string) => boolean;
}

export const useVideogenFavoritesStore = create<VideogenFavoritesState>()(
  persist(
    (set, get) => ({
      favoriteVideogenJobIds: [],
      toggleFavorite: (jobId) =>
        set((state) => ({
          favoriteVideogenJobIds: state.favoriteVideogenJobIds.includes(jobId)
            ? state.favoriteVideogenJobIds.filter((id) => id !== jobId)
            : [...state.favoriteVideogenJobIds, jobId],
        })),
      isFavorite: (jobId) => get().favoriteVideogenJobIds.includes(jobId),
    }),
    {
      name: "videogen-favorites",
    },
  ),
);
