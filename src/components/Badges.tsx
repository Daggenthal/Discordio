import { call } from "@decky/api";
import { Focusable, PanelSectionRow } from "@decky/ui";
import { useEffect, useRef, useState } from "react";

export type BadgeItem = { id: string; description: string; icon: string | null };

let cache: { userId?: string; at: number; badges: BadgeItem[]; facts: string[] } | null = null;

// Shared badge strip used on the main QAM screen and inside ProfileView.
// Renders the active badge description in a floating overlay above the strip
// so hovering never shifts surrounding layout, with contiguous hitboxes so
// moving between adjacent badges never flickers across gaps.
export function BadgeStrip({ badges }: { badges: BadgeItem[] }) {
  const [hovered, setHovered] = useState<BadgeItem | null>(null);
  const [focused, setFocused] = useState<BadgeItem | null>(null);
  const [pinned, setPinned] = useState<BadgeItem | null>(null);
  const lastToggle = useRef(0);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const cancelLeave = () => {
    if (leaveTimer.current !== null) {
      clearTimeout(leaveTimer.current);
      leaveTimer.current = null;
    }
  };

  const scheduleLeave = () => {
    cancelLeave();
    leaveTimer.current = setTimeout(() => {
      leaveTimer.current = null;
      setHovered(null);
    }, 75);
  };

  useEffect(() => () => cancelLeave(), []);

  useEffect(() => {
    if (!pinned) return;
    const onPointerDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setPinned(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPinned(null);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [pinned]);

  const togglePin = (b: BadgeItem) => {
    const now = Date.now();
    if (now - lastToggle.current < 180) return;
    lastToggle.current = now;
    setPinned((p) => (p?.id === b.id ? null : b));
  };

  if (!badges.length) return null;
  const rawActive = hovered ?? focused ?? pinned;
  const active = rawActive && badges.some((b) => b.id === rawActive.id) ? rawActive : null;

  return (
    <div
      ref={wrapRef}
      onMouseEnter={cancelLeave}
      onMouseLeave={scheduleLeave}
      style={{ position: "relative", zIndex: active ? 30 : undefined, padding: "2px 0 4px" }}
    >
      {active && (
        <div
          role="tooltip"
          style={{
            position: "absolute",
            bottom: "100%",
            left: 0,
            marginBottom: 6,
            maxWidth: "100%",
            padding: "6px 10px",
            borderRadius: 8,
            background: "rgba(17, 18, 20, 0.96)",
            border: "1px solid rgba(255, 255, 255, 0.16)",
            boxShadow: "0 4px 16px rgba(0, 0, 0, 0.55)",
            color: "#fff",
            fontSize: 12,
            lineHeight: 1.35,
            wordBreak: "break-word",
            pointerEvents: "none",
            boxSizing: "border-box",
          }}
        >
          {active.description}
        </div>
      )}
      <Focusable style={{ display: "flex", flexWrap: "wrap", gap: 0, margin: "-2px" }} flow-children="row">
        {badges.map((b) => {
          const isActive = active?.id === b.id;
          return (
            <Focusable
              key={b.id}
              tabIndex={0}
              aria-label={b.description}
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
              onMouseEnter={() => {
                cancelLeave();
                setHovered(b);
              }}
              onFocus={() => setFocused(b)}
              onBlur={() => setFocused((f) => (f?.id === b.id ? null : f))}
              onOKActionDescription="What's this?"
              {...({ onGamepadFocus: () => setFocused(b), onGamepadBlur: () => setFocused((f) => (f?.id === b.id ? null : f)) } as any)}
              style={{
                width: 34, height: 34, padding: 2, boxSizing: "border-box",
                display: "flex", alignItems: "center", justifyContent: "center",
                cursor: "pointer",
              }}
            >
              <span
                style={{
                  width: 30, height: 30, borderRadius: 8,
                  display: "flex", alignItems: "center", justifyContent: "center",
                  background: isActive ? "rgba(255,255,255,0.15)" : "transparent",
                  border: isActive ? "2px solid #fff" : "2px solid transparent",
                  boxSizing: "border-box",
                  pointerEvents: "none",
                }}
              >
                {b.icon ? <img src={b.icon} alt={b.description} style={{ width: 20, height: 20, pointerEvents: "none" }} /> : <span style={{ fontSize: 10 }}>?</span>}
              </span>
            </Focusable>
          );
        })}
      </Focusable>
    </div>
  );
}

// Your Discord profile badges. Moving onto or hovering one shows what it is;
// single-clicking pins or unpins the description.
export function Badges({ userId }: { userId?: string }) {
  const [badges, setBadges] = useState<BadgeItem[] | null>(() => (cache && cache.userId === userId ? cache.badges : null));

  useEffect(() => {
    let alive = true;
    if (cache && cache.userId === userId && Date.now() - cache.at < 10 * 60_000) {
      setBadges(cache.badges);
      return;
    }
    setBadges(null);
    call<[], { badges?: BadgeItem[]; facts?: string[]; error?: string }>("get_badges")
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

  if (!badges?.length) return null;
  return (
    <PanelSectionRow>
      <BadgeStrip badges={badges} />
    </PanelSectionRow>
  );
}
