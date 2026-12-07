export function formatChannelInviteBundle(channelId: string, inviteCode: string) {
  return `Channel ID: ${channelId}\nInvite: ${inviteCode}`;
}

export function parseChannelInvitePaste(raw: string): { channelId?: string; inviteCode?: string } {
  const inviteCode = raw.match(/\blv[12]:[A-Za-z0-9_-]+={0,2}/)?.[0];
  const channelId = raw.replace(inviteCode ?? "", "").match(/\bch_[a-fA-F0-9]+\b/)?.[0];
  return { ...(channelId && {channelId}), ...(inviteCode && {inviteCode}) };
}
