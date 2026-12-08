import type { ChatMessageEvent, FriendRecord, PeerSummary } from "./types.ts";

export interface MentionToken { id: string | null; label: string; start: number }
export function mentionLabel(peer: PeerSummary, friends: Map<string, FriendRecord>) {
  return friends.get(peer.device_fp ?? "")?.note || peer.nickname || peer.peer_id;
}

export function mentionTrigger(text: string, caret: number) {
  const match = /(?:^|\s)@([^\s@]*)$/u.exec(text.slice(0, caret));
  return match ? { start: caret - match[1].length - 1, query: match[1] } : null;
}

export function mentionChoices(peers: PeerSummary[], friends: Map<string, FriendRecord>,
  self: string, query: string, everyone: string) {
  const q = query.toLowerCase();
  const result: {id: string | null; label: string; avatar?: string | null}[] = [];
  if ([everyone, "all", "所有人"].some(name => name.toLowerCase().includes(q)))
    result.push({id: null, label: everyone});
  for (const p of peers) {
    const note = friends.get(p.device_fp ?? "")?.note;
    if (p.peer_id !== self && [note, p.nickname, p.peer_id].some(s => s?.toLowerCase().includes(q)))
      result.push({id: p.peer_id, label: mentionLabel(p, friends), avatar: p.avatar_hash});
  }
  return result;
}

// Keep the chosen identity even when two members have the same display name.
export function editMentions(old: string, next: string, tokens: MentionToken[]) {
  let left = 0, suffix = 0;
  while (left < Math.min(old.length, next.length) && old[left] === next[left]) left++;
  while (suffix < Math.min(old.length, next.length) - left &&
    old[old.length-1-suffix] === next[next.length-1-suffix]) suffix++;
  return tokens.flatMap(token => {
    if (token.start + token.label.length + 1 <= left) return [token];
    if (token.start >= old.length - suffix) return [{...token, start: token.start + next.length - old.length}];
    return [];
  });
}

export function draftMentions(text: string, tokens: MentionToken[], peers: PeerSummary[] = [],
  friends?: Map<string, FriendRecord>, self?: string) {
  const ids = new Set<string>();
  const selected: [number, number][] = [];
  const isSelected = (pos: number) => selected.some(([start,end]) => pos >= start && pos < end);
  for (const {id, label, start} of tokens) {
    const end = start + label.length + 1;
    if (id && text.slice(start, end) === "@" + label && (!start || /\s/u.test(text[start-1])) &&
        (!text[end] || /[\s\p{P}]/u.test(text[end]))) {
      ids.add(id); selected.push([start,end]);
    }
  }
  // A pasted name is unambiguous only when exactly one current member owns it.
  const aliases = new Map<string, Set<string>>();
  for (const p of peers.filter(p => p.peer_id !== self)) {
    for (const name of [p.nickname, friends?.get(p.device_fp ?? "")?.note]) {
      if (!name || /^(?:all|所有人)$/iu.test(name)) continue;
      const owners = aliases.get(name) ?? new Set<string>();
      owners.add(p.peer_id);
      aliases.set(name, owners);
    }
  }
  const names = [...aliases.keys()].sort((a, b) => b.length - a.length);
  for (const match of text.matchAll(/(?:^|\s)@/gu)) {
    const start = match.index! + match[0].length;
    if (isSelected(start - 1)) continue;
    const name = names.find(n => text.startsWith(n, start) &&
      (!text[start+n.length] || /[\s\p{P}]/u.test(text[start+n.length])));
    const owners = name && aliases.get(name);
    if (name && owners && owners.size === 1) {
      for (const owner of owners) ids.add(owner);
      selected.push([start-1, start+name.length]);
    }
  }
  const all = [...text.matchAll(/(?:^|\s)(@(?:all|所有人))(?=$|[\s\p{P}])/giu)]
    .some(m => !isSelected(m.index! + m[0].indexOf("@")));
  return {mentions: [...ids], mentionAll: all};
}

export function mentioned(message: ChatMessageEvent, self: string) {
  return message.from_peer_id !== self && (message.mention_all || !!message.mentions?.includes(self));
}
