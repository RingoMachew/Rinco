import test from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { cropAvatar } from "./avatarCrop.ts";
import { component, event, mount, mountScreens } from "./appTestHarness.mjs";

test("avatar cropping uses a centered square and reduces quality to the inclusive byte limit", async t => {
  const draws = [], qualities = [];
  const canvas = {getContext: () => ({drawImage: (...args) => draws.push(args.slice(1))}),
    toDataURL: (mime, quality) => {
      qualities.push(quality);
      return `data:${mime};base64,${"A".repeat(qualities.length === 1 ? 65540 : 65536)}`;
    }};
  globalThis.Image = class { naturalWidth = 640; naturalHeight = 480; async decode() {} };
  globalThis.document = {createElement: () => canvas};
  t.after(() => { delete globalThis.Image; delete globalThis.document; });
  const data = await cropAvatar(new File(["image"], "test.jpg", {type:"image/jpeg"}));
  assert.equal(Buffer.from(data, "base64").length, 49152);
  assert.deepEqual(draws, [[80, 0, 480, 480, 0, 0, 128, 128]]);
  assert.equal(canvas.width, 128);
  assert.equal(canvas.height, 128);
  assert.ok(qualities[1] < qualities[0]);
  assert.ok(await cropAvatar(new File(["image"], "avatar.webp")));
  globalThis.Image = class { naturalWidth = 0; naturalHeight = 0; async decode() {} };
  await assert.rejects(cropAvatar(new File(["x"], "empty.svg")), /invalidAvatar/);
  await assert.rejects(cropAvatar(new File(["x"], "note", {type:"text/plain"})), /invalidAvatar/);
});

test("Quick Call and Join Channel route invites before joining and preserve the broadcast name", async t => {
  const records = ["persistent", "ephemeral"].map(mode => ({
    mode, channel_id: mode, invite_code: mode, last_used_at: new Date().toISOString(),
    host: "127.0.0.1", port: 42, trusted_fingerprints: [],
  }));
  const app = await mountScreens(t, ["Sidebar", "QuickCallView", "CreateChannelModal"], (cmd, args) => {
    if (cmd === "cmd_load_recent_rooms") return records;
    if (cmd === "cmd_parse_invite") return { mode: args.inviteCode };
    if (cmd === "cmd_join_room") return {...app.room, role: "peer", channel_id: "persistent"};
    return [];
  });
  const saved = new Map();
  window.localStorage = {getItem: k => saved.get(k), setItem: (k,v) => saved.set(k,v)};
  const input = (screen, predicate, value) => act(async () => app.find(screen, predicate).onChange({target:{value}}));
  assert.deepEqual(app.props(p => p.onJoinRoom).recentRooms.map(r => r.mode), ["ephemeral"]);
  await input("QuickCallView", p => p.placeholder?.includes("lv2:"), "persistent");
  await act(async () => app.find("QuickCallView", p => p.onSubmit && !p.noValidate).onSubmit({preventDefault(){}}));
  assert.match(app.find("QuickCallView", p => p.role === "alert").children, /Join Channel/);
  await act(async () => app.props(p => p.onOpenCreateChannel).onOpenCreateChannel());
  const modal = "CreateChannelModal";
  await act(async () => app.button(modal, "Join Channel").onClick());
  const submit = () => act(async () => app.find(modal, p => p.onSubmit).onSubmit({preventDefault(){}}));
  await input(modal, p => p.placeholder?.includes("lv2:"), "ephemeral");
  await submit();
  assert.match(app.find(modal, p => p.role === "alert").children, /Quick Call/);
  assert.equal(app.calls.filter(c => c.cmd === "cmd_join_room").length, 0);
  await input(modal, p => p.placeholder?.includes("lv2:"), "persistent");
  await input(modal, p => p.type === "password", "secret");
  await submit();
  assert.equal(app.calls.find(c => c.cmd === "cmd_join_room").args.password, "secret");
  await event("room://state", {...app.room, role: "peer", channel_id: "persistent", channel_name: "Team Alpha"});
  assert.equal(JSON.parse(saved.get("rinco.local_channels.v1"))[0].name, "Team Alpha");
  for (const [query, visible] of [["ALPHA", true], ["no match", false], ["sist", true]]) {
    await input("Sidebar", p => p.type === "search", query);
    assert.equal(!!app.find("Sidebar", p => p.children === "Team Alpha"), visible);
  }
});

test("members sharing an avatar pull once, render it in chat, and fall back without replacing media", async t => {
  const app = await mountScreens(t, ["VoiceRoomView", "ChatPanel"]);
  const hash = "ab".repeat(32);
  const room = {...app.room, mode: "ephemeral", peers: app.room.peers.map(p => ({...p, avatar_hash:hash}))};
  const requests = () => app.calls.filter(c => c.cmd === "cmd_request_avatar").map(c => c.args.hash);
  await event("room://state", room);
  const pcs = [...app.connections];
  await event("room://state", {...room, generation: 4});
  assert.deepEqual(requests(), [hash]);
  const data = {hash, mime:"image/png", data_base64:"iVBORw0KGgo="};
  await event("room://avatar", data);
  const avatar = p => p.src === "data:image/png;base64,iVBORw0KGgo=";
  assert.ok(app.find("VoiceRoomView", p => avatar(p) && p.name === "Bot-01"));
  await act(async () => app.button("VoiceRoomView", "Chat").onClick());
  await event("room://chat", {host_instance_id:room.host_instance_id, id:"1", from_peer_id:"b",
    from_nickname:"Bot-01", ts:new Date().toISOString(), text:"Hi"});
  assert.ok(app.find("ChatPanel", p => avatar(p) && p.name === "Bot-01"));
  await event("room://state", {...room, peers: room.peers.map(p => ({...p, avatar_hash:null}))});
  assert.ok(!app.find("VoiceRoomView", avatar));
  assert.ok(!app.find("ChatPanel", avatar));
  for (const screen of ["VoiceRoomView", "ChatPanel"]) assert.ok(app.find(screen, p => !p.src && p.name === "Bot-01"));
  await event("room://state", room);
  assert.deepEqual(requests(), [hash]);
  assert.deepEqual(app.connections, pcs);
  assert.ok(pcs.length && pcs.every(pc => pc.connectionState !== "closed"));
});

test("remote avatar requests require host support and stop after four retries", async t => {
  const hash = "cd".repeat(32);
  let count = 0;
  const app = await mountScreens(t, [], cmd => {
    if (cmd === "cmd_request_avatar" && ++count > 1) throw new Error("unavailable");
    return [];
  });
  t.mock.timers.enable({apis: ["setTimeout"]});
  const room = {...app.room, role: "peer", local_peer_id: "b",
    peers: app.room.peers.map(peer => ({...peer, avatar_hash: hash}))};
  await event("room://state", room);
  assert.equal(count, 0);
  await event("room://state", {...room, peers: room.peers.map(peer => ({
    ...peer, capabilities: peer.role === "host" ? ["avatars_v1"] : [],
  }))});
  assert.equal(count, 1);
  for (const [delay, expected] of [[4999, 1], [1, 2], [1000, 3], [2000, 4], [4000, 5], [60000, 5]]) {
    await act(async () => t.mock.timers.tick(delay));
    assert.equal(count, expected);
  }
});

test("an undecodable avatar renders the member initial", async t => {
  const AvatarImage = component("src/ui/AvatarImage.tsx", "AvatarImage");
  let image;
  const render = mount(t, () => {
    image = AvatarImage({src: "data:image/png;base64,iVBORw0KGgo=", name: "Bot-01"});
  });
  await render();
  assert.equal(image.type, "img");
  await act(async () => image.props.onError());
  assert.equal(image.props.children, "B");
});
