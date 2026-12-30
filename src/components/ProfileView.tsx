import { call } from "@decky/api";
import { DialogButton, Focusable, PanelSection, PanelSectionRow } from "@decky/ui";
import { useEffect, useRef, useState } from "react";
import { useDeckcordState } from "../hooks/useDeckcordState";
import { useInteractive } from "../lib/pointer";
import { closeProfile } from "../lib/profile";
import { useUiSettings } from "../lib/settings";
import { BadgeStrip } from "./Badges";
import { StatusPanel, UserStatus } from "./StatusPanel";

type Profile = {
  id: string; me: boolean; name: string; username: string | null; avatar: string | null; decoration: string | null;
  banner: string | null; banner_color: string | null; theme: [string, string] | null;
  tag: { text: string | null; badge: string | null } | null; pronouns: string | null; bio: string;
  status: string; custom: { text: string; emoji: string | null } | null;
  playing: { type: number; name: string; details: string | null; state: string | null }[];
  badges: { id: string; description: string; icon: string | null }[];
  member_since: string | null; connections: { type: string; label: string; name: string; verified: boolean }[];
  mutual_friends: number | null; mutual_servers: number | null; note: string | null; error?: string;
};

const STATUS: Record<string, string> = { online: "#23a55a", idle: "#f0b232", dnd: "#f23f43", offline: "#80848e", invisible: "#80848e" };
const PLAYING: Record<number, string> = { 0: "Playing", 1: "Streaming", 2: "Listening to", 3: "Watching", 5: "Competing in" };

// A block the controller can stop on, so long profiles scroll with the
// D-pad; it lights up while selected.
function Block({ children, pad = true }: { children: any; pad?: boolean }) {
  const [f, setF] = useState(false);
  return (
    <PanelSectionRow>
      <Focusable
        onActivate={() => {}}
        {...({ onGamepadFocus: () => setF(true), onGamepadBlur: () => setF(false) } as any)}
        style={{
          borderRadius: 8, padding: pad ? "4px 6px" : 0, margin: pad ? "0 -6px" : 0,
          background: f ? "rgba(255,255,255,0.1)" : "transparent",
          boxShadow: f ? "0 0 0 2px rgba(255,255,255,0.8)" : "none",
        }}
      >
        {children}
      </Focusable>
    </PanelSectionRow>
  );
}

// Inside a list (a friend's profile) it doesn't need its own section title.
const Wrap = ({ inline, title, children }: { inline: boolean; title: string; children: any }) =>
  inline ? <>{children}</> : <PanelSection title={title}>{children}</PanelSection>;

const head = { fontSize: 12, fontWeight: 700, opacity: 0.75, marginBottom: 3 } as const;

function AvatarStatusDot({
  color,
  ring,
  editable,
  onToggle,
}: {
  color: string;
  ring: string;
  editable: boolean;
  onToggle: () => void;
}) {
  const { highlighted, props } = useInteractive(editable ? onToggle : undefined);
  if (!editable) {
    return (
      <span
        style={{
          position: "absolute", right: 2, bottom: 2, width: 18, height: 18, borderRadius: "50%",
          background: color, border: `4px solid ${ring}`, boxSizing: "border-box",
        }}
      />
    );
  }
  return (
    <Focusable
      {...props}
      title="Change status"
      onOKActionDescription="Change Status"
      style={{
        position: "absolute", right: -1, bottom: -1, width: 24, height: 24, borderRadius: "50%",
        display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer",
      }}
    >
      <span
        style={{
          width: 18, height: 18, borderRadius: "50%",
          background: color, border: `4px solid ${ring}`, boxSizing: "border-box",
          boxShadow: highlighted ? "0 0 0 2px #fff, 0 0 8px rgba(255,255,255,0.65)" : "none",
          transition: "box-shadow .1s",
        }}
      />
    </Focusable>
  );
}

function CustomStatusBubble({
  custom,
  editable,
  open,
  onToggle,
}: {
  custom: { text: string; emoji: string | null };
  editable: boolean;
  open: boolean;
  onToggle: () => void;
}) {
  const { highlighted, props } = useInteractive(editable ? onToggle : undefined);
  const content = (
    <>
      {custom.emoji && (custom.emoji.startsWith("http") ? <img src={custom.emoji} style={{ width: 16, height: 16, flex: "none" }} /> : <span>{custom.emoji}</span>)}
      <span style={{ wordBreak: "break-word", flex: 1, minWidth: 0 }}>{custom.text}</span>
      {editable && <span style={{ opacity: highlighted || open ? 0.9 : 0.45, fontSize: 11, flex: "none" }}>✎</span>}
    </>
  );
  if (!editable) {
    return (
      <div style={{ marginTop: 6, background: "rgba(0,0,0,0.25)", borderRadius: 8, padding: "5px 8px", fontSize: 12, lineHeight: 1.35, display: "flex", gap: 6, alignItems: "center" }}>
        {content}
      </div>
    );
  }
  return (
    <Focusable
      {...props}
      title="Change status"
      onOKActionDescription="Change Status"
      style={{
        marginTop: 6, borderRadius: 8, padding: "5px 8px", fontSize: 12, lineHeight: 1.35,
        display: "flex", gap: 6, alignItems: "center", cursor: "pointer", userSelect: "none",
        background: highlighted ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.25)",
        boxShadow: highlighted ? "0 0 0 2px rgba(255,255,255,0.8)" : "none",
        transition: "background .1s, box-shadow .1s",
      }}
    >
      {content}
    </Focusable>
  );
}

// Discord-style profile, inside the Quick Access Menu.
export function ProfilePanel({ userId, inline }: { userId: string | null; inline?: boolean }) {
  const ui = useUiSettings();
  const deckState = useDeckcordState();
  const [p, setP] = useState<Profile | null>(null);
  const [statusOpen, setStatusOpen] = useState(false);
  const [liveStatus, setLiveStatus] = useState<UserStatus | null>(null);
  const backRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (deckState?.status) setLiveStatus(deckState.status);
  }, [deckState?.status]);

  useEffect(() => {
    let alive = true;
    let t1: ReturnType<typeof setTimeout> | null = null;
    let t2: ReturnType<typeof setTimeout> | null = null;
    setP(null);
    setStatusOpen(false);
    const focusTop = () => {
      if (!alive) return;
      try {
        backRef.current?.parentElement?.querySelector<HTMLElement>("[tabindex], button, .DialogButton")?.focus();
        backRef.current?.scrollIntoView({ block: "start" });
      } catch (_) {}
    };
    call<[string | null], Profile>("get_profile", userId)
      .then((r) => {
        if (!alive) return;
        setP(r);
        t2 = setTimeout(focusTop, 120);
      })
      .catch((e) => alive && setP({ error: String(e) } as any));
    t1 = setTimeout(focusTop, 120);
    return () => {
      alive = false;
      if (t1 !== null) clearTimeout(t1);
      if (t2 !== null) clearTimeout(t2);
    };
  }, [userId]);

  const [c1, c2] = p?.theme ?? ["#2b2d31", "#2b2d31"];
  // The avatar ring matches the darkened background behind it.
  const darken = (hex: string, k: number) => {
    const n = parseInt((hex || "#000000").slice(1), 16);
    const f = (v: number) => Math.round(v * (1 - k)).toString(16).padStart(2, "0");
    return `#${f((n >> 16) & 255)}${f((n >> 8) & 255)}${f(n & 255)}`;
  };
  const ring = p?.theme ? darken(c1, 0.45) : "#2b2d31";
  const back = (
    <PanelSectionRow>
      <DialogButton onClick={closeProfile}>← Back</DialogButton>
    </PanelSectionRow>
  );

  const myStatus: UserStatus | null = p?.me
    ? liveStatus ?? {
        status: p.status,
        custom: p.custom?.text ?? null,
        emoji: p.custom?.emoji
          ? (p.custom.emoji.startsWith("http") ? { url: p.custom.emoji } : { text: p.custom.emoji })
          : null,
      }
    : null;
  const displayStatus = p?.me && myStatus ? myStatus.status : (p?.status ?? "offline");
  const displayCustom = p?.me && myStatus
    ? (myStatus.custom || myStatus.emoji
        ? { text: myStatus.custom ?? "", emoji: myStatus.emoji?.url ?? myStatus.emoji?.text ?? null }
        : null)
    : (p?.custom ?? null);
  const toggleStatus = () => setStatusOpen((o) => !o);
  const handleBack = () => {
    if (statusOpen) setStatusOpen(false);
    else closeProfile();
  };

  return (
    <Focusable
      // B or Escape closes the status editor first if open, otherwise closes the profile.
      onKeyDown={(e: any) => {
        if (e?.key === "Escape") {
          e?.preventDefault?.();
          e?.stopPropagation?.();
          handleBack();
        }
      }}
      onCancelButton={(e: any) => {
        try {
          e?.stopPropagation?.();
        } catch (_) {}
        handleBack();
      }}
      onCancelActionDescription={statusOpen ? "Close Status" : "Back"}
    >
    <Wrap inline={!!inline} title={p?.me ? "Your Profile" : "Profile"}>
      <div ref={backRef} style={{ height: 2 }} />
      {(!p || p.error) && back}
      {!p && <PanelSectionRow><div style={{ fontSize: 12, opacity: 0.7 }}>Loading profile...</div></PanelSectionRow>}
      {p?.error && <PanelSectionRow><div style={{ fontSize: 12, color: "#ff6b6b" }}>Couldn't load the profile: {p.error}</div></PanelSectionRow>}
      {p && !p.error && (
        // The whole profile sits on its theme colours, top to bottom, darkened
        // the way Discord does so the text stays readable.
        <div
          style={{
            borderRadius: 12, overflow: "hidden", padding: "0 12px 10px", margin: "2px 0",
            background: p.theme
              ? `linear-gradient(rgba(0,0,0,0.45), rgba(0,0,0,0.45)), linear-gradient(180deg, ${c1}, ${c2})`
              : "#2b2d31",
          }}
        >
          {/* Card top: banner, avatar with decoration, name, tag and badges */}
          <PanelSectionRow>
            <div style={{ overflow: "hidden", margin: "0 -12px" }}>
              <div style={{ height: 78, background: p.banner ? `center / cover no-repeat url(${p.banner})` : p.banner_color || c1 || "#5865f2" }} />
              <div style={{ position: "relative", height: 34 }}>
                <div style={{ position: "absolute", top: -34, left: 12, width: 68, height: 68 }}>
                  <div style={{ width: 68, height: 68, borderRadius: "50%", border: `4px solid ${ring}`, boxSizing: "border-box", overflow: "hidden", background: "#111" }}>
                    {p.avatar && <img src={p.avatar} style={{ width: "100%", height: "100%", objectFit: "cover" }} />}
                  </div>
                  {p.decoration && <img src={p.decoration} style={{ position: "absolute", inset: -8, width: 84, height: 84, pointerEvents: "none" }} />}
                  <AvatarStatusDot
                    color={STATUS[displayStatus] || STATUS.offline}
                    ring={ring}
                    editable={!!p.me}
                    onToggle={toggleStatus}
                  />
                </div>
              </div>
              <div style={{ padding: "2px 12px 8px", color: "#fff" }}>
                <div style={{ fontSize: 18, fontWeight: 800, wordBreak: "break-word" }}>{p.name}</div>
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, marginTop: 2, fontSize: 12 }}>
                  {p.username && !ui.hideUsernames && <span style={{ opacity: 0.9 }}>{p.username}</span>}
                  {p.pronouns && <span style={{ opacity: 0.7 }}>· {p.pronouns}</span>}
                  {p.tag?.text && (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 4, background: "rgba(0,0,0,0.25)", borderRadius: 6, padding: "1px 6px", fontWeight: 700 }}>
                      {p.tag.badge && <img src={p.tag.badge} style={{ width: 13, height: 13 }} />}
                      {p.tag.text}
                    </span>
                  )}
                </div>
                {displayCustom && (displayCustom.text || displayCustom.emoji) && (
                  <CustomStatusBubble
                    custom={displayCustom}
                    editable={!!p.me}
                    open={statusOpen}
                    onToggle={toggleStatus}
                  />
                )}
              </div>
            </div>
          </PanelSectionRow>
          {p.me && (
            <StatusPanel
              status={myStatus}
              open={statusOpen}
              onOpenChange={setStatusOpen}
              onChanged={(now) => now && setLiveStatus(now)}
              jumpOnSave={false}
            />
          )}
          {/* Badges: hover, focus, or click one to read it */}
          {!!p.badges.length && (
            <PanelSectionRow>
              <BadgeStrip badges={p.badges} />
            </PanelSectionRow>
          )}
          {p.playing.map((a, i) => (
            <Block key={`a${i}`}>
              <div style={head}>Activity</div>
              <div style={{ fontSize: 13 }}>
                {PLAYING[a.type] ?? "Playing"} <b>{a.name}</b>
                {a.details && <div style={{ opacity: 0.7, fontSize: 12 }}>{a.details}</div>}
                {a.state && <div style={{ opacity: 0.7, fontSize: 12 }}>{a.state}</div>}
              </div>
            </Block>
          ))}
          {/* Bio in paragraphs, each a stop, so a long one scrolls */}
          {p.bio &&
            p.bio.split(/\n{2,}/).map((para, i) => (
              <Block key={`b${i}`}>
                {i === 0 && <div style={head}>Bio</div>}
                <div style={{ fontSize: 13, lineHeight: 1.45, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{para}</div>
              </Block>
            ))}
          {p.member_since && (
            <Block>
              <div style={head}>Member Since</div>
              <div style={{ fontSize: 13 }}>{p.member_since}</div>
              {!p.me && (p.mutual_friends || p.mutual_servers) ? (
                <div style={{ fontSize: 12, opacity: 0.7, marginTop: 4 }}>
                  {[p.mutual_friends ? `${p.mutual_friends} mutual friend${p.mutual_friends > 1 ? "s" : ""}` : "",
                    p.mutual_servers ? `${p.mutual_servers} mutual server${p.mutual_servers > 1 ? "s" : ""}` : ""].filter(Boolean).join(" · ")}
                </div>
              ) : null}
            </Block>
          )}
          {p.connections.map((c, i) => (
            <Block key={`c${i}`}>
              {i === 0 && <div style={head}>Connections</div>}
              <div style={{ fontSize: 13 }}>
                <span style={{ opacity: 0.7 }}>{c.label}</span> · <b>{c.name}</b> {c.verified ? "✔" : ""}
              </div>
            </Block>
          ))}
          {typeof p.note === "string" && p.note && (
            <Block>
              <div style={head}>Note (only visible to you)</div>
              <div style={{ fontSize: 13, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{p.note}</div>
            </Block>
          )}
          {back}
        </div>
      )}
    </Wrap>
    </Focusable>
  );
}
