import { Focusable } from "@decky/ui";
import { useInteractive } from "../lib/pointer";

// A section's title that is itself the open / close control (instead of a
// separate "Show ..." button under it).
export function SectionHeader({ title, open, onToggle, badge }: { title: string; open: boolean; onToggle: () => void; badge?: number }) {
  const { highlighted, props } = useInteractive(onToggle);
  return (
    <Focusable
      {...props}
      onOKActionDescription={open ? "Collapse" : "Show"}
      style={{
        display: "flex", alignItems: "center", gap: 6, padding: "7px 10px", margin: "0 -10px", borderRadius: 6,
        fontWeight: 700, fontSize: 12, letterSpacing: "0.06em", textTransform: "uppercase", color: "#fff",
        cursor: "pointer", userSelect: "none",
        background: highlighted ? "rgba(255,255,255,0.14)" : "transparent",
        boxShadow: highlighted ? "inset 0 0 0 2px rgba(255,255,255,0.75)" : "none",
      }}
    >
      <span style={{ flex: 1 }}>{title}</span>
      {!!badge && (
        <span style={{ background: "#ed4245", color: "#fff", borderRadius: 8, fontSize: 10, padding: "0 6px", letterSpacing: 0 }}>
          {badge > 99 ? "99+" : badge}
        </span>
      )}
      <span style={{ opacity: 0.6, fontSize: 14 }}>{open ? "▾" : "▸"}</span>
    </Focusable>
  );
}

// A plain, borderless row that acts as a button (no grey box), with the
// same selection highlight as the section titles.
export function PlainButton({ children, onClick, center }: { children: any; onClick: () => void; center?: boolean }) {
  const { highlighted, props } = useInteractive(onClick);
  return (
    <Focusable
      {...props}
      style={{
        display: "flex", alignItems: "center", justifyContent: center ? "center" : "flex-start", gap: 6,
        padding: "6px 10px", margin: "0 -10px", borderRadius: 6, fontSize: 13.5, color: "#fff",
        cursor: "pointer", userSelect: "none",
        background: highlighted ? "rgba(255,255,255,0.14)" : "transparent",
        boxShadow: highlighted ? "inset 0 0 0 2px rgba(255,255,255,0.75)" : "none",
      }}
    >
      {children}
    </Focusable>
  );
}
