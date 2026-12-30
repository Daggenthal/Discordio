import { useEffect, useState } from "react";

export const DEFAULT_QUICK_REPLIES = [
  "In a match, 2 min",
  "Joining VC!",
  "Ready!",
  "GG",
  "One sec",
];

// Small per-device UI settings kept in Steam's localStorage.
export type UiSettings = {
  autoOpenServers: boolean;
  autoOpenFriends: boolean;
  showBadges: boolean;
  hideUsernames: boolean;
  autoStreamerMode: boolean;
  invertChat: boolean;
  quickReplies: string[];
};

const DEFAULTS: UiSettings = {
  autoOpenServers: true,
  // Off by default: long friend lists flood the QAM.
  autoOpenFriends: false,
  showBadges: true,
  hideUsernames: false,
  autoStreamerMode: false,
  invertChat: false,
  quickReplies: DEFAULT_QUICK_REPLIES,
};

const KEY = "DISCORDIO_UI_SETTINGS";
const listeners = new Set<() => void>();

export const getUiSettings = (): UiSettings => {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) || "{}");
    const merged: UiSettings = { ...DEFAULTS, ...parsed };
    if (!Array.isArray(parsed?.quickReplies)) {
      merged.quickReplies = [...DEFAULT_QUICK_REPLIES];
    } else {
      merged.quickReplies = parsed.quickReplies
        .filter((x: any) => typeof x === "string" && x.trim().length > 0)
        .slice(0, 16);
    }
    return merged;
  } catch (_) {
    return { ...DEFAULTS, quickReplies: [...DEFAULT_QUICK_REPLIES] };
  }
};

export const setUiSetting = <K extends keyof UiSettings>(key: K, value: UiSettings[K]) => {
  const next = { ...getUiSettings(), [key]: value };
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch (_) {}
  listeners.forEach((l) => l());
};

export function useUiSettings(): UiSettings {
  const [s, setS] = useState(getUiSettings());
  useEffect(() => {
    const l = () => setS(getUiSettings());
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  }, []);
  return s;
}
