import { useEffect, useState } from "react";
import { beginRestore, fire, on } from "./events";

// The profile shown inside the Quick Access Menu. While it's open the rest
// of Discordio isn't rendered (hidden parts could still take the
// controller's focus); Back rebuilds it as it was and returns the focus to
// whatever opened the profile (marked with data-dio-key).
// where: "me" covers the whole menu; "friends" / "call" show the profile in
// place of that list only, so going back leaves you in that list.
export type ProfileTarget = { userId: string | null; key: string | null; where: "me" | "friends" | "call" };
let target: ProfileTarget | null = null;
let restoreTimer: ReturnType<typeof setTimeout> | null = null;
let restoreGen = 0;

function cancelRestore() {
  restoreGen++;
  if (restoreTimer !== null) {
    clearTimeout(restoreTimer);
    restoreTimer = null;
  }
}

export const profileTarget = () => target;
export function openProfile(userId: string | null, key: string | null = null, where: "me" | "friends" | "call" = "me") {
  cancelRestore();
  target = { userId, key, where };
  fire("profile-changed");
}
export function dismissProfile() {
  cancelRestore();
  if (target === null) return;
  target = null;
  fire("profile-changed");
}
export function closeProfile() {
  cancelRestore();
  const key = target?.key;
  const where = target?.where;
  target = null;
  if (where === "me") beginRestore();
  fire("profile-changed");
  if (!key) return;
  // Wait for the menu to rebuild, place focus on the button once, and stop
  // immediately so we never fight the user's subsequent D-pad navigation.
  const myGen = restoreGen;
  const started = Date.now();
  const find = (): HTMLElement | null => {
    const el = document.querySelector<HTMLElement>(`[data-dio-key="${key}"]`) ||
      (key.startsWith("friend") ? document.querySelector<HTMLElement>('[data-dio-key="section:Friends"]') : null);
    if (!el) return null;
    return el.matches("button, .DialogButton, [tabindex]") ? el : el.querySelector<HTMLElement>("button, .DialogButton, [tabindex]") || el;
  };
  let placed = false;
  const tick = () => {
    if (myGen !== restoreGen || target !== null) return;
    try {
      const el = find();
      if (el) {
        if (!el.contains(document.activeElement)) {
          el.focus();
          el.scrollIntoView({ block: "center" });
        }
        if (placed) return;
        placed = true;
        // One short re-check in case Steam snaps focus back on the next frame.
        restoreTimer = setTimeout(tick, 220);
        return;
      }
    } catch (_) {}
    if (Date.now() - started < 3000) restoreTimer = setTimeout(tick, 120);
  };
  restoreTimer = setTimeout(tick, 100);
}
export function useProfileTarget() {
  const [t, setT] = useState(target);
  useEffect(() => on("profile-changed", () => setT(target)), []);
  return t;
}
