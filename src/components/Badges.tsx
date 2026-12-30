import { call } from "@decky/api";
import { Focusable, PanelSectionRow } from "@decky/ui";
import { useEffect, useRef, useState } from "react";

type Badge = { id: string; description: string; icon: string | null };

let cache: { userId?: string; at: number; badges: Badge[]; facts: string[] } | null = null;

// Your Discord profile badges. Moving onto or hovering one shows what it is;
// single-clicking pins or unpins the description.
export function Badges({ userId }: { userId?: string }) {
  const [badges, setBadges] = useState<Badge[] | null>(() => (cache && cache.userId === userId ? cache.badges : null));
  const [hovered, setHovered] = useState<Badge | null>(null);
  const [focused, setFocused] = useState<Badge | null>(null);
  const [pinned, setPinned] = useState<Badge | null>(null);
  const lastToggle = useRef(0);

  useEffect(() => {
    let alive = true;
    if (cache && cache.userId === userId && Date.now() - cache.at < 10 * 60_000) {
      setBadges(cache.badges);
      return;
    }
    setBadges(null);
    call<[], { badges?: Badge[]; facts?: string[]; error?: string }>("get_badges")
      .then((r) => {
        if (!alive) return;
        if (r?.error) {
          setBadges([]);
          return;
        }
        const list = r?.badges ?? [];
        cache = { userId, at: Date.now(), badges: list, facts: r?.facts ?? [] };
        setBadges(list);
      })
      .catch(() => alive && setBadges([]));
    return () => {
      alive = false;
    };
  }, [userId]);

  const togglePin = (b: Badge) => {
    const now = Date.now();
    if (now - lastToggle.current < 180) return;
    lastToggle.current = now;
    setPinned((p) => (p?.id === b.id ? null : b));
  };

  if (!badges?.length) return null;
  const active = hovered ?? focused ?? pinned;
  return (
    <PanelSectionRow>
      <div style={{ padding: "2px 0 4px" }}>
        {!!badges?.length && (
        <Focusable style={{ display: "flex", flexWrap: "wrap", gap: 4 }} flow-children="row">
          {badges.map((b) => {
            const isActive = active?.id === b.id;
            return (
              <Focusable
                key={b.id}
                tabIndex={0}
                title={b.description}
                onActivate={() => togglePin(b)}
                onClick={(e: any) => {
                  e?.stopPropagation?.();
                  togglePin(b);
                }}
                onKeyDown={(e: any) => {
                  if (e?.key === "Enter" || e?.key === " ") {
                    e?.preventDefault?.();
                    togglePin(b);
                  }
                }}
                onMouseEnter={() => setHovered(b)}
                onMouseLeave={() => setHovered((h) => (h?.id === b.id ? null : h))}
                onFocus={() => setFocused(b)}
                onBlur={() => setFocused((f) => (f?.id === b.id ? null : f))}
                onOKActionDescription="What's this?"
                {...({ onGamepadFocus: () => setFocused(b), onGamepadBlur: () => setFocused((f) => (f?.id === b.id ? null : f)) } as any)}
                style={{
                  width: 30, height: 30, borderRadius: 8, display: "flex", alignItems: "center", justifyContent: "center",
                  cursor: "pointer",
                  background: isActive ? "rgba(255,255,255,0.15)" : "transparent",
                  border: isActive ? "2px solid #fff" : "2px solid transparent", boxSizing: "border-box",
                }}
              >
                {b.icon ? <img src={b.icon} alt={b.description} style={{ width: 20, height: 20, pointerEvents: "none" }} /> : <span style={{ fontSize: 10 }}>?</span>}
              </Focusable>
            );
          })}
        </Focusable>
        )}
        {active && <div style={{ fontSize: 12, opacity: 0.9, marginTop: 6, lineHeight: 1.35 }}>{active.description}</div>}

      </div>
    </PanelSectionRow>
  );
}
