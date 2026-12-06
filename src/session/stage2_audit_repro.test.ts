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

// Null-rendering React host. Only the browser and IPC boundaries are simulated.
function mount(t, read, ipc = () => []) {
  const doc = Object.assign(new EventTarget(), { nodeType: 9 });
  globalThis.window = Object.assign(new EventTarget(), {
    document: doc, crypto: globalThis.crypto, HTMLIFrameElement: class {}, setInterval, clearInterval,
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(Object.assign(new EventTarget(), { nodeType: 1, tagName: "DIV", ownerDocument: doc }));
  mockIPC(ipc, { shouldMockEvents: true });
  function Probe() { read(); return null; }
  t.after(async () => {
    await act(async () => root.unmount());
    clearMocks();
    delete globalThis.window;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  });
  return () => act(async () => root.render(createElement(Probe)));
}

const event = (name, payload) => act(async () => { await emit(name, payload); });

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
