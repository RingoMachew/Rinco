import { invoke } from "@tauri-apps/api/core";
import type { ChannelMode } from "./types";

export async function inviteModeError(inviteCode: string, expected: ChannelMode, channelId?: string) {
  try {
    const { mode, channel_id } = await invoke<{ mode: ChannelMode; channel_id: string }>("cmd_parse_invite", { inviteCode });
    if (mode === expected) {
      if (channelId !== undefined && (!channelId.trim() || channelId.trim() !== channel_id)) return "channelIdMismatch" as const;
      return null;
    }
    return mode === "persistent" ? "useJoinChannel" as const : "useQuickCall" as const;
  } catch {
    return "errorInviteDetail" as const;
  }
}
export type InviteError = Awaited<ReturnType<typeof inviteModeError>>;
