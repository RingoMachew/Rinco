import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { act, Children, createElement, isValidElement } from "react";
import { createRoot } from "react-dom/client";
import { buildSync } from "esbuild";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { useSession } from "./useSession.ts";
import { useVoice } from "../voice/useVoice.ts";
import { useSpeakingMembers } from "../voice/speaking.ts";

// Null-rendering React host. Only the browser and IPC boundaries are simulated.
function mount(t, read, ipc = () => []) {
  const doc = Object.assign(new EventTarget(), { nodeType: 9 });
  globalThis.window = Object.assign(new EventTarget(), {
    document: doc, crypto: globalThis.crypto, HTMLIFrameElement: class {}, setInterval, clearInterval,
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(Object.assign(new EventTarget(), { nodeType: 1, tagName: "DIV", ownerDocument: doc }));
  mockIPC(ipc, { shouldMockEvents: true });
  function Probe() { return read() ?? null; }
  t.after(async () => {
    await act(async () => root.unmount());
    clearMocks();
    delete globalThis.window;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  });
  return () => act(async () => root.render(createElement(Probe)));
}

const event = (name, payload) => act(async () => { await emit(name, payload); });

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

function findProps(node, predicate) {
  if (!isValidElement(node)) return;
  if (predicate(node.props)) return node.props;
  return Children.toArray(node.props.children).map(child => findProps(child, predicate)).find(Boolean);
}

function component(path, name) {
  const code = buildSync({ entryPoints: [path], write: false,
    bundle: true, packages: "external", platform: "node", format: "cjs", jsx: "automatic" });
  const mod = { exports: {} };
  new Function("module", "exports", "require", code.outputFiles[0].text)(mod, mod.exports, createRequire(import.meta.url));
  return mod.exports[name];
}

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
  let tree;
  const render = mount(t, () => {
    tree = View({ roomState: room, stats: { peerStats: [], iceConnectionState: "new" },
      networkStatus: { ok: true }, adapters: [], iceRestartState: {status: "idle"}, theme: {} });
  });
  const dialog = () => findProps(tree, p => p.metrics && typeof p.onClose === "function");
  await render();
  await act(async () => findProps(tree, p => p.children === "Report Issue").onClick());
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

// Render the application hooks, navigation and actual modal form. Stub only desktop/media APIs.
async function handoverApp(t, ipc = () => [], renderScreens) {
  const App = component("src/ui/RincoApp.tsx", "RincoApp");
  const Modal = component("src/ui/modals/HandoverModal.tsx", "HandoverModal");
  const calls = [], tracks = [], connections = [];
  let tree, dialog;
  function Form(props) { dialog = Modal(props); return null; }
  const render = mount(t, () => {
    tree = App();
    if (renderScreens) return createElement(tree.type, { language: tree.props.language }, renderScreens(tree));
    const props = findProps(tree, p => typeof p.onRequest === "function");
    dialog = null;
    return props && createElement(Form, props);
  }, (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "cmd_request_handover") return "transfer";
    if (cmd === "cmd_get_stress_config") return null;
    return ipc(cmd, args);
  });
  globalThis.document = Object.assign(new EventTarget(), { documentElement: { setAttribute() {} }, createElement: () => ({ pause() {}, remove() {} }) });
  globalThis.RTCPeerConnection = class {
    constructor() { connections.push(this); }
    connectionState = "new";
    addTrack() { return { replaceTrack: async () => {} }; }
    async getStats() { return new Map(); }
    close() { this.connectionState = "closed"; }
  };
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: Object.assign(new EventTarget(), {
    enumerateDevices: async () => [],
    getUserMedia: async () => {
      const track = { readyState: "live", stop() { this.readyState = "ended"; } };
      tracks.push(track);
      return { getAudioTracks: () => [track] };
    },
  }) });
  t.after(() => { delete globalThis.document; delete globalThis.RTCPeerConnection; delete navigator.mediaDevices; });
  await render();
  const props = pred => findProps(tree, pred);
  const idle = props(p => p.activeView).roomState;
  const peer = (id, role, nickname) => ({ peer_id: id, role, nickname, capabilities: ["host_handover_v1"] });
  const room = { ...idle, active: true, role: "host", mode: "persistent", host_instance_id: "old",
    channel_id: "channel", local_peer_id: "a", peers: [peer("a", "host", "Alpha"), peer("b", "peer", "Bot-01")] };
  const submit = () => act(async () => findProps(dialog, p => p.onSubmit).onSubmit({ preventDefault() {} }));
  return { calls, props, tracks, connections, idle, room, submit, field: pred => findProps(dialog, pred) };
}

test("deleting a dormant channel clears both stores, protects the active room and returns to Quick Call", async t => {
  const app = await handoverApp(t);
  const data = new Map();
  window.localStorage = { setItem: (key, value) => data.set(key, value), getItem: key => data.get(key) ?? null };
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
  assert.equal(app.props(p => p.activeView).activeView.kind, "quick-call");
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
  const screens = {};
  // Render the real components beneath the app's provider; only the HTML host is omitted.
  function Inspect({ element }) {
    screens[element.type.name] = element.type(element.props);
    return null;
  }
  function inspectChildren(node) {
    if (!isValidElement(node)) return [];
    if (["VoiceRoomView", "SettingsModal", "Sidebar"].includes(node.type.name)) {
      return [createElement(Inspect, { key: node.type.name, element: node })];
    }
    return Children.toArray(node.props.children).flatMap(inspectChildren);
  }
  const app = await handoverApp(t, cmd => {
    if (cmd === "cmd_set_max_members") throw new Error("room_full");
    return [];
  }, inspectChildren);
  await event("room://state", { ...app.room, mode: "ephemeral" });
  await act(async () => app.props(p => p.onSetMaxMembers).onSetMaxMembers(8));
  await act(async () => app.props(p => p.onOpenSettings).onOpenSettings());
  const room = app.props(p => p.activeView).roomState;
  const pcs = [...app.connections], tracks = [...app.tracks];
  assert.ok(pcs.length && tracks.length);
  const hasText = (screen, text) => findProps(screens[screen], p => p.children === text);
  assert.ok(hasText("VoiceRoomView", "Transfer Host"));
  assert.ok(hasText("SettingsModal", "Settings"));
  assert.ok(app.props(p => p.children === "Room is full"));
  const callIndex = app.calls.length;
  await act(async () => findProps(screens.Sidebar, p => p.children === "中文").onClick());
  assert.equal(document.documentElement.lang, "zh-CN");
  assert.ok(hasText("VoiceRoomView", "转移房主"));
  assert.ok(hasText("SettingsModal", "设置"));
  assert.ok(app.props(p => p.children === "房间人数已满"));
  assert.equal(app.calls.filter(c => c.cmd === "cmd_save_settings").at(-1).args.settings.language, "zh-CN");

  const appearance = findProps(screens.SettingsModal, p => p.onClick &&
    Children.toArray(p.children).some(el => isValidElement(el) && el.props.children === "快捷键与外观"));
  await act(async () => appearance.onClick());
  await act(async () => findProps(screens.SettingsModal, p => p.value === "zh-CN").onChange({ target: { value: "en" } }));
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
