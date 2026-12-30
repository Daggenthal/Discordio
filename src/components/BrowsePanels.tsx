import { call, toaster } from "@decky/api";
import { ButtonItem, DialogButton, Focusable, PanelSection, PanelSectionRow, TextField, ToggleField } from "@decky/ui";
import { FaComment, FaPhone } from "react-icons/fa";
import { openChannelConversation, openConversationWith, openSavedConversation } from "./MessagesPanel";
import { closeConversation, isFavoriteOpen, useActiveConversation } from "../lib/conversationNav";
import { useEffect, useRef, useState } from "react";
import { ColorButton } from "./ColorButton";
import { Avatar, MemberRow, Member } from "./VoiceChatViews";
import { fire, remember, restored } from "../lib/events";
import { watchInOverlay, watchStream } from "../lib/watch";
import { Favorite, isFavorite, toggleFavorite, useFavorites } from "../lib/favorites";
import { FaEye, FaSignInAlt, FaStar } from "react-icons/fa";
import { FriendRequests } from "./FriendRequests";
import { personAlias, serverAlias, voiceChannelAlias } from "../lib/privacyNames";
import { useUiSettings } from "../lib/settings";
import { openProfile, useProfileTarget } from "../lib/profile";
import { ProfilePanel } from "./ProfileView";
import { FaUser } from "react-icons/fa";
import { ActionRow, MutedIcon, UnreadBadge, markRead, setPopupMute } from "./Unread";
import { rightClickProps, useInteractive } from "../lib/pointer";

type Guild = { id: string; name: string; icon: string | null; unread?: boolean; mentions?: number; muted?: boolean };
type TextChannel = { id: string; name: string; unread?: boolean; mentions?: number; muted?: boolean };

// What's muted for popups in Discordio (Settings > message popups).
function usePopupMutes() {
  const [m, setM] = useState<{ guilds: Record<string, string>; channels: Record<string, string> }>({ guilds: {}, channels: {} });
  const reload = () =>
    call<[], any>("get_message_settings")
      .then((s) => setM({ guilds: s?.muted_guilds || {}, channels: s?.muted_channels || {} }))
      .catch(() => {});
  useEffect(() => {
    reload();
  }, []);
  return { ...m, reload };
}
type VoiceChannel = { id: string; name: string; members: Member[] };
type FriendVoice = { channel_id: string; channel_name: string; guild_name: string; streaming: boolean; mine: boolean } | null;
type Friend = { id: string; name: string; avatar: string | null; status: string; voice?: FriendVoice };

const KEY_GUILD = "DISCORDIO_LAST_GUILD";

type Result<T> = { data: T | null; error: string | null };

const query = async <T,>(what: string, arg?: string): Promise<Result<T>> => {
  try {
    const res: any = await call("discord_query", what, arg ?? null);
    if (res && res.error) return { data: null, error: String(res.error) };
    return { data: res as T, error: null };
  } catch (e) {
    return { data: null, error: String(e) };
  }
};

const report = (res: any, ok: string) => {
  toaster.toast({ title: "Discordio", body: res && res.error ? res.error : ok });
};

const Hint = ({ children, error }: { children: any; error?: boolean }) => (
  <PanelSectionRow>
    <div style={{ fontSize: "12px", opacity: error ? 1 : 0.7, color: error ? "#ff6b6b" : undefined, wordBreak: "break-word" }}>
      {children}
    </div>
  </PanelSectionRow>
);

// Voice channels of one server, with who's in each and a Join button.
function TextChannels({ guildId, guildName }: { guildId: string; guildName: string }) {
  const [, setFavTick] = useState(0);
  const [open, setOpen] = useState(false);
  const [channels, setChannels] = useState<TextChannel[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionsFor, setActionsFor] = useState<string | null>(null);
  const mutes = usePopupMutes();
  const load = (isAlive: () => boolean = () => true) =>
    query<TextChannel[]>("text_channels", guildId).then(({ data, error }) => {
      if (!isAlive()) return;
      setError(error);
      if (Array.isArray(data)) setChannels(data);
    });
  useEffect(() => {
    if (!open) return;
    let alive = true;
    load(() => alive);
    const t = setInterval(() => load(() => alive), 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [open, guildId]);
  return (
    <>
      <PanelSectionRow>
        <ButtonItem layout="below" onClick={() => setOpen(!open)}>
          {open ? "▾ Text Channels" : "▸ Text Channels"}
        </ButtonItem>
      </PanelSectionRow>
      {open && error && <Hint error>{error}</Hint>}
      {open && !error && !channels && <Hint>Loading text channels...</Hint>}
      {open && channels && channels.length === 0 && <Hint>No text channels you can read here</Hint>}
      {open &&
        channels?.map((c) => (
          <div key={c.id}>
          <PanelSectionRow>
            <Focusable
              onOptionsButton={() => setActionsFor(actionsFor === c.id ? null : c.id)}
              onOptionsActionDescription="More"
              {...rightClickProps(() => setActionsFor(actionsFor === c.id ? null : c.id))}
            >
            <ButtonItem
              layout="inline"
              label={
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: c.unread && !c.muted ? 700 : 400, opacity: c.muted ? 0.6 : 1 }}>
                  {isFavorite(c.id) ? "★ " : ""}# {c.name}
                  <UnreadBadge unread={c.unread} mentions={c.mentions} muted={c.muted} />
                  {(c.muted || mutes.channels[c.id]) && <MutedIcon />}
                </span>
              }
              onClick={() => {
                fire("collapse:Servers");
                openChannelConversation({ id: c.id, name: c.name, guild: guildName });
              }}
            >
              Open
            </ButtonItem>
            </Focusable>
          </PanelSectionRow>
          {actionsFor === c.id && (
            <ActionRow
              actions={[
                {
                  label: isFavorite(c.id) ? "Unfavorite" : "★ Favorite",
                  onClick: () => {
                    const on = toggleFavorite({ id: c.id, name: c.name, guild: guildName, kind: "text" });
                    toaster.toast({ title: "Discordio", body: on ? `★ #${c.name} added to Favorites` : `#${c.name} removed from Favorites` });
                    setActionsFor(null);
                    setFavTick((n) => n + 1);
                  },
                },
                { label: "Mark as Read", onClick: async () => { await markRead([c.id], undefined, `#${c.name}`); setActionsFor(null); load(); } },
                {
                  label: mutes.channels[c.id] ? "Unmute Popups" : "Mute Popups",
                  onClick: async () => {
                    await setPopupMute("channel", c.id, `#${c.name}`, !mutes.channels[c.id]);
                    setActionsFor(null);
                    mutes.reload();
                  },
                },
              ]}
            />
          )}
          </div>
        ))}
    </>
  );
}

function GuildChannels({ guildId, guildName }: { guildId: string; guildName: string }) {
  const [, setFavTick] = useState(0);
  const [channels, setChannels] = useState<VoiceChannel[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      query<VoiceChannel[]>("voice_channels", guildId).then(({ data, error }) => {
        if (!alive) return;
        setError(error);
        if (Array.isArray(data)) {
          setChannels(data.map((ch) => ({ ...ch, members: Array.isArray(ch.members) ? ch.members : [] })));
        }
      });
    load();
    const t = setInterval(load, 3000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [guildId]);

  if (error) return <Hint error>{error}</Hint>;
  if (!channels) return <Hint>Loading voice channels...</Hint>;

  return (
    <>
      {!channels.length && <Hint>No voice channels you can see here</Hint>}
      {channels.map((ch) => (
        <PanelSectionRow key={ch.id}>
          <Focusable
            onOptionsButton={() => {
              const on = toggleFavorite({ id: ch.id, name: ch.name, guild: guildName, kind: "voice" });
              toaster.toast({ title: "Discordio", body: on ? `★ ${ch.name} added to Favorites` : `${ch.name} removed from Favorites` });
              setFavTick((n) => n + 1);
            }}
            onOptionsActionDescription={isFavorite(ch.id) ? "Unfavorite" : "Favorite"}
            {...rightClickProps(() => {
              const on = toggleFavorite({ id: ch.id, name: ch.name, guild: guildName, kind: "voice" });
              toaster.toast({ title: "Discordio", body: on ? `★ ${ch.name} added to Favorites` : `${ch.name} removed from Favorites` });
              setFavTick((n) => n + 1);
            })}
          >
          <ButtonItem
            layout="inline"
            label={`${isFavorite(ch.id) ? "★ " : ""}🔊 ${ch.name}`}
            description={ch.members.length ? `${ch.members.length} in channel` : "Empty"}
            onClick={async () => {
              const res: any = await call("join_voice", ch.id);
              report(res, `Joining ${ch.name}`);
              if (!res?.error) fire("collapse:Servers");
            }}
          >
            Join
          </ButtonItem>
          </Focusable>
          {ch.members.length > 0 && (
            <div style={{ paddingLeft: "8px", paddingBottom: "3px" }}>
              {ch.members.map((m) => (
                <MemberRow key={m.id} m={m} />
              ))}
            </div>
          )}
        </PanelSectionRow>
      ))}
      <TextChannels guildId={guildId} guildName={guildName} />
    </>
  );
}

export function ServersPanel() {
  const [guilds, setGuilds] = useState<Guild[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(() => {
    try {
      return localStorage.getItem(KEY_GUILD);
    } catch (_) {
      return null;
    }
  });

  const [actionsFor, setActionsFor] = useState<string | null>(null);
  const mutes = usePopupMutes();
  const load = () =>
    query<Guild[]>("guilds").then(({ data, error }) => {
      setError(error);
      if (Array.isArray(data)) setGuilds(data);
    });

  useEffect(() => {
    load();
    const t = setInterval(load, 8000); // unread markers stay current
    return () => clearInterval(t);
  }, []);

  if (error) {
    return (
      <>
        <Hint error>{error}</Hint>
        <PanelSectionRow>
          <ButtonItem layout="below" onClick={load}>Try again</ButtonItem>
        </PanelSectionRow>
      </>
    );
  }
  if (!guilds) return <Hint>Loading servers...</Hint>;
  if (!guilds.length) return <Hint>You're not in any servers</Hint>;

  return (
    <>
      {guilds.map((g) => (
        <div key={g.id}>
          <PanelSectionRow>
            <Focusable
              onOptionsButton={() => setActionsFor(actionsFor === g.id ? null : g.id)}
              onOptionsActionDescription="More"
              {...rightClickProps(() => setActionsFor(actionsFor === g.id ? null : g.id))}
            >
            <ButtonItem
              layout="inline"
              label={
                <span style={{ display: "inline-flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
                  <Avatar src={g.icon} size={28} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: g.unread && !g.muted ? 700 : 400 }}>
                    {g.name}
                  </span>
                  <UnreadBadge unread={g.unread} mentions={g.mentions} muted={g.muted} />
                  {(g.muted || mutes.guilds[g.id]) && <MutedIcon />}
                </span>
              }
              onClick={() => {
                const next = open === g.id ? null : g.id;
                setOpen(next);
                try {
                  if (next) localStorage.setItem(KEY_GUILD, next);
                  else localStorage.removeItem(KEY_GUILD);
                } catch (_) {}
              }}
            >
              {open === g.id ? "Hide" : "Open"}
            </ButtonItem>
            </Focusable>
          </PanelSectionRow>
          {actionsFor === g.id && (
            <ActionRow
              actions={[
                { label: "Mark Server as Read", onClick: async () => { await markRead([], g.id, g.name); setActionsFor(null); load(); } },
                {
                  label: mutes.guilds[g.id] ? "Unmute Popups" : "Mute Popups",
                  onClick: async () => {
                    await setPopupMute("guild", g.id, g.name, !mutes.guilds[g.id]);
                    setActionsFor(null);
                    mutes.reload();
                  },
                },
              ]}
            />
          )}
          {open === g.id && <GuildChannels guildId={g.id} guildName={g.name} />}
        </div>
      ))}
    </>
  );
}

const STATUS_COLOR: Record<string, string> = {
  online: "#23a55a",
  idle: "#f0b232",
  dnd: "#f23f43",
  offline: "#80848e",
};

const PAGE = 25;

export function FriendsPanel() {
  const profileT = useProfileTarget();
  // The list as it was loaded last, so coming back from a profile shows it
  // (and the friend you were on) right away.
  const [friends, setFriendsRaw] = useState<Friend[] | null>(() => restored<Friend[]>("friends-list") ?? null);
  const setFriends = (v: Friend[]) => {
    remember("friends-list", v);
    setFriendsRaw(v);
  };
  const [showOffline, setShowOfflineRaw] = useState<boolean>(() => restored<boolean>("friends-offline") ?? false);
  const setShowOffline = (v: boolean) => {
    remember("friends-offline", v);
    setShowOfflineRaw(v);
  };
  const [openId, setOpenIdRaw] = useState<string | null>(() => restored<string | null>("friend") ?? null);
  const setOpenId = (v: string | null) => {
    remember("friend", v);
    setOpenIdRaw(v);
  };
  const [search, setSearchRaw] = useState<string>(() => restored<string>("friends-search") ?? "");
  const setSearch = (v: string) => {
    remember("friends-search", v);
    setSearchRaw(v);
  };
  const [shown, setShownRaw] = useState<number>(() => restored<number>("friends-shown") ?? PAGE);
  const setShown = (v: number) => {
    remember("friends-shown", v);
    setShownRaw(v);
  };

  useEffect(() => {
    let alive = true;
    const load = () =>
      query<Friend[]>("friends").then(({ data }) => alive && Array.isArray(data) && setFriends(data));
    load();
    const t = setInterval(load, 10000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);
  const firstFilter = useRef(true);
  useEffect(() => {
    if (firstFilter.current) {
      firstFilter.current = false;
      return;
    }
    setShown(PAGE);
  }, [search, showOffline]);

  if (!friends) {
    return (
      <PanelSectionRow>
        <div style={{ fontSize: "12px", opacity: 0.7 }}>Loading friends...</div>
      </PanelSectionRow>
    );
  }

  const q = search.trim().toLowerCase();
  // A friend's profile shows here, in place of the list; Back returns to it.
  if (profileT?.where === "friends") return <ProfilePanel userId={profileT.userId} inline />;
  // Searching looks through everyone, offline included.
  const matching = friends.filter((f) => (q ? f.name.toLowerCase().includes(q) : showOffline || f.status !== "offline"));
  const list = matching.slice(0, shown);
  const online = friends.filter((f) => f.status !== "offline").length;

  return (
    <>
      <PanelSectionRow>
        <div style={{ fontSize: 12, opacity: 0.7 }}>
          {online} online · {friends.length} friends
        </div>
      </PanelSectionRow>
      <FriendRequests />
      <PanelSectionRow>
        {/* Selecting the field with A opens Steam's keyboard. */}
        <TextField label="Find a friend" value={search} onChange={(e) => setSearch(e.target.value)} />
      </PanelSectionRow>
      {!q && (
        <PanelSectionRow>
          <ToggleField label="Show Offline Friends" checked={showOffline} onChange={setShowOffline} />
        </PanelSectionRow>
      )}
      {list.length === 0 && (
        <PanelSectionRow>
          <div style={{ fontSize: "12px", opacity: 0.7 }}>{q ? `Nobody matching "${search}"` : "Nobody online right now"}</div>
        </PanelSectionRow>
      )}
      {/* Its own scrolling area, so a long list doesn't push everything else
          down; moving through it with the controller scrolls it. */}
      <div style={{ maxHeight: 360, overflowY: "auto", overflowX: "hidden" }}>
        <Focusable>
          {list.map((f) => (
            <FriendRow key={f.id} f={f} open={openId === f.id} onToggle={() => setOpenId(openId === f.id ? null : f.id)} />
          ))}
          {matching.length > list.length && (
            <PanelSectionRow>
              <ButtonItem layout="below" onClick={() => setShown(shown + PAGE)}>
                Show more ({matching.length - list.length} more)
              </ButtonItem>
            </PanelSectionRow>
          )}
        </Focusable>
      </div>
    </>
  );
}

const callFriend = async (f: Friend) => {
  const res: any = await call("call_friend", f.id);
  report(res, `Calling ${f.name}`);
  if (!res?.error) fire("collapse:Friends");
};
const messageFriend = (f: Friend) => {
  fire("collapse:Friends");
  openConversationWith(f);
};

// A friend: A / click shows Call / Message, X calls, Options / right-click opens your messages.
function FriendRow({ f, open, onToggle }: { f: Friend; open: boolean; onToggle: () => void }) {
  const { highlighted, props } = useInteractive(onToggle, { onContext: () => messageFriend(f) });
  const [, setFavTick] = useState(0);
  const favKey = `dm-user:${f.id}`;
  const pinned = isFavorite(favKey);
  return (
    <>
      {/* A plain row with a line under it (no grey button); lights up when selected or hovered. */}
      <Focusable
        data-dio-key={`friend-row:${f.id}`}
        {...props}
        onOKActionDescription={open ? "Close" : "Options"}
        onOptionsButton={() => messageFriend(f)}
        onOptionsActionDescription="Message"
        onSecondaryButton={() => callFriend(f)}
        onSecondaryActionDescription="Call"
        style={{
          padding: "6px 6px", borderRadius: 6, cursor: "pointer", userSelect: "none",
          borderBottom: "1px solid rgba(255,255,255,0.12)",
          background: highlighted ? "rgba(255,255,255,0.14)" : "transparent",
          boxShadow: highlighted ? "inset 0 0 0 2px rgba(255,255,255,0.75)" : "none",
        }}
      >
        <span style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0, textAlign: "left", width: "100%" }}>
              <span style={{ position: "relative", display: "inline-block", flex: "none" }}>
                <Avatar src={f.avatar} size={26} />
                <span
                  style={{
                    position: "absolute", right: -1, bottom: -1, width: 9, height: 9, borderRadius: "50%",
                    background: STATUS_COLOR[f.status] || STATUS_COLOR.offline, border: "2px solid #23262e",
                  }}
                />
              </span>
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: "block", fontSize: 13.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{f.name}</span>
                {f.voice && (
                  <span style={{ display: "block", fontSize: 11, opacity: 0.75, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    🔊 {f.voice.channel_name} · {f.voice.guild_name}
                    {f.voice.streaming && <span style={{ color: "#ed4245", fontWeight: 700 }}> · LIVE</span>}
                  </span>
                )}
              </span>
              <span style={{ opacity: 0.5, fontSize: 14 }}>{open ? "▾" : "▸"}</span>
            </span>
      </Focusable>
      {open && (
        <div style={{ padding: "4px 2px 6px" }}>
          <Focusable style={{ display: "flex", gap: "5px" }}>
            <ColorButton color="#23a55a" style={{ padding: "6px 4px", minHeight: 34, fontSize: 12.5 }} onClick={() => callFriend(f)}>
              <FaPhone /> Call
            </ColorButton>
            <DialogButton
              style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", justifyContent: "center", gap: 5, padding: "6px 4px", minHeight: 34, height: "auto", fontSize: 12.5 }}
              onClick={() => messageFriend(f)}
            >
              <FaComment /> Message
            </DialogButton>
            <div data-dio-key={`friend:${f.id}`} style={{ flex: 1, minWidth: 0, display: "flex" }}>
              <DialogButton
                style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", justifyContent: "center", gap: 5, padding: "6px 4px", minHeight: 34, height: "auto", fontSize: 12.5 }}
                onClick={() => openProfile(f.id, `friend:${f.id}`, "friends")}
              >
                <FaUser /> Profile
              </DialogButton>
            </div>
            <DialogButton
              style={{ flex: "none", minWidth: 36, width: 36, minHeight: 34, height: "auto", display: "flex", alignItems: "center", justifyContent: "center", padding: "6px 4px" }}
              onClick={() => {
                const on = toggleFavorite({ id: favKey, userId: f.id, name: f.name, avatar: f.avatar, kind: "dm" });
                toaster.toast({ title: "Discordio", body: on ? `★ ${f.name} added to Favorites` : `${f.name} removed from Favorites` });
                setFavTick((n) => n + 1);
              }}
            >
              <FaStar color={pinned ? "#f0b232" : undefined} style={{ opacity: pinned ? 1 : 0.45 }} />
            </DialogButton>
          </Focusable>
        </div>
      )}
      {open && f.voice && !f.voice.mine && (
        <div style={{ padding: "0 2px 6px" }}>
          <Focusable style={{ display: "flex", gap: "5px" }}>
            <DialogButton
              style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", justifyContent: "center", gap: 5, padding: "6px 4px", minHeight: 34, height: "auto", fontSize: 12.5 }}
              onClick={async () => {
                const res: any = await call("join_voice", f.voice!.channel_id);
                report(res, `Joining ${f.voice!.channel_name}`);
                if (!res?.error) fire("collapse:Friends");
              }}
            >
              <FaSignInAlt /> Join Call
            </DialogButton>
            {f.voice.streaming && (
              <DialogButton
                style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", justifyContent: "center", gap: 5, padding: "6px 4px", minHeight: 34, height: "auto", fontSize: 12.5 }}
                onClick={() => watchStream(f.id, f.name)}
              >
                <FaEye /> Watch
              </DialogButton>
            )}
            {f.voice.streaming && (
              <DialogButton
                style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", justifyContent: "center", gap: 5, padding: "6px 4px", minHeight: 34, height: "auto", fontSize: 12.5 }}
                onClick={() => watchInOverlay(f.id, f.name)}
              >
                <FaEye /> Overlay
              </DialogButton>
            )}
          </Focusable>
        </div>
      )}
    </>
  );
}


function FavoriteRow({
  label,
  guild,
  actionLabel,
  active,
  disabled,
  onActivate,
  onUnfavorite,
}: {
  label: string;
  guild?: string;
  actionLabel: string;
  active: boolean;
  disabled: boolean;
  onActivate: () => void;
  onUnfavorite: () => void;
}) {
  const { highlighted, props } = useInteractive(disabled ? undefined : onActivate, { onContext: onUnfavorite });
  return (
    <Focusable
      {...props}
      onOKActionDescription={actionLabel}
      onOptionsButton={onUnfavorite}
      onOptionsActionDescription="Unfavorite"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        width: "100%",
        boxSizing: "border-box",
        padding: "6px 8px",
        borderRadius: 6,
        cursor: disabled ? "default" : "pointer",
        userSelect: "none",
        opacity: disabled ? 0.6 : 1,
        background: highlighted ? "rgba(255,255,255,0.14)" : "rgba(255,255,255,0.04)",
        boxShadow: highlighted ? "inset 0 0 0 2px rgba(255,255,255,0.75)" : "none",
      }}
    >
      <FaStar color="#f0b232" style={{ flexShrink: 0, fontSize: 12 }} />
      <span style={{ flex: 1, minWidth: 0, fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {label}
        {guild && <span style={{ opacity: 0.6, fontSize: 11 }}> · {guild}</span>}
      </span>
      <span
        style={{
          flex: "none",
          padding: "3px 10px",
          borderRadius: 6,
          fontSize: 11.5,
          fontWeight: 600,
          lineHeight: 1.25,
          background: active ? "rgba(88,101,242,0.45)" : "rgba(255,255,255,0.12)",
          border: active ? "1px solid #5865f2" : "1px solid rgba(255,255,255,0.12)",
          color: "#fff",
        }}
      >
        {actionLabel}
      </span>
    </Focusable>
  );
}

// Favorite voice channels, text channels, and DMs pinned at the top for
// one-press access. Press Options on any item here to unpin it.
export function FavoritesPanel() {
  const ui = useUiSettings();
  const favs = useFavorites();
  const activeConv = useActiveConversation();
  const [openingId, setOpeningId] = useState<string | null>(null);
  if (!favs.length) return null;
  return (
    <PanelSection title="Favorites">
      {favs.map((f: Favorite) => {
        const kind = f.kind ?? "voice";
        const isOpen = isFavoriteOpen(f, activeConv);
        const displayName =
          kind === "voice"
            ? ui.hideUsernames ? voiceChannelAlias(f.name) : f.name
            : kind === "dm"
              ? ui.hideUsernames ? personAlias(f.name) : f.name
              : f.name.startsWith("#") ? f.name : `#${f.name}`;
        const displayGuild = f.guild ? (ui.hideUsernames ? serverAlias(f.guild) : f.guild) : "";
        const prefix = kind === "voice" ? "🔊 " : kind === "dm" ? "💬 " : "";
        const actionLabel = kind === "voice" ? "Join" : isOpen ? "Close" : openingId === f.id ? "..." : "Open";
        return (
          <PanelSectionRow key={f.id}>
            <FavoriteRow
              label={`${prefix}${displayName}`}
              guild={displayGuild || undefined}
              actionLabel={actionLabel}
              active={isOpen}
              disabled={openingId === f.id}
              onUnfavorite={() => toggleFavorite(f)}
              onActivate={async () => {
                if (kind === "voice") {
                  const res: any = await call("join_voice", f.id);
                  report(res, `Joining ${displayName}`);
                } else if (isOpen) {
                  closeConversation();
                } else if (kind === "dm") {
                  if (f.userId) {
                    setOpeningId(f.id);
                    try {
                      await openConversationWith({ id: f.userId, name: displayName, avatar: f.avatar ?? null });
                    } finally {
                      setOpeningId((cur) => (cur === f.id ? null : cur));
                    }
                  } else {
                    openSavedConversation({ channel_id: f.id, label: displayName, is_dm: true, avatar: f.avatar ?? null });
                  }
                } else {
                  openChannelConversation({ id: f.id, name: f.name.replace(/^#/, ""), guild: f.guild });
                }
              }}
            />
          </PanelSectionRow>
        );
      })}
    </PanelSection>
  );
}
