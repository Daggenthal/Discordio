import { call, toaster } from "@decky/api";
import { useEffect, useState } from "react";
import { expandLater, fire, on, setSectionState } from "./events";
import { dismissProfile } from "./profile";
import { openDiscordio } from "./reopen";

export type ConversationTarget = {
  channel_id: string;
  label: string;
  is_dm: boolean;
  avatar: string | null;
  unread: number;
  userId?: string | null;
  focusMessageId?: string | null;
  focusReply?: boolean;
  focusNonce?: number;
};

export type ActiveConversation = {
  channel_id: string;
  userId?: string | null;
};

export type NotificationTarget = {
  channel_id: string;
  label: string;
  is_dm: boolean;
  avatar?: string | null;
  userId?: string | null;
  messageId?: string | null;
};

let pendingOpen: ConversationTarget | null = null;
let activeConv: ActiveConversation | null = null;
let lastMessageTarget: NotificationTarget | null = null;
let focusSeq = 0;
const dmChannelByUser = new Map<string, string>();

export function setLastMessageTarget(target: NotificationTarget | null) {
  if (!target?.channel_id) return;
  lastMessageTarget = target;
}

export function getLastMessageTarget(): NotificationTarget | null {
  return lastMessageTarget;
}

export function hasPendingConversation(): boolean {
  return pendingOpen !== null;
}

export function takePendingConversation(): ConversationTarget | null {
  const p = pendingOpen;
  pendingOpen = null;
  return p;
}

export function setActiveConversation(next: ActiveConversation | null) {
  if (activeConv?.channel_id === next?.channel_id && (activeConv?.userId ?? null) === (next?.userId ?? null)) {
    return;
  }
  activeConv = next;
  fire("active-conversation-changed");
}

export function useActiveConversation(): ActiveConversation | null {
  const [active, setActive] = useState<ActiveConversation | null>(activeConv);
  useEffect(() => on("active-conversation-changed", () => setActive(activeConv)), []);
  return active;
}

export function isFavoriteOpen(
  fav: { id: string; userId?: string; kind?: string },
  active: ActiveConversation | null,
): boolean {
  if (!active || fav.kind === "voice") return false;
  if (active.channel_id === fav.id) return true;
  if (fav.userId && active.userId === fav.userId) return true;
  if (fav.userId && dmChannelByUser.get(fav.userId) === active.channel_id) return true;
  return false;
}

export function closeConversation() {
  pendingOpen = null;
  setActiveConversation(null);
  fire("close-conversation");
  fire("collapse:Messages");
}

export async function openConversationWith(friend: { id: string; name: string; avatar: string | null }) {
  const res: any = await call("open_dm", friend.id);
  if (!res || res.error) {
    toaster.toast({ title: "Discordio", body: `Couldn't open the conversation: ${res?.error || "no answer"}` });
    return;
  }
  dmChannelByUser.set(friend.id, res.channel_id);
  pendingOpen = {
    channel_id: res.channel_id,
    label: friend.name,
    is_dm: true,
    avatar: friend.avatar,
    unread: 0,
    userId: friend.id,
  };
  setActiveConversation({ channel_id: res.channel_id, userId: friend.id });
  fire("expand:Messages");
  fire("open-conversation");
}

export function openChannelConversation(ch: { id: string; name: string; guild?: string }) {
  pendingOpen = { channel_id: ch.id, label: `#${ch.name}${ch.guild ? ` · ${ch.guild}` : ""}`, is_dm: false, avatar: null, unread: 0 };
  setActiveConversation({ channel_id: ch.id, userId: null });
  fire("expand:Messages");
  fire("open-conversation");
}

export function openSavedConversation(conv: { channel_id: string; label: string; is_dm: boolean; avatar?: string | null }) {
  pendingOpen = {
    channel_id: conv.channel_id,
    label: conv.label,
    is_dm: conv.is_dm,
    avatar: conv.avatar ?? null,
    unread: 0,
  };
  setActiveConversation({ channel_id: conv.channel_id, userId: null });
  fire("expand:Messages");
  fire("open-conversation");
}

// Jump straight from a message popup (mouse click) or controller shortcut
// into Discordio -> Messages -> that conversation, ready to reply.
export function openNotificationConversation(target: NotificationTarget) {
  if (!target?.channel_id) return;
  dismissProfile();
  focusSeq += 1;
  pendingOpen = {
    channel_id: target.channel_id,
    label: target.label || "Message",
    is_dm: !!target.is_dm,
    avatar: target.avatar ?? null,
    unread: 0,
    userId: target.userId ?? null,
    focusMessageId: target.messageId ?? null,
    focusReply: true,
    focusNonce: focusSeq,
  };
  setActiveConversation({ channel_id: target.channel_id, userId: target.userId ?? null });
  expandLater("Messages");
  setSectionState("Messages", true);
  fire("expand:Messages");
  fire("open-conversation");
  openDiscordio();
}

export async function openLatestMessage() {
  if (lastMessageTarget) {
    openNotificationConversation(lastMessageTarget);
    return;
  }
  try {
    const res = await call<[], { conversations?: any[] }>("get_conversations");
    const first = res?.conversations?.[0];
    if (first?.channel_id) {
      openNotificationConversation({
        channel_id: first.channel_id,
        label: first.label || "Message",
        is_dm: !!first.is_dm,
        avatar: first.avatar ?? null,
        userId: first.userId ?? null,
      });
      return;
    }
  } catch (_) {}
  toaster.toast({ title: "Discordio", body: "No recent messages to open" });
}
