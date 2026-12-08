import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import type { ChatMessageEvent, RoomStateSnapshot } from "./types";

import { mentioned } from "./chatMentions";
import { ChatTransfers } from "./chatAttachments";

const empty = { messages: [] as ChatMessageEvent[], chatOpen: false, unreadCount: 0, unreadMentions: 0 };

export function useRoomChat(room: RoomStateSnapshot, visible: boolean) {
  const host = room.active ? room.host_instance_id : "";
  const transfers = useMemo(() => new ChatTransfers(host), [host, room.channel_id]);
  useLayoutEffect(() => { transfers.activate(); return () => transfers.dispose(); }, [transfers]);
  const filesEnabled = !!host && (room.role === "host" || room.peers.some(p =>
    p.role === "host" && p.capabilities?.includes("room_chat_files_v1")));
  const [state, setState] = useState(empty);
  useLayoutEffect(() => { setState(empty); }, [host, room.channel_id]);
  useLayoutEffect(() => {
    if (!visible) setState(prev => prev.chatOpen ? { ...prev, chatOpen: false } : prev);
  }, [visible]);

  useEffect(() => {
    if (!host) return;
    let active = true;
    const subscription = listen<ChatMessageEvent>("room://chat", ({ payload }) => {
      if (!active || payload.host_instance_id !== host) return;
      setState(prev => {
        if (prev.messages.some(m => m.id === payload.id)) return prev;
        const unread = !prev.chatOpen && payload.from_peer_id !== room.local_peer_id;
        return { ...prev, messages: [...prev.messages.slice(-199), payload],
          unreadMentions: prev.unreadMentions + Number(unread && mentioned(payload, room.local_peer_id)),
          unreadCount: prev.unreadCount + Number(unread) };
      });
    }).catch(() => undefined);
    return () => { active = false; void subscription.then(off => off?.()); };
  }, [host, room.channel_id, room.local_peer_id]);

  function toggle() {
    setState(prev => ({ ...prev, chatOpen: !prev.chatOpen, unreadCount: 0, unreadMentions: 0 }));
  }
  function open() {
    setState(prev => prev.chatOpen ? prev : { ...prev, chatOpen: true, unreadCount: 0, unreadMentions: 0 });
  }
  function send(text: string, mentions: string[] = [], mentionAll = false) {
    if (!host || room.signaling_reconnecting) return Promise.reject("chat_unavailable");
    return invoke<void>("cmd_send_chat_message", { text, ...(mentions.length > 0 && { mentions }), ...(mentionAll && { mentionAll }) });
  }
  return { ...state, open, toggle, send, transfers, filesEnabled, self: room.local_peer_id };
}

export type RoomChat = ReturnType<typeof useRoomChat>;
