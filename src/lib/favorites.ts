import { useEffect, useState } from "react";

// Favorite voice channels, text channels, and DMs pinned at the top of
// Discordio for one-press access. Kept on this device.
export type FavoriteKind = "voice" | "dm" | "text";
export type Favorite = {
  id: string;
  name: string;
  guild?: string;
  kind?: FavoriteKind;
  userId?: string;
  avatar?: string | null;
};
const KEY = "DISCORDIO_FAVORITES";
const listeners = new Set<() => void>();

export const getFavorites = (): Favorite[] => {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(v) ? v : [];
  } catch (_) {
    return [];
  }
};

const save = (list: Favorite[]) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(0, 18)));
  } catch (_) {}
  listeners.forEach((fn) => fn());
};

export const isFavorite = (id: string) => getFavorites().some((f) => f.id === id);

export const toggleFavorite = (f: Favorite) => {
  const list = getFavorites();
  const exists = list.some((x) => x.id === f.id);
  save(exists ? list.filter((x) => x.id !== f.id) : [...list, f]);
  return !exists;
};

export function useFavorites() {
  const [list, setList] = useState(getFavorites());
  useEffect(() => {
    const fn = () => setList(getFavorites());
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, []);
  return list;
}
