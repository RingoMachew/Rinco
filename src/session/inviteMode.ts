import { invoke } from "@tauri-apps/api/core";
import type { ChannelMode } from "./types";

export async function inviteModeError(inviteCode: string, expected: ChannelMode) {
  try {
    const { mode } = await invoke<{ mode: ChannelMode }>("cmd_parse_invite", { inviteCode });
    if (mode === expected) return null;
    return mode === "persistent" ? "useJoinChannel" as const : "useQuickCall" as const;
  } catch {
    return "errorInviteDetail" as const;
  }
}
export type InviteError = Awaited<ReturnType<typeof inviteModeError>>;
