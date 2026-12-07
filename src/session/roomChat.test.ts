import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import { event, mountScreens } from "./appTestHarness.mjs";

test("room chat sends Emoji, counts unread once, bounds history and preserves the voice connection", async t => {
  const app = await mountScreens(t, ["VoiceRoomView", "ChatPanel", "EmojiPicker"], () => []);
  const room = {...app.room, mode: "ephemeral"};
  await event("room://state", room);
  const [pc] = app.connections;
  assert.ok(pc);
  const chat = () => app.props(p => p.chat).chat;
  const toggle = () => act(async () => app.button("VoiceRoomView", "Chat").onClick());
  const msg = (id, from = "b", host = "old") => event("room://chat", {
    host_instance_id: host, id: String(id), from_peer_id: from, from_nickname: "Bravo",
    ts: "2026-12-07T00:00:00Z", text: "hello",
  });
  await msg(1); await msg(1); await msg(2, "a"); await msg(3, "b", "previous");
  assert.equal(chat().unreadCount, 1);
  assert.equal(chat().messages.length, 2);
  await toggle();
  assert.equal(chat().unreadCount, 0);
  await act(async () => app.find("EmojiPicker", p => p["aria-label"] === "Emoji" && p.onClick).onClick());
  await act(async () => app.button("EmojiPicker", "🎮").onClick());
  assert.equal(app.find("ChatPanel", p => p.onKeyDown).value, "🎮");
  await act(async () => app.button("ChatPanel", "Send").onClick());
  assert.deepEqual(app.calls.filter(c => c.cmd === "cmd_send_chat_message").map(c => c.args), [{text:"🎮"}]);
  await toggle();
  for (let i = 3; i <= 204; i++) await msg(i);
  assert.equal(chat().messages.length, 200);
  assert.equal(chat().messages[0].id, "5");
  assert.equal(chat().unreadCount, 202);
  assert.deepEqual(app.connections, [pc]);
  assert.notEqual(pc.connectionState, "closed");
  await event("room://state", {...room, host_instance_id:"next"});
  assert.equal(chat().messages.length, 0);
  await msg(1, "b", "next");
  await event("room://state", app.idle);
  await event("room://state", room);
  assert.equal(chat().unreadCount, 0);
  assert.equal(chat().messages.length, 0);
});
