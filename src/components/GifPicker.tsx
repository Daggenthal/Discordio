import { call } from "@decky/api";
import { DialogButton, Focusable, PanelSectionRow, TextField } from "@decky/ui";
import { useEffect, useRef, useState } from "react";
import { clearMouseFocus } from "../lib/pointer";

type Gif = { url: string; src: string; width?: number; height?: number; video?: boolean };
type Gifs = { favorites?: Gif[]; trending?: Gif[]; gifs?: Gif[]; error?: string };

const small = { fontSize: "11px", opacity: 0.7, margin: "4px 0 2px" };
const PAGE = 18;
const PAGE_STEP = 10; // 5 rows of 2 GIFs per Y/Options jump

// Entering a row keeps the same column (Steam otherwise jumps back to
// whatever was last focused in that row, which looked like a diagonal move).
const MAINTAIN_X = 2;

// The picture fills the whole button, which hid Steam's focus highlight:
// draw our own ring so you can see which GIF is selected.
function GifTile({
  g,
  idx,
  onPick,
  onFocusTile,
  onClose,
  onJumpTop,
  onPageDown,
}: {
  g: Gif;
  idx: number;
  onPick: (g: Gif, via: "mouse" | "gamepad") => void;
  onFocusTile: (idx: number) => void;
  onClose: () => void;
  onJumpTop: () => void;
  onPageDown: (idx: number) => void;
}) {
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const mouseDownRef = useRef(false);
  const active = focused || hovered;
  const fill = { width: "100%", height: "100%", objectFit: "cover", display: "block", borderRadius: 4 } as const;

  const handleFocus = () => {
    setFocused(true);
    onFocusTile(idx);
    try {
      wrapRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    } catch (_) {}
  };

  return (
    <div ref={wrapRef} data-dio-gif-idx={idx} style={{ flex: "0 0 calc(50% - 3px)", minWidth: 0 }}>
      <DialogButton
        onMouseDown={() => {
          mouseDownRef.current = true;
        }}
        onClick={(e: any) => {
          const via = mouseDownRef.current || (e?.detail ?? 0) > 0 ? "mouse" : "gamepad";
          mouseDownRef.current = false;
          if (via === "mouse") clearMouseFocus(e?.currentTarget);
          onPick(g, via);
        }}
        onOKActionDescription="Send"
        onCancelButton={(e: any) => {
          try {
            e?.preventDefault?.();
            e?.stopPropagation?.();
          } catch (_) {}
          onClose();
        }}
        onCancelActionDescription="Close GIFs"
        onSecondaryButton={(e: any) => {
          try {
            e?.preventDefault?.();
            e?.stopPropagation?.();
          } catch (_) {}
          onJumpTop();
        }}
        onSecondaryActionDescription="Top"
        onOptionsButton={(e: any) => {
          try {
            e?.preventDefault?.();
            e?.stopPropagation?.();
          } catch (_) {}
          onPageDown(idx);
        }}
        onOptionsActionDescription="Page Down"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        {...({
          onFocus: handleFocus,
          onBlur: () => setFocused(false),
          onGamepadFocus: handleFocus,
          onGamepadBlur: () => setFocused(false),
        } as any)}
        style={{
          width: "100%", minWidth: 0, height: 74, padding: 2, overflow: "hidden", boxSizing: "border-box",
          cursor: "pointer",
          background: active ? "#ffffff" : "rgba(255,255,255,0.08)",
          boxShadow: active ? "0 0 0 2px #ffffff, 0 0 12px rgba(255,255,255,0.6)" : "none",
          transform: active ? "scale(1.03)" : "none",
          transition: "transform 80ms, box-shadow 80ms",
        }}
      >
        {g.video ? (
          <video src={g.src} autoPlay loop muted playsInline style={{ ...fill, pointerEvents: "none" }} />
        ) : (
          <img src={g.src} loading="lazy" style={{ ...fill, pointerEvents: "none" }} />
        )}
      </DialogButton>
    </div>
  );
}

function GifGrid({
  list,
  label,
  onPick,
  onClose,
  onJumpTop,
}: {
  list: Gif[];
  label?: string;
  onPick: (g: Gif, via: "mouse" | "gamepad") => void;
  onClose: () => void;
  onJumpTop: () => void;
}) {
  const [shown, setShown] = useState(PAGE);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setShown(PAGE);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [list]);

  const loadMore = (step = PAGE) => {
    setShown((cur) => (cur < list.length ? Math.min(list.length, cur + step) : cur));
  };

  const maybeLoadFromScroll = () => {
    const el = scrollRef.current;
    if (!el || shown >= list.length) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 180) {
      loadMore();
    }
  };

  const onPageDown = (fromIdx: number) => {
    if (!list.length) return;
    const nextIdx = Math.min(list.length - 1, fromIdx + PAGE_STEP);
    if (nextIdx >= shown - 2 && shown < list.length) {
      setShown((cur) => Math.min(list.length, Math.max(cur + PAGE, nextIdx + 4)));
    }
    setTimeout(() => {
      try {
        const container = scrollRef.current;
        const target = container?.querySelector<HTMLElement>(`[data-dio-gif-idx="${nextIdx}"]`);
        const btn = target?.querySelector<HTMLElement>("button, .DialogButton, [tabindex]") || target;
        btn?.focus();
        target?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      } catch (_) {}
    }, 40);
  };

  const handleJumpTop = () => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    onJumpTop();
  };

  const vis = list.slice(0, shown);
  const rows: { g: Gif; idx: number }[][] = [];
  for (let i = 0; i < vis.length; i += 2) {
    const row = [{ g: vis[i], idx: i }];
    if (vis[i + 1]) row.push({ g: vis[i + 1], idx: i + 1 });
    rows.push(row);
  }

  return (
    <>
      {label && (
        <PanelSectionRow>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, ...small }}>
            <span>{label}</span>
            <span>{list.length > shown ? `${shown} / ${list.length}` : `${list.length}`}</span>
          </div>
        </PanelSectionRow>
      )}
      <PanelSectionRow>
        <div
          ref={scrollRef}
          onScroll={maybeLoadFromScroll}
          onWheel={(e) => {
            if (e.deltaY > 0) maybeLoadFromScroll();
          }}
          style={{
            maxHeight: 250,
            overflowY: "auto",
            overflowX: "hidden",
            overscrollBehavior: "contain",
            padding: "4px 4px 6px 2px",
            borderRadius: 8,
            background: "rgba(0,0,0,0.22)",
            boxSizing: "border-box",
            width: "100%",
          }}
        >
          <Focusable>
            {rows.map((row, r) => (
              <div key={r} style={{ padding: "3px 0" }}>
                <Focusable style={{ display: "flex", gap: 6 }} flow-children="row" navEntryPreferPosition={MAINTAIN_X as any}>
                  {row.map(({ g, idx }) => (
                    <GifTile
                      key={`${idx}-${g.url}-${g.src}`}
                      g={g}
                      idx={idx}
                      onPick={onPick}
                      onFocusTile={(i) => {
                        if (i >= vis.length - 4 && shown < list.length) loadMore();
                      }}
                      onClose={onClose}
                      onJumpTop={handleJumpTop}
                      onPageDown={onPageDown}
                    />
                  ))}
                </Focusable>
              </div>
            ))}
            {list.length > shown && (
              <div
                onClick={() => loadMore()}
                style={{ textAlign: "center", fontSize: 11, opacity: 0.7, padding: "8px 4px 2px", cursor: "pointer" }}
              >
                Scroll for more ({list.length - shown} left)
              </div>
            )}
          </Focusable>
        </div>
      </PanelSectionRow>
    </>
  );
}

// Discord's GIF picker: your favorites, and search. Picking one sends it.
export function GifPicker({
  onPick,
  onClose,
}: {
  onPick: (g: Gif, via?: "mouse" | "gamepad") => void;
  onClose: (via?: "mouse" | "gamepad") => void;
}) {
  const [home, setHome] = useState<Gifs | null>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Gifs | null>(null);
  const [searching, setSearching] = useState(false);
  const topRef = useRef<HTMLDivElement>(null);
  const closedRef = useRef(false);
  const mouseDownRef = useRef(false);

  const close = (via: "mouse" | "gamepad" = "gamepad", target?: EventTarget | null) => {
    if (closedRef.current) return;
    closedRef.current = true;
    if (via === "mouse") clearMouseFocus(target);
    onClose(via);
  };

  const jumpToTop = () => {
    try {
      topRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      topRef.current?.querySelector<HTMLElement>("input, button, .DialogButton")?.focus();
    } catch (_) {}
  };

  useEffect(() => {
    call<[], Gifs>("get_gifs")
      .then(setHome)
      .catch((e) => setHome({ error: String(e) }));
  }, []);

  const search = async () => {
    if (!query.trim()) return setResults(null);
    setSearching(true);
    try {
      setResults(await call<[string], Gifs>("get_gifs", query));
    } catch (e) {
      setResults({ error: String(e) });
    } finally {
      setSearching(false);
    }
  };

  return (
    <Focusable
      onKeyDown={(e: any) => {
        if (e?.key === "Escape") {
          e?.preventDefault?.();
          e?.stopPropagation?.();
          close("gamepad");
        }
      }}
      onCancelButton={(e: any) => {
        try {
          e?.preventDefault?.();
          e?.stopPropagation?.();
        } catch (_) {}
        close("gamepad");
      }}
      onCancelActionDescription="Close GIFs"
    >
      <div ref={topRef}>
        <PanelSectionRow>
          <TextField
            label="Search Tenor"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e: any) => e.key === "Enter" && search()}
          />
        </PanelSectionRow>
        <PanelSectionRow>
          <div style={{ padding: "2px 0" }}><Focusable style={{ display: "flex", gap: 6 }}>
            <DialogButton style={{ flex: 2, minWidth: 0, height: "auto", minHeight: 36, padding: "4px 6px", lineHeight: 1.2, fontSize: 12.5 }} disabled={searching || !query.trim()} onClick={search}>
              {searching ? "Searching..." : "Search"}
            </DialogButton>
            {results && (
              <DialogButton style={{ flex: 2, minWidth: 0, height: "auto", minHeight: 36, padding: "4px 6px", lineHeight: 1.2, fontSize: 12.5 }} onClick={() => { setResults(null); setQuery(""); }}>
                Clear
              </DialogButton>
            )}
            <DialogButton
              style={{ flex: 1, minWidth: 0, height: "auto", minHeight: 36, padding: "4px 6px", lineHeight: 1.2, fontSize: 12.5 }}
              onMouseDown={() => {
                mouseDownRef.current = true;
              }}
              onClick={(e: any) => {
                const via = mouseDownRef.current || (e?.detail ?? 0) > 0 ? "mouse" : "gamepad";
                mouseDownRef.current = false;
                close(via, e?.currentTarget);
              }}
            >
              Close
            </DialogButton>
          </Focusable></div>
        </PanelSectionRow>
        <PanelSectionRow>
          <div style={{ fontSize: 10, opacity: 0.6, lineHeight: 1.35 }}>
            Scroll to browse · B / Esc: Close · X: Top · Y: Page ↓
          </div>
        </PanelSectionRow>
      </div>
      {results ? (
        <>
          {results.error && <PanelSectionRow><div style={{ ...small, color: "#ed4245" }}>Search failed: {results.error}</div></PanelSectionRow>}
          {!results.error && !results.gifs?.length && <PanelSectionRow><div style={small}>No GIFs found.</div></PanelSectionRow>}
          {!!results.gifs?.length && (
            <GifGrid
              list={results.gifs}
              label="Search Results"
              onPick={onPick}
              onClose={() => close("gamepad")}
              onJumpTop={jumpToTop}
            />
          )}
        </>
      ) : (
        <>
          {!home && <PanelSectionRow><div style={small}>Loading GIFs...</div></PanelSectionRow>}
          {home?.error && <PanelSectionRow><div style={{ ...small, color: "#ed4245" }}>Couldn't load GIFs: {home.error}</div></PanelSectionRow>}
          {!!home?.favorites?.length && (
            <GifGrid
              list={home.favorites}
              label="Favorites"
              onPick={onPick}
              onClose={() => close("gamepad")}
              onJumpTop={jumpToTop}
            />
          )}
          {home && !home.error && !home.favorites?.length && (
            <PanelSectionRow>
              <div style={small}>No favorite GIFs yet. Star GIFs in Discord to see them here, or search above.</div>
            </PanelSectionRow>
          )}
        </>
      )}
    </Focusable>
  );
}
