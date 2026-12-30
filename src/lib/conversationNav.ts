import { call, toaster } from "@decky/api";
import { fire } from "./events";

export type ConversationTarget = {
  channel_id: string;
  label: string;
  is_dm: boolean;
  avatar: string | null;
  unread: number;
};

let pendingOpen: ConversationTarget | null = null;

export function takePendingConversation(): ConversationTarget | null {
  const p = pendingOpen;
  pendingOpen = null;
  return p;
}

export async function openConversationWith(friend: { id: string; name: string; avatar: string | null }) {
  const res: any = await call("open_dm", friend.id);
  if (!res || res.error) {
    toaster.toast({ title: "Discordio", body: `Couldn't open the conversation: ${res?.error || "no answer"}` });
    return;
  }
  pendingOpen = { channel_id: res.channel_id, label: friend.name, is_dm: true, avatar: friend.avatar, unread: 0 };
  fire("expand:Messages");
  fire("open-conversation");
}

export function openChannelConversation(ch: { id: string; name: string; guild?: string }) {
  pendingOpen = { channel_id: ch.id, label: `#${ch.name}${ch.guild ? ` · ${ch.guild}` : ""}`, is_dm: false, avatar: null, unread: 0 };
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
  fire("expand:Messages");
  fire("open-conversation");
}
