import { addEventListener, call, removeEventListener, toaster } from "@decky/api";
import { ButtonItem, DialogButton, Focusable, PanelSectionRow, TextField, ToggleField } from "@decky/ui";
import { useEffect, useRef, useState } from "react";
import { FaPhone } from "react-icons/fa";
import { fire, on, remember, restored as restoredState } from "../lib/events";
import { Shot, ShotGrid } from "./UploadScreenshot";
import { Emoji, EmojiPicker } from "./EmojiPicker";
import { GifPicker } from "./GifPicker";
import { openViewer, takeRestore } from "../lib/viewer";
import { ActionRow, MutedIcon, UnreadBadge, markRead, setPopupMute } from "./Unread";
import { ColorButton } from "./ColorButton";
import { Avatar } from "./VoiceChatViews";
import { ChoiceSlider } from "./ChoiceSlider";
import { isFavorite, toggleFavorite } from "../lib/favorites";
import { DEFAULT_QUICK_REPLIES, setUiSetting, useUiSettings } from "../lib/settings";
import { clearMouseFocus, rightClickProps, useInteractive } from "../lib/pointer";
import {
  hasPendingConversation,
  openChannelConversation,
  openConversationWith,
  openSavedConversation,
  setActiveConversation,
  takePendingConversation,
} from "../lib/conversationNav";

export { openChannelConversation, openConversationWith, openSavedConversation };

type Conversation = {
  channel_id: string;
  label: string;
  is_dm: boolean;
  avatar: string | null;
  unread: number;
  userId?: string | null;
  mentions?: number;
  muted?: boolean; // muted in Discord
  popups_muted?: boolean; // muted for popups in Discordio
  last?: { author: string; text: string; time: number };
};
type Media = { kind: "image" | "gif" | "gifv" | "video" | "sticker" | "file"; url?: string; poster?: string; name?: string; title?: string; width?: number; height?: number };
type Reaction = { emoji: string | null; name: string; id: string | null; url: string | null; count: number; me: boolean };
type Message = {
  id: string;
  author: { id: string; name: string; avatar: string | null };
  text: string;
  time: number;
  mine: boolean;
  media?: Media[];
  reactions?: Reaction[];
  replyTo?: { id: string; name: string | null; text: string } | null;
  edited?: boolean;
};
type History = { channel_id: string; label: string; messages: Message[]; error?: string; typing?: string[] };
type FocusRequest = { messageId?: string | null; focusReply?: boolean; nonce: number };

const small = { fontSize: "12px", lineHeight: "16px", wordBreak: "break-word" as const };
const ago = (t: number) => {
  const s = Math.max(0, Date.now() / 1000 - t);
  return s < 60 ? "now" : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h`;
};

// DMs and mentions that came in: open one to read and reply.
export function MessagesPanel() {
  const [convs, setConvs] = useState<Conversation[] | null>(null);
  // Back from the full-screen viewer, or jumped straight here from a notification.
  const [initial] = useState(() => {
    const pending = takePendingConversation();
    if (pending) {
      return {
        conv: pending as Conversation,
        focus:
          pending.focusReply || pending.focusMessageId
            ? { messageId: pending.focusMessageId, focusReply: !!pending.focusReply, nonce: pending.focusNonce ?? 1 }
            : null,
      };
    }
    const back = restoredState<Conversation | null>("conversation");
    if (back) return { conv: back, focus: null as FocusRequest | null };
    const restored = takeRestore();
    if (restored) {
      return {
        conv: restored.conv as Conversation,
        focus: restored.messageId ? { messageId: restored.messageId, focusReply: false, nonce: 1 } : null,
      };
    }
    return { conv: null as Conversation | null, focus: null as FocusRequest | null };
  });
  const [open, setOpenRaw] = useState<Conversation | null>(initial.conv);
  const [focusReq, setFocusReq] = useState<FocusRequest | null>(initial.focus);
  const setOpen = (c: Conversation | null) => {
    remember("conversation", c);
    setOpenRaw(c);
  };
  useEffect(() => {
    remember("conversation", open);
    setActiveConversation(open ? { channel_id: open.channel_id, userId: open.userId ?? null } : null);
  }, [open]);
  useEffect(
    () => () => {
      if (!hasPendingConversation()) setActiveConversation(null);
    },
    []
  );
  useEffect(
    () =>
      on("open-conversation", () => {
        const next = takePendingConversation();
        if (next) {
          setOpen(next);
          setFocusReq(
            next.focusReply || next.focusMessageId
              ? { messageId: next.focusMessageId, focusReply: !!next.focusReply, nonce: next.focusNonce ?? Date.now() }
              : null
          );
        }
      }),
    []
  );
  useEffect(
    () =>
      on("close-conversation", () => {
        setFocusReq(null);
        setOpen(null);
      }),
    []
  );

  const [actionsFor, setActionsFor] = useState<string | null>(null);
  const [, setFavTick] = useState(0);
  const load = () =>
    call<[], { conversations: Conversation[] }>("get_conversations")
      .then((r) => setConvs(r?.conversations ?? []))
      .catch(() => setConvs([]));

  useEffect(() => {
    load();
    const onMsg = () => load();
    addEventListener("message", onMsg);
    const t = setInterval(load, 4000);
    return () => {
      clearInterval(t);
      removeEventListener("message", onMsg);
    };
  }, []);

  if (open) {
    return (
      <ConversationView
        key={open.channel_id}
        conv={open}
        focusRequest={focusReq}
        onBack={() => {
          setFocusReq(null);
          setOpen(null);
          load();
        }}
      />
    );
  }

  if (!convs) return <Hint>Loading...</Hint>;
  if (convs.length === 0) return <Hint>No new messages. DMs and mentions show up here and as popups over your game.</Hint>;

  const anyUnread = convs.some((c) => c.unread > 0);
  return (
    <>
      {anyUnread && (
        <PanelSectionRow>
          <ButtonItem
            layout="below"
            onClick={async () => {
              const res: any = await call("mark_all_read");
              toaster.toast({ title: "Discordio", body: res?.error ? `Couldn't mark as read: ${res.error}` : "All caught up" });
              load();
            }}
          >
            Mark All as Read
          </ButtonItem>
        </PanelSectionRow>
      )}
      {convs.map((c) => (
        <div key={c.channel_id}>
        <PanelSectionRow>
          <Focusable
            onOptionsButton={() => setActionsFor(actionsFor === c.channel_id ? null : c.channel_id)}
            onOptionsActionDescription="More"
            {...rightClickProps(() => setActionsFor(actionsFor === c.channel_id ? null : c.channel_id))}
          >
          <ButtonItem
            layout="below"
            onClick={() => {
              setFocusReq(null);
              setOpen(c);
            }}
          >
            <span style={{ display: "flex", gap: "8px", alignItems: "center", textAlign: "left", minWidth: 0 }}>
              <Avatar src={c.avatar} size={30} />
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <b style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", opacity: c.unread > 0 || c.mentions ? 1 : 0.85 }}>
                    {isFavorite(c.channel_id) ? "★ " : ""}{c.label}
                  </b>
                  <UnreadBadge unread={c.unread} mentions={c.mentions} />
                  {(c.muted || c.popups_muted) && <MutedIcon />}
                  {c.last && <span style={{ marginLeft: "auto", fontSize: 11, opacity: 0.6 }}>{ago(c.last.time)}</span>}
                </span>
                {c.last && (
                  <span style={{ display: "block", fontSize: 12, opacity: 0.8, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {c.is_dm ? "" : `${c.last.author}: `}
                    {c.last.text}
                  </span>
                )}
              </span>
            </span>
          </ButtonItem>
          </Focusable>
        </PanelSectionRow>
        {actionsFor === c.channel_id && (
          <ActionRow
            actions={[
              {
                label: isFavorite(c.channel_id) ? "Unfavorite" : "★ Favorite",
                onClick: () => {
                  const on = toggleFavorite({
                    id: c.channel_id,
                    name: c.label,
                    avatar: c.avatar,
                    kind: c.is_dm ? "dm" : "text",
                  });
                  toaster.toast({ title: "Discordio", body: on ? `★ ${c.label} added to Favorites` : `${c.label} removed from Favorites` });
                  setActionsFor(null);
                  setFavTick((n) => n + 1);
                },
              },
              { label: "Mark as Read", onClick: async () => { await markRead([c.channel_id], undefined, c.label); setActionsFor(null); load(); } },
              {
                label: c.popups_muted ? "Unmute Popups" : "Mute Popups",
                onClick: async () => { await setPopupMute("channel", c.channel_id, c.label, !c.popups_muted); setActionsFor(null); load(); },
              },
            ]}
          />
        )}
        </div>
      ))}
      <Hint>Press Options on a conversation to mark it read or mute its popups.</Hint>
    </>
  );
}

function QuickRepliesEditor() {
  const ui = useUiSettings();
  const [draft, setDraft] = useState("");
  const replies = ui.quickReplies;
  const add = () => {
    const clean = draft.trim().slice(0, 120);
    if (!clean) return;
    if (replies.includes(clean)) {
      toaster.toast({ title: "Discordio", body: "That quick reply already exists" });
      return;
    }
    if (replies.length >= 16) {
      toaster.toast({ title: "Discordio", body: "Maximum 16 quick replies reached" });
      return;
    }
    setUiSetting("quickReplies", [...replies, clean]);
    setDraft("");
  };
  return (
    <>
      <PanelSectionRow>
        <TextField
          label="New Quick Reply"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e: any) => e.key === "Enter" && add()}
        />
      </PanelSectionRow>
      <PanelSectionRow>
        <ButtonItem layout="below" disabled={!draft.trim()} onClick={add}>
          + Add Quick Reply
        </ButtonItem>
      </PanelSectionRow>
      {replies.map((r, i) => (
        <PanelSectionRow key={`${i}-${r}`}>
          <ButtonItem
            layout="inline"
            label={<span style={{ fontSize: 12, wordBreak: "break-word" }}>{r}</span>}
            onClick={() => setUiSetting("quickReplies", replies.filter((_, idx) => idx !== i))}
          >
            Remove
          </ButtonItem>
        </PanelSectionRow>
      ))}
      <PanelSectionRow>
        <ButtonItem
          layout="below"
          onClick={() => {
            setUiSetting("quickReplies", [...DEFAULT_QUICK_REPLIES]);
            toaster.toast({ title: "Discordio", body: "Quick replies reset to defaults" });
          }}
        >
          Reset Quick Replies to Defaults
        </ButtonItem>
      </PanelSectionRow>
    </>
  );
}

function ConversationView({ conv, onBack, focusRequest }: { conv: Conversation; onBack: () => void; focusRequest?: FocusRequest | null }) {
  const ui = useUiSettings();
  const inverted = ui.invertChat;
  const [history, setHistory] = useState<History | null>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [picking, setPicking] = useState<string | null>(null);
  const [shots, setShots] = useState(false);
  const [gifs, setGifs] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [editQuick, setEditQuick] = useState(false);
  const [replyTo, setReplyTo] = useState<{ id: string; name: string; text: string } | null>(null);
  const [editing, setEditing] = useState<{ id: string; before: string } | null>(null);
  const [flashMessageId, setFlashMessageId] = useState<string | null>(null);
  const top = useRef<HTMLDivElement>(null);
  const reply = useRef<HTMLDivElement>(null);
  const gifBtnWrap = useRef<HTMLDivElement>(null);
  const btnMouseDown = useRef(false);

  // Move the controller's focus as well as the view, so the next press
  // continues from there instead of snapping back.
  const focusIn = (el: HTMLElement | null) => {
    try {
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
      el?.querySelector<HTMLElement>("input, button, .DialogButton")?.focus();
    } catch (_) {}
  };
  const jumpToReply = () => focusIn(reply.current);
  const jumpToTop = () => focusIn(top.current);

  // Opening a conversation brings it into view (or, from a notification popup /
  // controller shortcut, jumps straight to the message and reply box; or back
  // from the viewer, lands on the message you were on).
  const lastFocusedNonce = useRef<number | null>(null);
  useEffect(() => {
    if (!focusRequest || !history || lastFocusedNonce.current === focusRequest.nonce) return;
    lastFocusedNonce.current = focusRequest.nonce;
    let clearFlash: ReturnType<typeof setTimeout> | undefined;
    const t = setTimeout(() => {
      try {
        if (focusRequest.focusReply) {
          if (focusRequest.messageId) {
            setFlashMessageId(focusRequest.messageId);
            clearFlash = setTimeout(() => setFlashMessageId(null), 2600);
          }
          focusIn(reply.current);
        } else if (focusRequest.messageId) {
          const el = document.getElementById(`dio-msg-${focusRequest.messageId}`);
          el?.scrollIntoView({ block: "center" });
          (el?.closest("[tabindex]") as HTMLElement | null)?.focus();
        }
      } catch (_) {}
    }, 180);
    return () => {
      clearTimeout(t);
      if (clearFlash) clearTimeout(clearFlash);
    };
  }, [history, focusRequest?.nonce]);
  useEffect(() => {
    if (focusRequest) return;
    const t = setTimeout(() => {
      try {
        top.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      } catch (_) {}
    }, 150);
    return () => clearTimeout(t);
  }, [conv.channel_id]);

  const lastAcked = useRef<string | null>(null);
  const aliveRef = useRef(true);
  const load = () =>
    call<[string], History>("get_history", conv.channel_id)
      .then((h) => {
        if (!aliveRef.current) return;
        setHistory(h);
        // Reading it here counts as reading it in Discord.
        const last = h?.messages?.[h.messages.length - 1]?.id;
        if (last && last !== lastAcked.current) {
          lastAcked.current = last;
          call("mark_read", [conv.channel_id], null).catch(() => {});
        }
      })
      .catch((e) => aliveRef.current && setHistory({ channel_id: conv.channel_id, label: conv.label, messages: [], error: String(e) }));

  useEffect(() => {
    aliveRef.current = true;
    load();
    const onMsg = (m: any) => m?.channel_id === conv.channel_id && load();
    addEventListener("message", onMsg);
    // Discord's message store answers instantly, so a short poll keeps the
    // conversation live for messages that don't raise a notification
    // (your own, and replies in a server channel that don't mention you).
    const t = setInterval(load, 2000);
    return () => {
      aliveRef.current = false;
      clearInterval(t);
      removeEventListener("message", onMsg);
    };
  }, [conv.channel_id]);

  const send = async () => {
    if (!text.trim()) return;
    setSending(true);
    if (editing) {
      try {
        const res: any = await call("edit_message", conv.channel_id, editing.id, text);
        if (res?.error) toaster.toast({ title: "Discordio", body: `Not saved: ${res.error}` });
        else {
          setText(editing.before);
          setEditing(null);
          load();
        }
      } finally {
        setSending(false);
      }
      return;
    }
    try {
      const res: any = await call("send_message", conv.channel_id, text, replyTo?.id ?? null);
      if (res?.error) toaster.toast({ title: "Discordio", body: `Not sent: ${res.error}` });
      else {
        setText("");
        setReplyTo(null);
        load();
      }
    } finally {
      setSending(false);
    }
  };

  const sendQuick = async (msg: string) => {
    if (!msg.trim() || sending) return;
    setSending(true);
    try {
      const res: any = await call("send_message", conv.channel_id, msg, replyTo?.id ?? null);
      if (res?.error) toaster.toast({ title: "Discordio", body: `Not sent: ${res.error}` });
      else {
        setReplyTo(null);
        load();
      }
    } finally {
      setSending(false);
    }
  };

  const recentMessages = (history?.messages ?? []).slice(-20);
  const displayMessages = inverted ? [...recentMessages].reverse() : recentMessages;

  const typingBlock = !!history?.typing?.length && (
    <PanelSectionRow>
      <div style={{ ...small, opacity: 0.7, fontStyle: "italic" }}>
        {history.typing.join(", ")} {history.typing.length > 1 ? "are" : "is"} typing...
      </div>
    </PanelSectionRow>
  );

  const bannersBlock = (
    <>
      {editing && (
        <PanelSectionRow>
          <Focusable style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <div style={{ flex: 1, minWidth: 0, ...small, opacity: 0.8 }}>✎ Editing your message</div>
            <DialogButton style={{ minWidth: 0, width: "auto", padding: "4px 12px" }} onClick={() => { setText(editing.before); setEditing(null); }}>
              Cancel
            </DialogButton>
          </Focusable>
        </PanelSectionRow>
      )}
      {replyTo && (
        <PanelSectionRow>
          <Focusable style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <div style={{ flex: 1, minWidth: 0, ...small, opacity: 0.8, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              ↩ Replying to <b>{replyTo.name}</b>{replyTo.text ? `: ${replyTo.text}` : ""}
            </div>
            <DialogButton style={{ minWidth: 0, width: "auto", padding: "4px 12px" }} onClick={() => setReplyTo(null)}>
              Cancel
            </DialogButton>
          </Focusable>
        </PanelSectionRow>
      )}
    </>
  );

  const closeQuick = (via: "mouse" | "gamepad" = "gamepad", target?: EventTarget | null) => {
    setQuickOpen(false);
    setEditQuick(false);
    if (via === "gamepad") {
      setTimeout(() => focusIn(gifBtnWrap.current), 40);
    } else {
      clearMouseFocus(target);
    }
  };

  const quickRepliesDrawer = !editing && quickOpen && (
    <Focusable
      onKeyDown={(e: any) => {
        if (e?.key === "Escape") {
          e?.preventDefault?.();
          e?.stopPropagation?.();
          closeQuick("gamepad");
        }
      }}
      onCancelButton={(e: any) => {
        try {
          e?.preventDefault?.();
          e?.stopPropagation?.();
        } catch (_) {}
        closeQuick("gamepad");
      }}
      onCancelActionDescription="Close Quick Replies"
    >
      <PanelSectionRow>
        <div
          style={{
            width: "100%",
            padding: "6px",
            borderRadius: 8,
            background: "rgba(0,0,0,0.22)",
            boxSizing: "border-box",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 11, opacity: 0.65, marginBottom: 5 }}>
            <span>Quick Replies (tap to send)</span>
            <span>B / Esc: Close</span>
          </div>
          <Focusable style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
            {ui.quickReplies.map((qr, idx) => (
              <DialogButton
                key={`${idx}-${qr}`}
                disabled={sending}
                style={{ minWidth: 0, width: "auto", padding: "4px 9px", fontSize: 12, lineHeight: 1.2, height: "auto", minHeight: 30 }}
                onMouseDown={() => {
                  btnMouseDown.current = true;
                }}
                onClick={(e: any) => {
                  const fromMouse = btnMouseDown.current || (e?.detail ?? 0) > 0;
                  btnMouseDown.current = false;
                  closeQuick(fromMouse ? "mouse" : "gamepad", e?.currentTarget);
                  sendQuick(qr);
                }}
              >
                {qr}
              </DialogButton>
            ))}
            <DialogButton
              style={{ minWidth: 0, width: "auto", padding: "4px 9px", fontSize: 12, lineHeight: 1.2, height: "auto", minHeight: 30, opacity: 0.85 }}
              onClick={() => setEditQuick(!editQuick)}
            >
              {editQuick ? "Done" : "✎ Edit"}
            </DialogButton>
            <DialogButton
              style={{ minWidth: 0, width: "auto", padding: "4px 9px", fontSize: 12, lineHeight: 1.2, height: "auto", minHeight: 30, opacity: 0.85 }}
              onMouseDown={() => {
                btnMouseDown.current = true;
              }}
              onClick={(e: any) => {
                const fromMouse = btnMouseDown.current || (e?.detail ?? 0) > 0;
                btnMouseDown.current = false;
                closeQuick(fromMouse ? "mouse" : "gamepad", e?.currentTarget);
              }}
            >
              Close
            </DialogButton>
          </Focusable>
        </div>
      </PanelSectionRow>
      {editQuick && <QuickRepliesEditor />}
    </Focusable>
  );

  const shotGridBlock = shots && (
    <ShotGrid
      selected={null}
      onClose={(via) => {
        setShots(false);
        if (via === "gamepad") setTimeout(() => focusIn(gifBtnWrap.current), 40);
        else clearMouseFocus();
      }}
      onPick={async (sh: Shot) => {
        setShots(false);
        toaster.toast({ title: "Discordio", body: "Sending screenshot, one moment..." });
        const res: any = await call("post_screenshot_file", sh.id, conv.channel_id, null);
        toaster.toast({ title: "Discordio", body: res?.error ? `Not sent: ${res.error}` : "Screenshot sent" });
        if (!res?.error) load();
      }}
    />
  );

  const replyControlsBlock = (
    <>
      <PanelSectionRow>
        {/* Selecting the field with A opens Steam's on-screen keyboard. */}
        <div ref={reply}>
          <TextField
            label="Reply"
            value={text}
            disabled={sending}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e: any) => e.key === "Enter" && send()}
          />
        </div>
      </PanelSectionRow>
      <PanelSectionRow>
        <ButtonItem layout="below" disabled={sending || !text.trim()} onClick={send}>
          {sending ? (editing ? "Saving..." : "Sending...") : editing ? "Save Edit" : "Send"}
        </ButtonItem>
      </PanelSectionRow>
      <PanelSectionRow>
        <div ref={gifBtnWrap} style={{ padding: "2px 0" }}><Focusable style={{ display: "flex", gap: "6px" }}>
          {!editing && (
            <DialogButton
              style={{
                flex: 1, minWidth: 0, height: "auto", minHeight: 36, padding: "4px 6px", lineHeight: 1.2, fontSize: 12.5,
                background: quickOpen ? "rgba(88,101,242,0.35)" : undefined,
                border: quickOpen ? "1px solid #5865f2" : undefined,
              }}
              onMouseDown={() => {
                btnMouseDown.current = true;
              }}
              onClick={(e: any) => {
                const fromMouse = btnMouseDown.current || (e?.detail ?? 0) > 0;
                btnMouseDown.current = false;
                const next = !quickOpen;
                setQuickOpen(next);
                if (!next) setEditQuick(false);
                setGifs(false);
                setShots(false);
                if (fromMouse) clearMouseFocus(e?.currentTarget);
              }}
            >
              ⚡ Quick
            </DialogButton>
          )}
          <DialogButton
            style={{
              flex: 1, minWidth: 0, height: "auto", minHeight: 36, padding: "4px 6px", lineHeight: 1.2, fontSize: 12.5,
              background: gifs ? "rgba(88,101,242,0.35)" : undefined,
              border: gifs ? "1px solid #5865f2" : undefined,
            }}
            onMouseDown={() => {
              btnMouseDown.current = true;
            }}
            onClick={(e: any) => {
              const fromMouse = btnMouseDown.current || (e?.detail ?? 0) > 0;
              btnMouseDown.current = false;
              const next = !gifs;
              setGifs(next);
              setShots(false);
              setQuickOpen(false);
              setEditQuick(false);
              if (fromMouse) clearMouseFocus(e?.currentTarget);
            }}
          >
            GIF
          </DialogButton>
          <DialogButton
            style={{
              flex: 1, minWidth: 0, height: "auto", minHeight: 36, padding: "4px 6px", lineHeight: 1.2, fontSize: 12.5,
              background: shots ? "rgba(88,101,242,0.35)" : undefined,
              border: shots ? "1px solid #5865f2" : undefined,
            }}
            onMouseDown={() => {
              btnMouseDown.current = true;
            }}
            onClick={(e: any) => {
              const fromMouse = btnMouseDown.current || (e?.detail ?? 0) > 0;
              btnMouseDown.current = false;
              const next = !shots;
              setShots(next);
              setGifs(false);
              setQuickOpen(false);
              setEditQuick(false);
              if (fromMouse) clearMouseFocus(e?.currentTarget);
            }}
          >
            📷 Shot
          </DialogButton>
        </Focusable></div>
      </PanelSectionRow>
      {quickRepliesDrawer}
      {gifs && (
        <GifPicker
          onClose={(via) => {
            setGifs(false);
            if (via === "gamepad") {
              setTimeout(() => focusIn(gifBtnWrap.current), 40);
            } else {
              clearMouseFocus();
            }
          }}
          onPick={async (g, via) => {
            setGifs(false);
            if (via === "gamepad") {
              setTimeout(() => focusIn(reply.current), 40);
            } else {
              clearMouseFocus();
            }
            const res: any = await call("send_message", conv.channel_id, g.url, replyTo?.id ?? null);
            toaster.toast({ title: "Discordio", body: res?.error ? `Not sent: ${res.error}` : "GIF sent" });
            if (!res?.error) {
              setReplyTo(null);
              load();
            }
          }}
        />
      )}
      {shotGridBlock}
    </>
  );

  const messagesBlock = (
    <>
      {!history && <Hint>Loading messages...</Hint>}
      {history?.error && <Hint error>{history.error}</Hint>}
      {displayMessages.map((m) => (
        <MessageRow
          key={m.id}
          conv={conv}
          m={m}
          channelId={conv.channel_id}
          picking={picking === m.id}
          flashed={flashMessageId === m.id}
          onPick={() => setPicking(picking === m.id ? null : m.id)}
          onReacted={() => {
            setPicking(null);
            load();
          }}
          onReply={() => {
            setPicking(null);
            setEditing(null);
            setReplyTo({ id: m.id, name: m.author.name, text: m.text || (m.media?.length ? "(attachment)" : "") });
            setTimeout(jumpToReply, 100);
          }}
          onEdit={() => {
            setPicking(null);
            setReplyTo(null);
            setQuickOpen(false);
            setEditQuick(false);
            setEditing({ id: m.id, before: text });
            setText(m.text);
            setTimeout(jumpToReply, 100);
          }}
          onDelete={async () => {
            setPicking(null);
            const res: any = await call("delete_message", conv.channel_id, m.id);
            toaster.toast({ title: "Discordio", body: res?.error ? `Couldn't delete: ${res.error}` : "Message deleted" });
            load();
          }}
        />
      ))}
    </>
  );

  const footerNavBlock = (
    <PanelSectionRow>
      <div style={{ padding: "2px 0" }}><Focusable style={{ display: "flex", gap: "6px" }}>
        <DialogButton style={{ flex: 1, minWidth: 0, height: "auto", minHeight: 36, padding: "4px 6px", lineHeight: 1.2, fontSize: 12.5 }} onClick={jumpToTop}>
          ↑ Back to Top
        </DialogButton>
        <DialogButton style={{ flex: 1, minWidth: 0, height: "auto", minHeight: 36, padding: "4px 6px", lineHeight: 1.2, fontSize: 12.5 }} onClick={() => fire("collapse:Messages")}>
          Collapse
        </DialogButton>
      </Focusable></div>
    </PanelSectionRow>
  );

  return (
    <>
      <PanelSectionRow>
        <div ref={top}>
          <div style={{ padding: "2px 0" }}><Focusable style={{ display: "flex", gap: "6px" }}>
            <DialogButton style={{ flex: 1, minWidth: 0, height: "auto", minHeight: 36, padding: "4px 8px", lineHeight: 1.2, fontSize: 13 }} onClick={onBack}>
              ← Messages
            </DialogButton>
            {conv.is_dm && <ColorButton color="#23a55a" style={{ minHeight: 36, padding: "4px 8px", fontSize: 13 }} onClick={async () => {
                const res: any = await call("call_channel", conv.channel_id);
                toaster.toast({ title: "Discordio", body: res?.error ? `Couldn't call: ${res.error}` : `Calling ${history?.label || conv.label}` });
                if (!res?.error) fire("collapse:Messages");
              }}>
              <FaPhone /> Call
            </ColorButton>}
            <DialogButton
              onOKActionDescription={inverted ? "Newest at Bottom" : "Newest on Top"}
              style={{
                flex: "none",
                minWidth: 0,
                width: 38,
                padding: "0 6px",
                height: "auto",
                minHeight: 36,
                lineHeight: 1.2,
                fontSize: 15,
                background: inverted ? "rgba(88,101,242,0.35)" : undefined,
                border: inverted ? "1px solid #5865f2" : undefined,
              }}
              onMouseDown={() => {
                btnMouseDown.current = true;
              }}
              onClick={(e: any) => {
                const fromMouse = btnMouseDown.current || (e?.detail ?? 0) > 0;
                btnMouseDown.current = false;
                const next = !inverted;
                setUiSetting("invertChat", next);
                toaster.toast({
                  title: "Discordio",
                  body: next ? "Chat flipped: newest messages & reply on top" : "Chat order: standard (newest at bottom)",
                });
                if (fromMouse) clearMouseFocus(e?.currentTarget);
              }}
            >
              <span title={inverted ? "Newest messages on top (click for standard order)" : "Standard order (click to flip newest to top)"}>
                ⇅
              </span>
            </DialogButton>
          </Focusable></div>
        </div>
      </PanelSectionRow>
      {!inverted && (
        <PanelSectionRow>
          <DialogButton style={{ width: "100%", minHeight: 32, height: "auto", padding: "4px 10px", fontSize: 12, lineHeight: 1.2 }} onClick={jumpToReply}>
            Jump to Reply ↓
          </DialogButton>
        </PanelSectionRow>
      )}
      <PanelSectionRow>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div style={{ fontWeight: 700, fontSize: 13.5, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {history?.label || conv.label}
          </div>
          {inverted && <span style={{ fontSize: 10, opacity: 0.65, flexShrink: 0 }}>Newest on top</span>}
        </div>
      </PanelSectionRow>
      {inverted ? (
        <>
          {bannersBlock}
          {replyControlsBlock}
          {typingBlock}
          {messagesBlock}
          {footerNavBlock}
        </>
      ) : (
        <>
          {messagesBlock}
          {typingBlock}
          {bannersBlock}
          {replyControlsBlock}
          {footerNavBlock}
        </>
      )}
    </>
  );
}

const POSITIONS = [
  { value: "top-left", short: "TL", label: "Top left" },
  { value: "top-right", short: "TR", label: "Top right" },
  { value: "bottom-left", short: "BL", label: "Bottom left" },
  { value: "bottom-right", short: "BR", label: "Bottom right" },
];
const DURATIONS = [4, 8, 15, 30].map((d) => ({ value: d, short: `${d}s`, label: `${d} seconds` }));

type MessageSettings = {
  popups: boolean; position: string; duration: number; dms?: boolean; mentions?: boolean; follow_discord?: boolean;
  muted_guilds?: Record<string, string>; muted_channels?: Record<string, string>;
};

// Settings for message popups (shown by the in-game overlay) and chat layout.
export function MessageSettingsPanel() {
  const ui = useUiSettings();
  const [s, setS] = useState<MessageSettings | null>(null);
  const [editQuick, setEditQuick] = useState(false);
  useEffect(() => {
    call<[], MessageSettings>("get_message_settings").then(setS).catch(() => {});
  }, []);
  const update = async (popups?: boolean, position?: string, duration?: number, extra: { dms?: boolean; mentions?: boolean; follow?: boolean } = {}) =>
    setS(await call<any[], MessageSettings>(
      "set_message_settings", popups ?? null, position ?? null, duration ?? null, extra.dms ?? null, extra.mentions ?? null, extra.follow ?? null));
  const unmute = async (kind: "guild" | "channel", id: string) => setS(await call<any[], MessageSettings>("set_popup_mute", kind, id, null, false));
  const muted = [
    ...Object.entries(s?.muted_guilds || {}).map(([id, name]) => ({ kind: "guild" as const, id, name })),
    ...Object.entries(s?.muted_channels || {}).map(([id, name]) => ({ kind: "channel" as const, id, name })),
  ];
  return (
    <>
      <PanelSectionRow>
        <ToggleField
          label="Flip chat order (newest on top)"
          description="Put the newest messages, Reply box, GIFs, and quick replies at the top so scrolling down reads older messages"
          checked={ui.invertChat}
          onChange={(v) => setUiSetting("invertChat", v)}
        />
      </PanelSectionRow>
      {s && (
        <>
          <PanelSectionRow>
            <ToggleField
              label="Message popups"
              description="DMs and mentions pop up over your game (needs the in-game overlay on)"
              checked={s.popups}
              onChange={(v) => update(v)}
            />
          </PanelSectionRow>
          {s.popups && (
            <>
              <PanelSectionRow>
                <ChoiceSlider label="Popup position" choices={POSITIONS} value={s.position} onChange={(v) => update(undefined, v)} />
              </PanelSectionRow>
              <PanelSectionRow>
                <ChoiceSlider label="Show popups for" choices={DURATIONS} value={s.duration} onChange={(v) => update(undefined, undefined, v)} />
              </PanelSectionRow>
              <PanelSectionRow>
                <ToggleField label="Direct Messages" description="Pop up when someone DMs you" checked={s.dms !== false}
                  onChange={(v) => update(undefined, undefined, undefined, { dms: v })} />
              </PanelSectionRow>
              <PanelSectionRow>
                <ToggleField label="Server Mentions" description="Pop up when someone @mentions you in a server" checked={s.mentions !== false}
                  onChange={(v) => update(undefined, undefined, undefined, { mentions: v })} />
              </PanelSectionRow>
              <PanelSectionRow>
                <ToggleField label="Follow Discord's Mutes" description="No popups from servers and channels you muted in Discord" checked={s.follow_discord !== false}
                  onChange={(v) => update(undefined, undefined, undefined, { follow: v })} />
              </PanelSectionRow>
              {muted.length > 0 && (
                <>
                  <PanelSectionRow>
                    <div style={{ ...small, opacity: 0.7 }}>Muted in Discordio (press Options on a server, channel or conversation to mute it):</div>
                  </PanelSectionRow>
                  {muted.map((x) => (
                    <PanelSectionRow key={x.kind + x.id}>
                      <ButtonItem layout="inline" label={`🔕 ${x.name}`} onClick={() => unmute(x.kind, x.id)}>
                        Unmute
                      </ButtonItem>
                    </PanelSectionRow>
                  ))}
                </>
              )}
            </>
          )}
        </>
      )}
      <PanelSectionRow>
        <ButtonItem layout="below" onClick={() => setEditQuick(!editQuick)}>
          {editQuick ? "Hide Quick Replies" : "Customize Quick Replies"}
        </ButtonItem>
      </PanelSectionRow>
      {editQuick && <QuickRepliesEditor />}
    </>
  );
}

const Hint = ({ children, error }: { children: any; error?: boolean }) => (
  <PanelSectionRow>
    <div style={{ ...small, opacity: error ? 1 : 0.7, color: error ? "#ff6b6b" : undefined }}>{children}</div>
  </PanelSectionRow>
);

// Pictures, GIFs, videos and stickers, like in Discord.
function MediaView({ m }: { m: Media }) {
  const box = { display: "block", maxWidth: "100%", maxHeight: 150, borderRadius: 6, marginTop: 3 } as const;
  const video = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  if (m.kind === "file" || !m.url) return <div style={{ opacity: 0.7, marginTop: 2 }}>📎 {m.name || "file"}</div>;
  if (m.kind === "image" || m.kind === "gif" || m.kind === "sticker") {
    return <img src={m.url} loading="lazy" style={{ ...box, maxHeight: m.kind === "sticker" ? 84 : 150 }} />;
  }
  if (m.kind === "gifv") {
    return <video src={m.url} poster={m.poster} autoPlay loop muted playsInline style={box} />;
  }
  // Videos: select with A or click to play / pause (with sound).
  const togglePlay = () => {
    const v = video.current;
    if (!v) return;
    if (v.paused) {
      v.muted = false;
      v.play().catch(() => {});
    } else v.pause();
  };
  const { props: videoProps } = useInteractive(togglePlay);
  return (
    <Focusable
      {...videoProps}
      onOKActionDescription={playing ? "Pause" : "Play"}
      style={{ position: "relative", display: "inline-block", maxWidth: "100%", cursor: "pointer" }}
    >
      <video
        ref={video}
        src={m.url}
        poster={m.poster}
        preload="metadata"
        playsInline
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        style={box}
      />
      {!playing && (
        <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 28, textShadow: "0 0 6px #000" }}>
          ▶
        </div>
      )}
    </Focusable>
  );
}


// One message. Select it (A) to react; existing reactions show underneath.
function MessageRow({
  m,
  channelId,
  picking,
  flashed,
  onPick,
  onReacted,
  onReply,
  onEdit,
  onDelete,
  conv,
}: {
  conv: Conversation;
  onReply: () => void;
  onEdit: () => void;
  onDelete: () => void;
  m: Message;
  channelId: string;
  picking: boolean;
  flashed?: boolean;
  onPick: () => void;
  onReacted: () => void;
}) {
  const react = async (e: Emoji, remove: boolean) => {
    const emoji = e.id ? { id: e.id, name: e.name, animated: !!e.animated } : e.emoji ?? e.name;
    const res: any = await call("react", channelId, m.id, emoji, remove);
    if (res?.error) toaster.toast({ title: "Discordio", body: `Couldn't react: ${res.error}` });
    onReacted();
  };
  const ref = useRef<HTMLDivElement>(null);
  // Steam doesn't highlight or scroll to a plain Focusable, so do both here:
  // without it the selection was invisible and the list jumped in big steps.
  const { highlighted, props: rowProps } = useInteractive(onPick, {
    onFocusChange: (isFocused) => {
      if (!isFocused) return;
      try {
        ref.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      } catch (_) {}
    },
  });
  return (
    <>
      <PanelSectionRow>
        <Focusable
          {...rowProps}
          onOKActionDescription={picking ? "Close" : "React"}
        >
          <div
            ref={ref}
            id={`dio-msg-${m.id}`}
            style={{
              display: "flex", gap: 6, alignItems: "flex-start", ...small,
              padding: "3px 6px", margin: "0 -6px", borderRadius: 6, cursor: "pointer",
              background: highlighted ? "rgba(255,255,255,0.12)" : flashed ? "rgba(88,101,242,0.28)" : "transparent",
              outline: highlighted
                ? "2px solid rgba(255,255,255,0.7)"
                : flashed
                ? "2px solid rgba(88,101,242,0.9)"
                : "2px solid transparent",
              transition: "background .25s, outline-color .25s",
              scrollMarginBlock: "40px",
            }}
          >
            <Avatar src={m.author.avatar} size={22} />
            <div style={{ minWidth: 0 }}>
              {m.replyTo && (
                <div style={{ opacity: 0.6, fontSize: 11, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  ↪ {m.replyTo.name ? <b>{m.replyTo.name}</b> : null} {m.replyTo.text}
                </div>
              )}
              <b style={{ color: m.mine ? "#949cf7" : undefined }}>{m.author.name}</b>{" "}
              <span style={{ opacity: 0.5, fontSize: 10 }}>{ago(m.time / 1000)}{m.edited ? " · edited" : ""}</span>
              {m.text ? <div><RichText text={m.text} /></div> : !m.media?.length && <i style={{ opacity: 0.6 }}>(no text)</i>}
              {m.media?.map((x, i) => <MediaView key={i} m={x} />)}
              {!!m.reactions?.length && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 4 }}>
                  {m.reactions.map((r, i) => (
                    <span
                      key={i}
                      style={{
                        display: "inline-flex", alignItems: "center", gap: 3, padding: "1px 6px", borderRadius: 8, fontSize: 11,
                        background: r.me ? "rgba(88,101,242,0.35)" : "rgba(255,255,255,0.08)",
                        border: r.me ? "1px solid #5865f2" : "1px solid transparent",
                      }}
                    >
                      {r.url ? <img src={r.url} style={{ width: 14, height: 14 }} /> : r.emoji}
                      {r.count}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        </Focusable>
      </PanelSectionRow>
      {picking && (
        <EmojiPicker
          channelId={channelId}
          existing={(m.reactions || []).map((r) => ({ id: r.id, name: r.name, emoji: r.emoji, url: r.url, me: r.me }))}
          onPick={react}
          onClose={onPick}
          onReply={onReply}
          onView={m.media?.some((x) => x.url && x.kind !== "file") ? () => openViewer(m.media as any, 0, conv, m.id) : undefined}
          onEdit={m.mine && m.text ? onEdit : undefined}
          onDelete={m.mine ? onDelete : undefined}
        />
      )}
    </>
  );
}

// Message text with Discord's custom emojis drawn (animated ones animate).
// A message that's only emojis shows them bigger, like Discord.
const EMOJI = /<(a?):(\w+):(\d+)>/g;
function RichText({ text }: { text: string }) {
  const parts: any[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  const onlyEmoji = text.replace(EMOJI, "").trim() === "";
  const size = onlyEmoji ? 34 : 20;
  EMOJI.lastIndex = 0;
  while ((m = EMOJI.exec(text))) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    parts.push(
      <img
        key={m.index}
        src={`https://cdn.discordapp.com/emojis/${m[3]}.${m[1] ? "gif" : "webp"}?size=64&quality=lossless`}
        alt={`:${m[2]}:`}
        title={`:${m[2]}:`}
        style={{ width: size, height: size, verticalAlign: onlyEmoji ? "middle" : "-5px", objectFit: "contain", margin: "0 1px" }}
      />
    );
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}
