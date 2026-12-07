import assert from "node:assert/strict";
import test from "node:test";
import { act, Children, createElement, isValidElement } from "react";
import { event, findProps, mountApp } from "./appTestHarness.mjs";

const device = "b".repeat(64);
const record = { device_fp: device, nickname: "Bravo", note: "", preferred_volume: 1,
  added_at: "2026-01-01T00:00:00Z", last_seen_at: null };
const click = control => act(async () => control.onClick());
const change = (control, value) => act(async () => control.onChange({target: {value, checked: value}}));
const submit = control => act(async () => control.onSubmit({preventDefault() {}}));

async function setup(t, ipc) {
  // Inspect real React screen/row components while mocking only the native boundaries.
  const screens = new Map();
  const names = ["Sidebar", "FriendsView", "FriendRow", "VoiceRoomView", "FriendRequests", "FriendBypassToggle", "SettingsModal"];
  function inspect(node) {
    if (Array.isArray(node)) return node.flatMap(inspect);
    if (!isValidElement(node)) return [];
    if (names.includes(node.type.name)) {
      return [createElement(Screen, {key: node.type.name + (node.key ?? ""), node})];
    }
    return Children.toArray(node.props.children).flatMap(inspect);
  }
  function Screen({node}) {
    const content = node.type(node.props);
    screens.set(node.type.name, createElement("div", null, content));
    return inspect(content);
  }
  const app = await mountApp(t, ipc, inspect);
  const find = (screen, predicate) => findProps(screens.get(screen), predicate);
  const button = (screen, label) => find(screen, p => p.onClick && Children.toArray(p.children)
    .some(c => c === label || (isValidElement(c) && c.props.children === label)));
  return {...app, find, button};
}

test("friend directory copies the current card, adds by card, saves note and volume, and confirms removal", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  let stored = [], nickname = "Alpha", clipboard;
  const app = await setup(t, (cmd, args) => {
    switch (cmd) {
      case "cmd_get_my_friend_card": return {device_fp: "a".repeat(64), card: "rncf:" + nickname};
      case "cmd_save_settings": nickname = args.settings.nickname; return;
      case "cmd_load_friends": return stored;
      case "cmd_add_friend_by_card":
        if (args.card !== "rncf:Bravo") throw new Error("Invalid friend card");
        stored = [record]; return record;
      case "cmd_update_friend":
        stored = [{...stored[0], note: args.note ?? stored[0].note, preferred_volume: args.preferredVolume ?? stored[0].preferred_volume}];
        return stored[0];
      case "cmd_remove_friend": stored = []; return;
      default: return [];
    }
  });
  Object.defineProperty(navigator, "clipboard", {configurable: true, value: {writeText: async s => { clipboard = s; }}});
  t.after(() => {delete navigator.clipboard;});
  await click(app.button("Sidebar", "Friends"));
  const copy = () => app.button("FriendsView", "Copy friend card");
  await click(copy());
  assert.equal(clipboard, "rncf:Alpha");
  assert.ok(app.button("FriendsView", "Copied"));
  await act(async () => app.props(p => p.onSaveNickname).onSaveNickname("Ace"));
  await click(copy());
  assert.equal(clipboard, "rncf:Ace");
  const add = async code => {
    await change(app.find("FriendsView", p => p.placeholder === "Paste an rncf: friend card"), code);
    await submit(app.find("FriendsView", p => p.onSubmit));
  };
  await add("broken");
  assert.ok(app.props(p => p.children === "Invalid or altered friend card. Ask for a fresh copy."));
  await add("  rncf:Bravo  ");
  assert.ok(app.find("FriendRow", p => p.children === "Bravo"));
  await change(app.find("FriendRow", p => p.maxLength === 32), "Squad");
  await submit(app.find("FriendRow", p => p.onSubmit));
  assert.equal(stored[0].note, "Squad");
  await change(app.find("FriendRow", p => p.type === "range"), "1.75");
  await act(async () => t.mock.timers.tick(300));
  assert.equal(stored[0].preferred_volume, 1.75);
  await click(app.button("FriendRow", "Remove friend"));
  assert.equal(stored.length, 1);
  await click(app.button("FriendRow", "Remove friend"));
  assert.equal(stored.length, 0);
  assert.ok(app.find("FriendsView", p => p.children === "Your saved friends will appear here."));
});

test("live friend consent, preferred gain and host bypass controls preserve the existing mesh", async t => {
  t.mock.timers.enable({apis: ["setTimeout"]});
  let rows = [{...record, note: "Squad", preferred_volume: 0.65}];
  const other = "c".repeat(64);
  const app = await setup(t, (cmd, args) => {
    if (cmd === "cmd_load_friends") return rows;
    if (cmd === "cmd_send_friend_request") return "out";
    if (cmd === "cmd_update_friend") {
      rows = rows.map(r => r.device_fp === args.deviceFp ? {...r, preferred_volume: args.preferredVolume} : r);
      return rows[0];
    }
    if (cmd === "cmd_respond_friend_request" && args.accepted)
      rows = [...rows, {...record, device_fp: other, nickname: "Charlie"}];
    return [];
  });
  const peers = app.room.peers.map((p, i) => ({...p, device_fp: i ? device : "a".repeat(64), capabilities: ["friends_v1"]}));
  peers.push({...peers[1], peer_id: "c", nickname: "Charlie", device_fp: other});
  const room = {...app.room, mode: "ephemeral", peers};
  await event("room://state", room);
  const pcs = [...app.connections], tracks = [...app.tracks];
  assert.equal(pcs.length, 2);
  assert.ok(app.find("VoiceRoomView", p => p.children === "Friend"));
  assert.ok(app.find("VoiceRoomView", p => p.children === "Squad"));
  const slider = () => app.find("VoiceRoomView", p => p["aria-label"]?.includes("Squad"));
  assert.equal(slider().value, 0.65);
  await click(app.button("VoiceRoomView", "Add Friend"));
  assert.equal(app.button("VoiceRoomView", "Pending").disabled, true);
  assert.deepEqual(app.calls.find(c => c.cmd === "cmd_send_friend_request").args, {to: "c"});
  const request = {to: "a", from: "c", from_device_fp: other, from_nickname: "Charlie", host_instance_id: "old", request_id: "incoming"};
  await event("room://friend-response", {...request, request_id: "out", accepted: false});
  assert.ok(app.button("VoiceRoomView", "Add Friend"));
  await event("room://friend-request", request);
  await event("room://friend-request", request);
  assert.equal(app.props(p => p.activeView).friendRequestCount, 1);
  const loads = () => app.calls.filter(c => c.cmd === "cmd_load_friends").length;
  const before = loads();
  await click(app.button("FriendRequests", "Accept"));
  assert.deepEqual(app.calls.find(c => c.cmd === "cmd_respond_friend_request").args, {requestId: "incoming", to: "c", accepted: true});
  assert.equal(app.props(p => p.activeView).friendRequestCount, 0);
  assert.ok(loads() > before);
  await change(slider(), "1.25");
  await change(slider(), "1.5");
  const beforeResponse = loads();
  await event("room://friend-response", {...request, accepted: true});
  assert.ok(loads() > beforeResponse);
  assert.equal(slider().value, 1.5, "a list refresh must not reset an active drag");
  await act(async () => t.mock.timers.tick(299));
  assert.ok(!app.calls.some(c => c.cmd === "cmd_update_friend"));
  await act(async () => t.mock.timers.tick(1));
  assert.deepEqual(app.calls.filter(c => c.cmd === "cmd_update_friend").map(c => c.args.preferredVolume), [1.5]);
  await change(app.find("FriendBypassToggle", p => p.type === "checkbox"), true);
  assert.deepEqual(app.calls.find(c => c.cmd === "cmd_set_friends_bypass").args, {enabled: true});
  assert.equal(app.calls.filter(c => c.cmd === "cmd_save_settings").at(-1).args.settings.allow_friends_password_bypass, true);
  assert.deepEqual(app.connections, pcs);
  assert.ok(pcs.every(pc => pc.connectionState !== "closed"));
  assert.deepEqual(app.tracks, tracks);
  assert.ok(tracks.length && tracks.every(track => track.readyState === "live"));
});

test("pending friend requests clear on peer departure, host replacement and room stop", async t => {
  const app = await setup(t, cmd => cmd === "cmd_send_friend_request" ? "out" : []);
  const peers = app.room.peers.map(p => ({...p, device_fp: p.peer_id === "b" ? device : "a".repeat(64), capabilities: ["friends_v1"]}));
  const room = {...app.room, peers, mode: "ephemeral"};
  const req = {to: "a", from: "b", from_device_fp: device, from_nickname: "Bravo", host_instance_id: "old", request_id: "one"};
  await event("room://state", room);
  await click(app.button("VoiceRoomView", "Add Friend"));
  await event("room://friend-request", req);
  await event("room://state", {...room, peers: peers.slice(0, 1)});
  assert.equal(app.props(p => p.activeView).friendRequestCount, 0);
  await event("room://state", room);
  assert.ok(app.button("VoiceRoomView", "Add Friend"));
  await event("room://friend-request", req);
  await event("room://state", {...room, host_instance_id: "next"});
  await event("room://friend-request", req);
  assert.equal(app.props(p => p.activeView).friendRequestCount, 0);
  await event("room://friend-request", {...req, host_instance_id: "next"});
  assert.equal(app.props(p => p.activeView).friendRequestCount, 1);
  await event("room://state", app.idle);
  assert.equal(app.props(p => p.activeView).friendRequestCount, 0);
});

test("early friend responses clear only the matching outgoing request and expired requests can be retried", async t => {
  t.mock.timers.enable({apis: ["Date", "setTimeout"]});
  let ack = Promise.withResolvers();
  const app = await setup(t, cmd => cmd === "cmd_send_friend_request" ? ack.promise : []);
  const peers = app.room.peers.map(p => ({...p, device_fp: p.peer_id === "b" ? device : "a".repeat(64), capabilities: ["friends_v1"]}));
  await event("room://state", {...app.room, peers, mode: "ephemeral"});
  const response = {to: "a", from: "b", from_device_fp: device, from_nickname: "Bravo", host_instance_id: "old", accepted: false};
  await click(app.button("VoiceRoomView", "Add Friend"));
  await event("room://friend-response", {...response, request_id: "other"});
  await act(async () => ack.resolve("out"));
  assert.equal(app.button("VoiceRoomView", "Pending").disabled, true);
  await act(async () => t.mock.timers.tick(120_001));
  ack = Promise.withResolvers();
  await click(app.button("VoiceRoomView", "Add Friend"));
  await event("room://friend-response", {...response, request_id: "next"});
  await act(async () => ack.resolve("next"));
  assert.ok(app.button("VoiceRoomView", "Add Friend"));
});

test("settings saves the local bypass preference while idle and rolls back a failed save", async t => {
  let fail = true;
  const app = await setup(t, cmd => {
    if (cmd === "cmd_save_settings" && fail) throw new Error("disk unavailable");
    return [];
  });
  await act(async () => app.props(p => p.onOpenSettings).onOpenSettings());
  await click(app.button("SettingsModal", "Network & Security"));
  const toggle = () => app.find("FriendBypassToggle", p => p.type === "checkbox");
  assert.equal(toggle().checked, false);
  await change(toggle(), true);
  assert.equal(toggle().checked, false);
  fail = false;
  await change(toggle(), true);
  assert.equal(toggle().checked, true);
  assert.equal(app.calls.filter(c => c.cmd === "cmd_save_settings").at(-1).args.settings.allow_friends_password_bypass, true);
  assert.ok(!app.calls.some(c => c.cmd === "cmd_set_friends_bypass"));
});
