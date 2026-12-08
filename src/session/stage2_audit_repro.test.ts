import assert from "node:assert/strict";
import test from "node:test";
import { act, Children, createElement, isValidElement } from "react";
import { mount, event, findProps, component, mountScreens, mountApp as handoverApp } from "./appTestHarness.mjs";
import { useSession } from "./useSession.ts";
import { useVoice } from "../voice/useVoice.ts";
import { useSpeakingMembers } from "../voice/speaking.ts";

test("speaking sampler pauses while hidden, resumes on visibility and stops on leave", async t => {
  const doc = Object.assign(new EventTarget(), { hidden: false });
  globalThis.document = doc;
  t.after(() => { delete globalThis.document; });
  t.mock.timers.enable({ apis: ["setInterval"] });
  let samples = 0;
  const sample = () => { samples++; return 1; };
  const room = { active: true, host_instance_id: "host", local_peer_id: "me", peers: [{peer_id: "me"}] };
  let lit;
  const render = mount(t, () => { lit = useSpeakingMembers(room, false, sample); });
  await render();
  assert.ok(lit.has("me"));
  await act(async () => { doc.hidden = true; doc.dispatchEvent(new Event("visibilitychange")); });
  const before = samples;
  await act(async () => t.mock.timers.tick(1000));
  assert.equal(samples, before);
  assert.equal(lit.size, 0);
  await act(async () => { doc.hidden = false; doc.dispatchEvent(new Event("visibilitychange")); });
  assert.equal(samples, before + 1);
  room.active = false;
  await render();
  await act(async () => t.mock.timers.tick(1000));
  assert.equal(samples, before + 1);
});

test("a finished room's transfer timeout stays out of the next room", async t => {
  let session;
  const render = mount(t, () => { session = useSession(); }, cmd => cmd === "cmd_request_handover" ? "transfer-A" : []);
  await render();
  const room = { ...session.roomState, active: true, role: "host", channel_id: "A", host_instance_id: "host-A" };
  await event("room://state", room);
  await act(async () => session.requestHandover("member-A", true));
  await act(async () => session.stopRoom());
  await event("room://state", { ...room, channel_id: "B", host_instance_id: "host-B" });
  await event("room://handover", { status: "timeout", handover_id: "transfer-A" });
  assert.equal(session.roomState.host_instance_id, "host-B");
  assert.equal(session.handoverState.statusMessage, "", "room B has no transfer");
  await event("room://handover", { status: "rejected", handover_id: "transfer-A", reason: "Old room declined" });
  assert.equal(session.handoverState.statusMessage, "");
});

test("open handover picker keeps its sole eligible member selectable after a departure", async t => {
  const HandoverModal = component("src/ui/modals/HandoverModal.tsx", "HandoverModal");
  let peers = [{ peer_id: "A", nickname: "A" }, { peer_id: "B", nickname: "B" }];
  let tree;
  const render = mount(t, () => { tree = HandoverModal({ peers, busy: false }); });
  const submit = () => findProps(tree, p => p.children === "Send Transfer Request");
  await render();
  assert.equal(submit().disabled, false);
  peers = peers.slice(1);
  await render();
  assert.equal(submit().disabled, false, "B is online and is the only option");
});

test("an ordinary fractional frequency can be reported to the host", async t => {
  let session;
  const calls = [];
  const render = mount(t, () => { session = useSession(); }, cmd => { calls.push(cmd); return []; });
  await render();
  await event("room://state", { ...session.roomState, active: true, role: "peer",
    channel_id: "A", host_instance_id: "host-A", local_peer_id: "member-A" });
  await act(async () => session.sendMemberReport("Audio drops 1/2 the time", {
    rtt_ms: null, packet_loss_pct: null, jitter_ms: null, ice_state: "connected", media_path_status: "unverified",
  }));
  assert.ok(calls.includes("cmd_send_member_report"));
});

test("a delayed report send does not start a cooldown in a new room", async t => {
  const pending = Promise.withResolvers();
  let session;
  const render = mount(t, () => { session = useSession(); }, cmd => cmd === "cmd_send_member_report" ? pending.promise : []);
  await render();
  const room = { ...session.roomState, active: true, role: "peer", channel_id: "A", host_instance_id: "host-A", local_peer_id: "me" };
  await event("room://state", room);
  let send;
  await act(async () => { send = session.sendMemberReport("Latency", { ice_state: "connected", media_path_status: "unverified" }); });
  assert.equal(session.reportUnavailable, true);
  await event("room://state", { ...room, host_instance_id: "host-B", channel_id: "B" });
  await act(async () => { pending.resolve(); await send; });
  assert.equal(session.reportUnavailable, false);
});

test("lock while capture is pending keeps the acquired track muted through resume", async t => {
  const capture = Promise.withResolvers();
  const track = { readyState: "live", enabled: true, stop() {} };
  const devices = Object.assign(new EventTarget(), { getUserMedia: () => capture.promise, enumerateDevices: async () => [] });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: devices });
  t.after(() => { delete navigator.mediaDevices; });
  const log = () => {};
  const room = { active: true, channel_id: "A", local_peer_id: "me", peers: [] };
  let voice;
  const calls = [];
  const render = mount(t, () => { voice = useVoice(room, null, null, 1, 1, true, log); }, (cmd, args) => { calls.push({cmd, args}); });
  await render();
  assert.equal(voice.muted, false);
  await event("desktop://force-mute", { reason: "session_lock" });
  await act(async () => { capture.resolve({ getAudioTracks: () => [track] }); });
  await event("desktop://force-mute", { reason: "system_resume" });
  assert.equal(voice.muted, true);
  assert.equal(track.enabled, false);
  assert.equal(calls.filter(c => c.cmd === "cmd_update_voice_state").at(-1).args.isMicMuted, true);
});

test("an open report dialog is scoped to the current host instance", async t => {
  const View = component("src/ui/room/VoiceRoomView.tsx", "VoiceRoomView");
  let room = { active: true, role: "peer", mode: "persistent", channel_id: "same-channel",
    host_instance_id: "first-host", local_peer_id: "first-id", peers: [], last_rtt_ms: null };
  let tree, header;
  function Header({props}) {
    header = props.type(props.props);
    return null;
  }
  const render = mount(t, () => {
    tree = View({ roomState: room, chat: { chatOpen: false }, stats: { peerStats: [], iceConnectionState: "new" },
      networkStatus: { ok: true }, adapters: [], iceRestartState: {status: "idle"}, theme: {} });
    return createElement(Header, {props: Children.toArray(tree.props.children).find(el => el.type?.name === "VoiceRoomHeader")});
  });
  const dialog = () => findProps(tree, p => p.metrics && typeof p.onClose === "function");
  await render();
  await act(async () => findProps(header, p => p.children === "Report Issue").onClick());
  assert.ok(dialog());
  room = { ...room, host_instance_id: "second-host", local_peer_id: "second-id" };
  await render();
  assert.equal(Boolean(dialog()), false, "report dialog is still open for the new host");
});

test("Quick Call omits the Trusted label when history contains only a blank value", async t => {
  const View = component("src/ui/home/QuickCallView.tsx", "QuickCallView");
  let tree;
  const render = mount(t, () => {
    tree = View({ adapters: [], recentRooms: [{ channel_id: "channel", host: "127.0.0.1",
      port: 12000, mode: "persistent", last_used_at: "2026-01-01", trusted_fingerprints: [""] }] });
  });
  await render();
  const badge = findProps(tree, p => Array.isArray(p.children) && p.children.includes("Trusted"));
  assert.equal(Boolean(badge), false, "Trusted shown for a blank fingerprint");
});

test("deleting a dormant channel clears both stores, protects the active room and returns to Channels", async t => {
  const app = await handoverApp(t);
  const data = new Map();
  window.localStorage = { setItem: (key, value) => data.set(key, value), getItem: key => data.get(key) ?? null };
  await act(async () => app.props(p => p.onSelectView).onSelectView({kind:"channels"}));
  await act(async () => app.props(p => p.onCreate).onCreate("Team", "", false, 0));
  const { channel, onDelete } = app.props(p => p.onDelete);
  const key = "rinco.local_channels.v1";
  assert.equal(JSON.parse(data.get(key))[0].channelId, channel.channelId);
  await event("room://state", { ...app.room, channel_id: channel.channelId });
  await act(async () => onDelete(channel.channelId));
  assert.equal(app.calls.filter(c => c.cmd === "cmd_remove_recent_room").length, 0);
  assert.equal(JSON.parse(data.get(key)).length, 1);
  await event("room://state", app.idle);
  await act(async () => app.props(p => p.onDelete).onDelete(channel.channelId));
  assert.deepEqual(app.calls.find(c => c.cmd === "cmd_remove_recent_room").args, { channelId: channel.channelId });
  assert.deepEqual(JSON.parse(data.get(key)), []);
  assert.equal(app.props(p => p.activeView).activeView.kind, "channels");
});

test("diagnostics returns directly to either the active quick room or the active persistent channel", async t => {
  const app = await handoverApp(t);
  for (const mode of ["ephemeral", "persistent"]) {
    await event("room://state", { ...app.room, mode });
    await act(async () => app.props(p => p.activeView).onSelectView({ kind: "diagnostics" }));
    await act(async () => app.props(p => p.onBackToRoom).onBackToRoom());
    const expected = mode === "ephemeral" ? { kind: "quick-call" } : { kind: "channel", channelId: "channel" };
    assert.deepEqual(app.props(p => p.activeView).activeView, expected);
    assert.ok(app.props(p => p.onToggleMute));
  }
});

for (const idleFirst of [false, true]) {
test(`Leave room releases media and returns to Quick Call with idle delivered ${idleFirst ? "before" : "after"} migration`, async t => {
  const stopped = Promise.withResolvers();
  const app = await handoverApp(t, cmd => cmd === "cmd_stop_room" ? stopped.promise : []);
  await event("room://state", app.room);
  await act(async () => app.props(p => p.activeView).onSelectView({ kind: "channel", channelId: "channel" }));
  await act(async () => app.props(p => p.onTransferHost).onTransferHost());
  await act(async () => app.field(p => p.value === "stay").onChange({ target: { value: "leave" } }));
  await app.submit();
  assert.deepEqual(app.calls.find(c => c.cmd === "cmd_request_handover").args, { targetPeerId: "b", stayAsPeer: false });
  if (idleFirst) await event("room://state", app.idle);
  await event("room://handover", { status: "migrating", handover_id: "transfer", channel_id: "channel",
    from_host_instance_id: "old", stay_as_peer: false, invite_code: "successor" });
  assert.equal(app.calls.filter(c => c.cmd === "cmd_stop_room").length, 1);
  await event("room://state", app.idle);
  await event("room://state", app.room);
  await act(async () => stopped.resolve());
  await event("room://state", app.room);
  assert.equal(app.props(p => p.activeView).roomState.active, false);
  assert.equal(app.props(p => p.activeView).activeView.kind, "quick-call");
  assert.ok(app.props(p => p.onStartHost && p.onJoinRoom));
  assert.ok(app.props(p => p.role === "status" && p.children.includes("Host transferred. You left the room.")));
  assert.ok(app.tracks.length && app.tracks.every(t => t.readyState === "ended"));
  assert.ok(app.connections.length && app.connections.every(pc => pc.connectionState === "closed"));
  assert.ok(!app.calls.some(c => c.cmd === "cmd_join_room"));
});
}

test("accepting the transfer preserves the member's room nickname and republishes mute and deafen", async t => {
  const app = await handoverApp(t);
  const before = { ...app.room, role: "peer", local_peer_id: "b", mode: "ephemeral" };
  await event("room://state", before);
  const view = app.props(p => p.onToggleDeafen);
  await act(async () => { view.onToggleMute(); view.onToggleDeafen(); });
  await event("room://handover", { status: "incoming_request", handover_id: "transfer", channel_id: "channel",
    max_members: 4, mode: "ephemeral" });
  await app.submit();
  assert.equal(app.calls.find(c => c.cmd === "cmd_accept_handover").args.nickname, "Bot-01");
  const updates = () => app.calls.filter(c => c.cmd === "cmd_update_voice_state");
  const count = updates().length;
  await event("room://state", { ...before, signaling_reconnecting: true });
  assert.equal(updates().length, count);
  await event("room://state", { ...before, role: "host", host_instance_id: "successor", local_peer_id: "new-b" });
  assert.equal(updates().length, count + 1);
  assert.deepEqual(updates().at(-1).args, { isMicMuted: true, isDeafened: true });
});

test("transfer rejection, failure and timeout render the danger banner", async t => {
  const app = await handoverApp(t);
  await event("room://state", { ...app.room, mode: "ephemeral" });
  for (const status of ["rejected", "failed", "timeout"]) {
    await act(async () => app.props(p => p.onTransferHost).onTransferHost());
    await app.submit();
    await event("room://handover", { status, handover_id: "transfer", reason: "Member unavailable" });
    const banner = app.props(p => p.role === "alert" && p.className.includes("bg-danger-surface"));
    assert.match(banner.className, /border-danger-border text-danger-text/);
    assert.ok(banner.children.includes(status === "timeout" ? "Transfer request timed out." : "Member unavailable"));
  }
});

test("password migration releases input during the prompt and restores mute and deafen at the successor", async t => {
  let successor;
  const app = await handoverApp(t, cmd => cmd === "cmd_join_room" ? successor : []);
  const before = { ...app.room, role: "peer", local_peer_id: "b", mode: "ephemeral" };
  successor = { ...before, host_instance_id: "new", local_peer_id: "new-b", peers: [] };
  await event("room://state", before);
  const view = app.props(p => p.onToggleDeafen);
  await act(async () => { view.onToggleMute(); view.onToggleDeafen(); });
  await event("room://handover", { status: "migrating", handover_id: "transfer", channel_id: "channel",
    from_host_instance_id: "old", new_host_instance_id: "new", stay_as_peer: true, password_required: true,
    invite_code: "successor" });
  assert.ok(app.tracks.length && app.tracks.every(t => t.readyState === "ended"));
  await act(async () => app.field(p => p.type === "password").onChange({ target: { value: "fixture" } }));
  await app.submit();
  assert.equal(app.props(p => p.activeView).roomState.host_instance_id, "new");
  assert.deepEqual(app.calls.filter(c => c.cmd === "cmd_update_voice_state").at(-1).args,
    { isMicMuted: true, isDeafened: true });
});

test("a successful migrated join clears reconnect warnings and ignores alerts from the old host", async t => {
  const result = Promise.withResolvers();
  let session, joining;
  const render = mount(t, () => { session = useSession(); }, cmd => cmd === "cmd_join_room" ? result.promise : []);
  await render();
  const room = { ...session.roomState, active: true, role: "peer", host_instance_id: "old", channel_id: "channel" };
  await event("room://state", room);
  await act(async () => { joining = session.joinRoom("successor"); });
  const alert = { kind: "signaling_reconnecting", host_instance_id: "old", message: "Signaling reconnecting..." };
  await event("room://network-alert", alert);
  assert.equal(session.networkAlert.kind, alert.kind);
  await act(async () => { result.resolve({ ...room, host_instance_id: "new" }); await joining; });
  assert.equal(session.networkAlert, null);
  await event("room://network-alert", alert);
  await event("room://state", { ...room, signaling_reconnecting: true });
  assert.equal(session.networkAlert, null);
  assert.equal(session.roomState.host_instance_id, "new");
});

test("live language controls translate the room, open settings and existing error without replacing media", async t => {
  const app = await mountScreens(t, ["VoiceRoomView", "SettingsModal", "Sidebar"], cmd => {
    if (cmd === "cmd_set_max_members") throw new Error("room_full");
    return [];
  });
  await event("room://state", { ...app.room, mode: "ephemeral" });
  await act(async () => app.props(p => p.onSetMaxMembers).onSetMaxMembers(8));
  await act(async () => app.props(p => p.onOpenSettings).onOpenSettings());
  const room = app.props(p => p.activeView).roomState;
  const pcs = [...app.connections], tracks = [...app.tracks];
  assert.ok(pcs.length && tracks.length);
  const hasText = (screen, text) => app.find(screen, p => p.children === text);
  await act(async () => app.button("VoiceRoomHeader", "Room Settings").onClick());
  assert.ok(hasText("VoiceRoomView", "Transfer Host"));
  assert.ok(hasText("SettingsModal", "Settings"));
  assert.ok(app.props(p => p.children === "Room is full"));
  const callIndex = app.calls.length;
  const appearance = app.find("SettingsModal", p => p.onClick &&
    Children.toArray(p.children).some(el => isValidElement(el) && el.props.children === "Shortcuts & Theme"));
  await act(async () => appearance.onClick());
  await act(async () => app.find("SettingsModal", p => p.value === "en" && p.onChange).onChange({target: {value: "zh-CN"}}));
  assert.equal(document.documentElement.lang, "zh-CN");
  assert.ok(app.button("VoiceRoomHeader", "房间管理"));
  assert.ok(hasText("VoiceRoomView", "转移房主"));
  assert.ok(hasText("SettingsModal", "设置"));
  assert.ok(app.props(p => p.children === "房间人数已满"));
  assert.equal(app.calls.filter(c => c.cmd === "cmd_save_settings").at(-1).args.settings.language, "zh-CN");


  await act(async () => app.find("SettingsModal", p => p.value === "zh-CN").onChange({ target: { value: "en" } }));
  assert.equal(document.documentElement.lang, "en");
  assert.ok(hasText("SettingsModal", "Appearance Theme"), "the same tab stays open");
  assert.ok(hasText("VoiceRoomView", "Transfer Host"));
  assert.ok(app.props(p => p.children === "Room is full"));
  assert.deepEqual(app.calls.slice(callIndex).map(c => c.cmd), ["cmd_save_settings", "cmd_save_settings"]);
  assert.equal(app.props(p => p.activeView).roomState, room);
  assert.deepEqual(app.connections, pcs);
  assert.ok(pcs.every(pc => pc.connectionState !== "closed"));
  assert.deepEqual(app.tracks, tracks);
  assert.ok(tracks.every(track => track.readyState === "live"));
});

test("room management closes on outside click, Escape, transfer and host change", async t => {
  const app = await mountScreens(t, ["VoiceRoomView", "AvatarSettings", "FriendBypassToggle"]);
  const room = {...app.room, mode: "ephemeral"};
  await event("room://state", room);
  const trigger = () => app.button("VoiceRoomHeader", "Room Settings");
  const transfer = () => app.button("RoomManageMenu", "Transfer Host");
  const open = async () => {
    await act(async () => trigger().onClick());
    assert.equal(trigger()["aria-expanded"], true);
    assert.ok(app.find("RoomManageMenu", p => p.id === trigger()["aria-controls"] && !p.hidden));
  };
  const assertClosed = () => {
    assert.equal(trigger()["aria-expanded"], false);
    assert.equal(transfer(), undefined);
  };
  await open();
  assert.ok(app.find("FriendBypassToggle", p => p.type === "checkbox"));
  assert.equal(app.find("RoomManageMenu", p => p.channel === true), undefined);
  await act(async () => document.dispatchEvent(new Event("pointerdown")));
  assertClosed();
  await open();
  await act(async () => document.dispatchEvent(Object.assign(new Event("keydown"), {key: "Escape"})));
  assertClosed();
  await open();
  const connections = [...app.connections];
  assert.equal(transfer().disabled, false);
  await act(async () => transfer().onClick());
  assertClosed();
  assert.ok(app.props(p => p.onRequest));
  assert.ok(!app.calls.some(c => c.cmd === "cmd_request_handover"));
  assert.deepEqual(app.connections, connections);
  assert.ok(connections.every(pc => pc.connectionState !== "closed"));
  await act(async () => app.props(p => p.onRequest).onCancel());
  await open();
  const nextRoom = {...room, host_instance_id: "different"};
  await event("room://state", nextRoom);
  assertClosed();
  await event("room://state", {...nextRoom, peers: room.peers.slice(0, 1)});
  await open();
  assert.equal(transfer().disabled, true);
  assert.ok(transfer().title);
  await event("room://state", {...nextRoom, role: "peer", local_peer_id: "b"});
  assert.equal(trigger(), undefined);
});

test("dock device choices and level sliders stay available with chat open and preserve the mesh", async t => {
  const app = await mountScreens(t, ["VoiceRoomView", "ChatPanel"]);
  const sinks = [];
  document.createElement = () => ({pause() {}, remove() {}, async setSinkId(id) { sinks.push(id); }});
  const room = {...app.room, mode: "ephemeral"};
  const devices = [
    {deviceId: "mic", kind: "audioinput", label: "USB Microphone"},
    {deviceId: "output", kind: "audiooutput", label: "USB Headset"},
  ];
  navigator.mediaDevices.enumerateDevices = async () => devices;
  await event("room://state", room);
  const connections = [...app.connections];
  assert.ok(connections.length);
  const dock = label => app.find("VoiceDock", p => p["aria-label"] === label);
  await act(async () => dock("Chat").onClick());
  assert.ok(app.find("ChatPanel", p => p.id === dock("Chat")["aria-controls"]));
  await act(async () => dock("Refresh Devices").onClick());
  const control = label => app.find("VoiceDock", p => p["aria-label"] === label && p.onChange);
  const select = (label, value) => act(async () => control(label).onChange({target: {value}}));
  const slide = (label, valueAsNumber) => act(async () => control(label).onChange({target: {valueAsNumber}}));
  for (const [label, device] of [["Microphone", devices[0]], ["Speaker / Output", devices[1]]]) {
    assert.ok(Children.toArray(control(label).children).some(el => el.props?.value === device.deviceId));
    await select(label, device.deviceId);
    assert.equal(control(label).value, device.deviceId);
  }
  assert.ok(sinks.includes("output"));
  for (const [label, level] of [["Mic Input Gain", 1.6], ["Master Output Volume", 0.65]]) {
    assert.equal(control(label).max, 2);
    await slide(label, level);
    assert.equal(control(label)["aria-valuetext"], `${Math.round(level * 100)}%`);
  }
  assert.equal(dock("Chat")["aria-expanded"], true);
  assert.deepEqual(app.connections, connections);
  assert.ok(connections.every(pc => pc.connectionState !== "closed"));
});

test("lock before admission overrides default-open until explicit unmute after unlock", async t => {
  const devices = Object.assign(new EventTarget(), { enumerateDevices: async () => [],
    getUserMedia: async () => ({ getAudioTracks: () => [{ readyState: "live", stop() {} }] }) });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: devices });
  t.after(() => { delete navigator.mediaDevices; });
  let room = { active: false, channel_id: "", local_peer_id: "", peers: [] };
  let voice;
  const log = () => {};
  const render = mount(t, () => { voice = useVoice(room, null, null, 1, 1, true, log); });
  await render();
  await event("desktop://force-mute", { reason: "session_lock" });
  room = { ...room, active: true, channel_id: "A", local_peer_id: "me" };
  await render();
  await act(async () => voice.toggleMute());
  assert.equal(voice.muted, true);
  await event("desktop://mute-guard-released", { reason: "session_lock" });
  assert.equal(voice.muted, true);
  await act(async () => voice.toggleMute());
  assert.equal(voice.muted, false);
});

test("unlock while idle and leaving a guarded call both restore the next join default", async t => {
  const devices = Object.assign(new EventTarget(), { enumerateDevices: async () => [],
    getUserMedia: async () => ({ getAudioTracks: () => [{ readyState: "live", stop() {} }] }) });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: devices });
  t.after(() => { delete navigator.mediaDevices; });
  let room = { active: false, channel_id: "", local_peer_id: "", peers: [] };
  let voice;
  const log = () => {};
  const render = mount(t, () => { voice = useVoice(room, null, null, 1, 1, true, log); });
  await render();
  const lock = () => event("desktop://force-mute", { reason: "session_lock" });
  const unlock = () => event("desktop://mute-guard-released", { reason: "session_lock" });
  await lock();
  await unlock();
  room = { ...room, active: true, channel_id: "A", local_peer_id: "me" };
  await render();
  assert.equal(voice.muted, false);
  await lock();
  await unlock();
  assert.equal(voice.muted, true);
  room = { ...room, active: false };
  await render();
  room = { ...room, active: true, channel_id: "B" };
  await render();
  assert.equal(voice.muted, false);
});

test("expanded path details show one explanation for solo and offline rooms", async t => {
  const app = await mountScreens(t, ["VoiceRoomView"]);
  const solo = {...app.room, mode:"ephemeral", peers: app.room.peers.slice(0, 1)};
  await event("room://state", solo);
  const header = () => app.find("VoiceRoomView", p => p.onTogglePath);
  await act(async () => header().onTogglePath());
  function assertSummary() {
    const path = header().mediaPath;
    const summary = app.find("VoiceRoomView", p => Array.isArray(p.children) && p.children.includes(path.detail));
    assert.ok(summary);
    assert.ok(findProps(summary.children[0], p => Array.isArray(p.children) && p.children.includes(path.label)));
    assert.equal(app.find("VoiceRoomView", p => Array.isArray(p.children) &&
      p.children.some(child => child?.type === "strong" && child.props.children === "Bot-01")), undefined);
  }
  assertSummary();
  await event("room://state", {...app.room, mode:"ephemeral"});
  await event("network://status", {ok:false, reason:"offline"});
  assert.equal(header().mediaPath.status, "network_changed");
  assertSummary();
});
