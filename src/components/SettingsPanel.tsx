import { call } from "@decky/api";
import { Focusable, PanelSectionRow, ToggleField } from "@decky/ui";
import { useEffect, useState } from "react";
import { fire, on, setSectionState } from "../lib/events";
import { useInteractive } from "../lib/pointer";
import { setUiSetting, useUiSettings } from "../lib/settings";
import { AccountPanel } from "./AccountPanel";
import { AudioCheckPanel } from "./AudioCheckPanel";
import { AudioDevicesPanel } from "./AudioDevicesPanel";
import { StreamQualityPanel } from "./GoLivePanel";
import { MessageSettingsPanel } from "./MessagesPanel";
import { MicProcessingPanel } from "./MicProcessingPanel";
import { OverlayPanel } from "./OverlayPanel";
import { SafeSection } from "./SafeSection";
import { UpdatePanel } from "./UpdatePanel";
import { DeafenButton } from "./buttons/DeafenButton";
import { MuteButton } from "./buttons/MuteButton";
import { CallShortcutsPanel, ExtraShortcutsPanel, MessageShortcutPanel, PushToTalkButton } from "./buttons/PushToTalk";

const SubDivider = () => (
  <PanelSectionRow>
    <div style={{ height: 1, background: "rgba(255,255,255,0.08)", margin: "4px 0" }} />
  </PanelSectionRow>
);

function SettingsGroup({
  title,
  subtitle,
  open,
  onToggle,
  first,
  children,
}: {
  title: string;
  subtitle: string;
  open: boolean;
  onToggle: () => void;
  first?: boolean;
  children: any;
}) {
  const { highlighted, props } = useInteractive(onToggle);
  return (
    <>
      <PanelSectionRow>
        <div
          style={{
            borderTop: first ? "none" : "1px solid rgba(255,255,255,0.08)",
            paddingTop: first ? 0 : 4,
            marginTop: first ? 0 : 2,
          }}
        >
          <Focusable
            {...props}
            onOKActionDescription={open ? "Collapse" : "Open"}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "7px 10px",
              margin: "0 -10px",
              borderRadius: 8,
              cursor: "pointer",
              userSelect: "none",
              color: "#fff",
              background: highlighted ? "rgba(255,255,255,0.14)" : open ? "rgba(88,101,242,0.16)" : "transparent",
              boxShadow: highlighted
                ? "inset 0 0 0 2px rgba(255,255,255,0.75)"
                : open
                ? "inset 3px 0 0 #5865f2"
                : "none",
              transition: "background .1s, box-shadow .1s",
            }}
          >
            <span style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 700, fontSize: 13, lineHeight: 1.25 }}>{title}</div>
              {!open && (
                <div
                  style={{
                    fontSize: 11,
                    opacity: 0.62,
                    marginTop: 2,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {subtitle}
                </div>
              )}
            </span>
            <span style={{ opacity: open ? 0.9 : 0.55, fontSize: 14, flex: "none" }}>{open ? "▾" : "▸"}</span>
          </Focusable>
        </div>
      </PanelSectionRow>
      {open && (
        <div
          style={{
            margin: "2px -4px 4px -2px",
            padding: "2px 4px 4px 8px",
            borderLeft: "2px solid rgba(88,101,242,0.65)",
            background: "rgba(255,255,255,0.03)",
            borderRadius: "0 8px 8px 0",
          }}
        >
          {children}
        </div>
      )}
    </>
  );
}

// Unified Settings panel: single-open accordion of cleanly separated categories
// (including Audio & Voice and Controller Shortcuts) so nothing crowds the menu.
export function SettingsPanel({ ready }: { ready: boolean }) {
  const ui = useUiSettings();
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  useEffect(() => on("collapse-all", () => setOpenGroup(null)), []);

  const toggle = (key: string) => setOpenGroup((cur) => (cur === key ? null : key));

  return (
    <>
      <SettingsGroup
        first
        title="General & Privacy"
        subtitle="Auto-open lists, badges & Streamer Mode"
        open={openGroup === "general"}
        onToggle={() => toggle("general")}
      >
        <PanelSectionRow>
          <ToggleField
            label="Auto-open Servers"
            description="Show the server list expanded when you first open Discordio"
            checked={ui.autoOpenServers}
            onChange={(v) => {
              setUiSetting("autoOpenServers", v);
              setSectionState("Servers", v);
              fire(v ? "expand:Servers" : "collapse:Servers");
            }}
          />
        </PanelSectionRow>
        <PanelSectionRow>
          <ToggleField
            label="Auto-open Friends"
            description="Show the friends list expanded when you first open Discordio"
            checked={ui.autoOpenFriends}
            onChange={(v) => {
              setUiSetting("autoOpenFriends", v);
              setSectionState("Friends", v);
              fire(v ? "expand:Friends" : "collapse:Friends");
            }}
          />
        </PanelSectionRow>
        <PanelSectionRow>
          <ToggleField
            label="Show Badges"
            description="Your Discord badges under your name"
            checked={ui.showBadges}
            onChange={(v) => setUiSetting("showBadges", v)}
          />
        </PanelSectionRow>
        <SubDivider />
        <PanelSectionRow>
          <ToggleField
            label="Streamer Mode"
            description="Randomizes your friends' names, server names, and voice channel names as well, to keep information hidden if streaming"
            checked={ui.hideUsernames}
            onChange={(v) => {
              setUiSetting("hideUsernames", v);
              call("set_hide_names", v).catch(() => {});
            }}
          />
        </PanelSectionRow>
        <PanelSectionRow>
          <ToggleField
            label="Auto Streamer Mode on Go Live"
            description="Automatically turns Streamer Mode on when you start Go Live, and restores it when your stream ends"
            checked={ui.autoStreamerMode}
            onChange={(v) => setUiSetting("autoStreamerMode", v)}
          />
        </PanelSectionRow>
      </SettingsGroup>

      {ready && (
        <SettingsGroup
          title="Audio & Voice"
          subtitle="Mic, speakers, voice processing & sound test"
          open={openGroup === "audio"}
          onToggle={() => toggle("audio")}
        >
          <PanelSectionRow>
            <Focusable style={{ display: "flex", justifyContent: "center", gap: "8px", margin: "2px 0 4px" }}>
              <MuteButton />
              <DeafenButton />
            </Focusable>
          </PanelSectionRow>
          <SafeSection name="Audio devices">
            <AudioDevicesPanel />
          </SafeSection>
          <SubDivider />
          <SafeSection name="Voice processing">
            <MicProcessingPanel />
          </SafeSection>
          <SubDivider />
          <SafeSection name="Audio check">
            <AudioCheckPanel />
          </SafeSection>
        </SettingsGroup>
      )}

      {ready && (
        <SettingsGroup
          title="Controller Shortcuts"
          subtitle="Mic button, calls, messages & quick actions"
          open={openGroup === "shortcuts"}
          onToggle={() => toggle("shortcuts")}
        >
          <SafeSection name="Mic button">
            <PushToTalkButton />
          </SafeSection>
          <SubDivider />
          <SafeSection name="Call shortcuts">
            <CallShortcutsPanel />
          </SafeSection>
          <SubDivider />
          <SafeSection name="Message shortcut">
            <MessageShortcutPanel />
          </SafeSection>
          <SubDivider />
          <SafeSection name="Extra shortcuts">
            <ExtraShortcutsPanel />
          </SafeSection>
        </SettingsGroup>
      )}

      <SettingsGroup
        title="In-Game Overlay"
        subtitle="Position, size, opacity, compact & MangoHud"
        open={openGroup === "overlay"}
        onToggle={() => toggle("overlay")}
      >
        <SafeSection name="Overlay">
          <OverlayPanel />
        </SafeSection>
      </SettingsGroup>

      <SettingsGroup
        title="Messages & Popups"
        subtitle="Popups, chat order, mutes & quick replies"
        open={openGroup === "messages"}
        onToggle={() => toggle("messages")}
      >
        <SafeSection name="Message popups">
          <MessageSettingsPanel />
        </SafeSection>
      </SettingsGroup>

      <SettingsGroup
        title="Stream Quality"
        subtitle="Go Live resolution, FPS, encoder & audio"
        open={openGroup === "stream"}
        onToggle={() => toggle("stream")}
      >
        <SafeSection name="Stream quality">
          <StreamQualityPanel />
        </SafeSection>
      </SettingsGroup>

      <SettingsGroup
        title="Updates"
        subtitle="Release channel & check for new versions"
        open={openGroup === "updates"}
        onToggle={() => toggle("updates")}
      >
        <SafeSection name="Updates">
          <UpdatePanel />
        </SafeSection>
      </SettingsGroup>

      <SettingsGroup
        title="Account"
        subtitle="Current account, switching & logout"
        open={openGroup === "account"}
        onToggle={() => toggle("account")}
      >
        <SafeSection name="Account">
          <AccountPanel showHeading={false} />
        </SafeSection>
      </SettingsGroup>
    </>
  );
}
