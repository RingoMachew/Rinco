import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { component, event, findProps, mount, mountApp, mountScreens } from "./appTestHarness.mjs";
import { useSoundEffects } from "../voice/soundEffects.ts";

test("idle preview and join cue survive entry and sink rejection, and leave releases audio", async t => {
  const contexts = [];
  class SoundContext {
    closed = false;
    currentTime = 1;
    starts = [];
    ends = [];
    constructor() { contexts.push(this); }
    async close() { this.closed = true; }
    async resume() {}
    async setSinkId() { throw Error("device unavailable"); }
    createOscillator() {
      return { frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {}, start: time => this.starts.push(time), stop: time => this.ends.push(time) };
    }
    createGain() { return { connect() {}, gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {},
      linearRampToValueAtTime: value => {this.peak = value;} } }; }
  }
  globalThis.AudioContext = SoundContext;
  t.after(() => { delete globalThis.AudioContext; });
  let room = {active: false, peers: [], host_instance_id: ""}, preview;
  const render = mount(t, () => { preview = useSoundEffects(room, true, null, "missing-sink", 1); });
  await render();
  await act(async () => preview());
  room = {...room, active: true, channel_id: "channel", local_peer_id: "me", host_instance_id: "host"};
  await render();
  assert.equal(contexts.length, 1);
  const [ctx] = contexts;
  assert.deepEqual(ctx.starts, [1.04, 1.24, 1.04, 1.24]);
  assert.equal(ctx.ends[1], 1.49);
  assert.ok(!ctx.closed && ctx.peak === 0.55);
  room = {...room, active: false};
  await render();
  assert.ok(contexts.every(c => c.closed));
});

test("custom cues share a decode and rebuild it on filename or context changes", async t => {
  let reads = 0, decodes = 0, played = 0, revision = 0, preview, name = "first.wav";
  const contexts = [];
  globalThis.AudioContext = class {
    state = "running";
    currentTime = 0;
    constructor() { contexts.push(this); }
    async close() { this.state = "closed"; }
    async resume() { assert.notEqual(this.state, "closed"); }
    async decodeAudioData() { decodes++; return {}; }
    createGain() { return {connect(){}, gain:{}}; }
    createBufferSource() { return {connect(){}, start(){ played++; }}; }
  };
  t.after(() => { delete globalThis.AudioContext; });
  const room = {active:false, peers:[]};
  const render = mount(t, () => { preview = useSoundEffects(room, true, name, null, 1, revision); }, cmd => {
    assert.equal(cmd, "cmd_load_custom_sound"); reads++; return new ArrayBuffer(8);
  });
  await render();
  await Promise.all([preview(), preview()]);
  assert.deepEqual([contexts.length, reads, decodes, played], [1, 1, 1, 2]);
  name = "second.wav";
  await render();
  await preview();
  await contexts[0].close();
  await preview();
  assert.deepEqual([contexts.length, reads, decodes, played], [2, 3, 3, 4]);
  revision++;
  await render();
  await preview();
  assert.deepEqual([contexts.length, reads, decodes, played], [2, 4, 4, 5]);
});

test("starting a dormant channel preserves its ID and peers cache the broadcast name", async t => {
  let room;
  const app = await mountApp(t, (cmd, args) => {
    if (cmd === "cmd_list_adapters") return [{ip: "127.0.0.1", is_up: true}];
    if (cmd === "cmd_start_host") {
      room = {...app.room, channel_id: args.channelId, channel_name: args.channelName};
      return room;
    }
    if (cmd === "cmd_load_recent_rooms" && room) return [{...room, host:"127.0.0.1", port: 9000}];
    return [];
  });
  const storage = new Map();
  window.localStorage = {setItem: (k,v) => storage.set(k,v), getItem: k => storage.get(k)};
  await act(async () => app.props(p => p.onSelectView).onSelectView({kind:"channels"}));
  await act(async () => app.props(p => p.onCreate).onCreate("Team", "", false, 0));
  const dormant = app.props(p => p.onStartAsHost);
  assert.match(dormant.channel.channelId, /^ch_[0-9a-f]{16}$/);
  await act(async () => dormant.onStartAsHost(dormant.channel, ""));
  assert.equal(room.channel_id, dormant.channel.channelId);
  assert.equal(room.channel_name, "Team");
  assert.equal(app.props(p => p.activeView).channels.length, 1);
  await event("room://state", {...room, role: "peer", channel_name: "TEST", password_protected: true, generation: 2});
  assert.equal(app.props(p => p.onLeaveRoom).channelDisplayName, "TEST");
  assert.equal(app.props(p => p.activeView).channels[0].name, "TEST");
  const cached = JSON.parse(storage.get("rinco.local_channels.v1"))[0];
  assert.equal(cached.name, "TEST");
  assert.equal(cached.passwordProtected, true);
});

test("host leave offers cancel, transfer and direct departure only when other members are online", async t => {
  const app = await mountApp(t);
  const active = {...app.room, mode:"ephemeral"};
  const leave = () => act(async () => app.props(p => p.onLeaveRoom).onLeaveRoom());
  const dialog = () => app.props(p => p.role === "alertdialog");
  const choose = label => act(async () => findPropsInDialog(label).onClick());
  function findPropsInDialog(label) { return app.props(p => p.onClick && p.children === label); }
  await event("room://state", active);
  await leave();
  assert.ok(dialog());
  await choose("Cancel");
  assert.ok(!dialog());
  await leave();
  await choose("Transfer Host");
  assert.ok(app.props(p => p.onRequest));
  await act(async () => app.props(p => p.onRequest).onCancel());
  await leave();
  assert.equal(app.calls.filter(c => c.cmd === "cmd_stop_room").length, 0);
  await choose("Leave Anyway");
  for (const [i, overrides] of [{peers: active.peers.slice(0,1)}, {role: "peer"}].entries()) {
    await event("room://state", {...active, ...overrides, host_instance_id: "new" + i});
    await leave();
    assert.ok(!dialog());
  }
  assert.equal(app.calls.filter(c => c.cmd === "cmd_stop_room").length, 3);
});

test("manual Quick Call and dormant reconnect retain the stress nickname", async t => {
  const channelId = "ch_0123456789abcdef";
  const app = await mountApp(t, cmd => {
    if (cmd === "cmd_join_room") return {...app.room, channel_id: channelId};
    if (cmd === "cmd_load_recent_rooms") return [{channel_id: channelId, mode: "persistent",
      invite_code: "invite", host: "127.0.0.1", port: 9000}];
    return [];
  }, undefined, {nickname: "Bot-01"});
  await act(async () => app.props(p => p.onJoinRoom).onJoinRoom("invite", ""));
  await event("room://state", app.idle);
  const dormant = app.props(p => p.onReconnectLastHost);
  await act(async () => dormant.onReconnectLastHost(dormant.channel, ""));
  assert.deepEqual(app.calls.filter(c => c.cmd === "cmd_join_room").map(c => c.args.nickname),
    ["Bot-01", "Bot-01"]);
});

for (const passwordProtected of [true, undefined]) {
  test(`saved channel password confirmation with protection ${passwordProtected}`, async t => {
    const Channels = component("src/ui/home/ChannelsView.tsx", "ChannelsView");
    const Dormant = component("src/ui/home/DormantChannelView.tsx", "DormantChannelView");
    const channel = { channelId: "ch_0123456789abcdef", name: "Team", passwordProtected };
    const started = [];
    let screen, selected;
    function List() {
      screen = Channels({channels: [channel], adapters: [], maxMembers: 4, onEnter: id => { selected = id; },
        onStart: () => assert.fail("protected channel started from list")});
      return null;
    }
    function Detail() {
      screen = Dormant({channel, onStartAsHost: async (_, password) => started.push(password)});
      return null;
    }
    const render = mount(t, () => createElement(selected ? Detail : List));
    await render();
    await act(async () => findProps(screen, p => p.children === "Open room").onClick());
    assert.equal(selected, channel.channelId);
    await render();
    const start = () => findProps(screen, p => p.children === "Start as Host");
    const checkbox = () => findProps(screen, p => p.type === "checkbox");
    const changePassword = value => act(async () => findProps(screen, p => p.type === "password").onChange({target:{value}}));
    assert.ok(start().disabled);
    await act(async () => checkbox().onChange({target:{checked:true}}));
    assert.ok(!start().disabled);
    await changePassword("fixture");
    await changePassword("");
    assert.equal(checkbox().checked, false);
    assert.ok(start().disabled);
    await act(async () => checkbox().onChange({target:{checked:true}}));
    await act(async () => start().onClick());
    assert.deepEqual(started, [""]);
  });
}

test("global network notices float above the main content and remain dismissible", async t => {
  const app = await mountApp(t);
  await event("network://status", { ok: false, reason: "offline" });
  const overlay = app.props(p => p.className?.includes("pointer-events-none absolute"));
  assert.ok(overlay.className.includes("[&>div]:pointer-events-auto"));
  const dismiss = app.props(p => p.onClick && p.children === "Dismiss");
  assert.ok(dismiss);
  await act(async () => dismiss.onClick());
  assert.ok(!app.props(p => p.onClick && p.children === "Dismiss"));
});

test("a protected handover requires a password or fresh explicit public consent", async t => {
  const app = await mountApp(t);
  await event("room://state", {...app.room, role: "peer", local_peer_id: "b"});
  await event("room://handover", {status: "incoming_request", handover_id: "transfer", channel_id: "channel",
    max_members: 4, mode: "persistent", password_protected: true});
  const accept = () => app.calls.filter(c => c.cmd === "cmd_accept_handover");
  const password = value => act(async () => app.field(p => p.type === "password").onChange({target: {value}}));
  const check = () => act(async () => app.field(p => p.type === "checkbox").onChange({target: {checked: true}}));
  await app.submit();
  assert.equal(accept().length, 0);
  await check();
  await password("secret");
  await password("   ");
  assert.equal(app.field(p => p.type === "checkbox").checked, false);
  await app.submit();
  assert.equal(accept().length, 0);
  await check();
  await app.submit();
  assert.equal(accept().length, 1);
});

test("desktop close requests support cancel, default quit and remembered minimize in settings", async t => {
  const app = await mountScreens(t, ["Sidebar", "CloseConfirmModal", "SettingsModal"]);
  const close = () => event("desktop://close-requested", null);
  const click = p => act(async () => p.onClick());
  const calls = () => app.calls.filter(c => c.cmd === "cmd_confirm_close");
  await close();
  assert.equal(app.find("CloseConfirmModal", p => p.type === "checkbox").checked, false);
  await click(app.button("CloseConfirmModal", "Cancel"));
  assert.equal(calls().length, 0);
  await close();
  await act(async () => app.find("CloseConfirmModal", p => p.onSubmit).onSubmit({preventDefault() {}}));
  assert.deepEqual(calls()[0].args, {action: "quit", remember: false});
  await close();
  await act(async () => app.find("CloseConfirmModal", p => p.type === "checkbox").onChange({target: {checked: true}}));
  await click(app.button("CloseConfirmModal", "Minimize to Tray"));
  assert.deepEqual(calls()[1].args, {action: "minimize", remember: true});
  await click(app.find("Sidebar", p => p["aria-label"] === "Edit profile picture"));
  let previous = "minimize";
  for (const value of ["quit", "ask", "minimize"]) {
    const select = app.find("SettingsModal", p => p.onChange && p.value === previous);
    await act(async () => select.onChange({target: {value}}));
    assert.equal(app.calls.filter(c => c.cmd === "cmd_save_settings").at(-1).args.settings.close_action, value);
    previous = value;
  }
});
