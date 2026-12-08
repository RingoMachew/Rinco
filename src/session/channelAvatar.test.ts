import { channelDot } from "../ui/layout/channelDot.ts";
import { limitChannelName } from "./channelName.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { act } from "react";
import { parseChannelInvitePaste, formatChannelInviteBundle } from "./channelInvite.ts";
import { cropGeometry, cropAvatar } from "./avatarCrop.ts";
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

test("choosing a picture opens the cropper; cancel, save and reset update the idle profile correctly", async t => {
  const app = await mountScreens(t, ["SettingsModal","AvatarSettings","AvatarCropModal"], cmd => {
    if (cmd === "cmd_save_avatar") return {hash:"ab".repeat(32), mime:"image/webp", data_base64:"AAAA"};
    return [];
  });
  globalThis.Image = class { naturalWidth = 900; naturalHeight = 600; async decode() {} };
  t.after(() => {delete globalThis.Image;});
  await act(async () => app.props(p => p.onOpenAppearance).onOpenAppearance());
  const choose = () => act(async () => app.find("AvatarSettings", p => p.type === "file").onChange({
    target:{files:[new File(["img"], "face.jpg", {type:"image/jpeg"})]}
  }));
  let draw;
  document.createElement = () => ({getContext:() => ({drawImage:(...args) => {draw = args.slice(1);}}),
    toDataURL:() => "data:image/webp;base64,AAAA"});
  const key = key => act(async () => app.find("AvatarCropModal", p => p.onKeyDown).onKeyDown({
    key,preventDefault(){}, stopPropagation(){}
  }));
  await choose();
  await key("Escape");
  assert.equal(app.calls.filter(c => c.cmd === "cmd_save_avatar").length,0);
  await choose();
  await act(async () => app.find("AvatarCropModal",p => p.type === "range").onChange({target:{value:"2"}}));
  await key("ArrowRight");
  await key("Enter");
  assert.deepEqual(draw.slice(2), [300,300,0,0,128,128]);
  assert.ok(draw[0] < 300);
  assert.equal(app.props(p => p.onOpenAppearance).avatarSrc,"data:image/webp;base64,AAAA");
  await act(async () => app.button("AvatarSettings","Restore default picture").onClick());
  assert.equal(app.props(p => p.onOpenAppearance).avatarSrc,undefined);
});

test("both editable invite fields accept bundles, and room copy follows the room mode", async t => {
  const app = await mountScreens(t, ["ChannelsView","ChannelJoinForm","VoiceRoomView"]);
  const nav = view => act(async () => app.props(p => p.onSelectView).onSelectView(view));
  const id = "ch_a0123456789bcdef", code = "lv1:Ab_cd";
  await nav({kind:"channels"});
  for (const predicate of [p => p["aria-label"] === "Channel ID", p => p.placeholder?.includes("lv2:")]) {
    let prevented = false;
    await act(async () => app.find("ChannelJoinForm",predicate).onPaste({preventDefault(){prevented = true;},
      clipboardData:{getData:() => formatChannelInviteBundle(id,code)}}));
    assert.ok(prevented);
    assert.equal(app.find("ChannelJoinForm",p => p["aria-label"] === "Channel ID").value,id);
    assert.equal(app.find("ChannelJoinForm",p => p.placeholder?.includes("lv2:")).value,code);
  }
  let copied;
  Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async text => {copied = text;}}});
  t.after(() => {delete navigator.clipboard;});
  for (const mode of ["ephemeral","persistent"]) {
    await event("room://state",{...app.room,mode,host_instance_id:mode,channel_name:"Team",channel_id:id,invite_code:code});
    await nav(mode === "ephemeral" ? {kind:"quick-call"} : {kind:"channel",channelId:id});
    await act(async () => app.button("VoiceRoomView",mode === "ephemeral" ? "Copy Invite" : "Copy ID & Invite").onClick());
    assert.equal(copied,mode === "ephemeral" ? code : formatChannelInviteBundle(id,code));
    await event("room://state",app.idle);
  }
});

test("Quick Call and Join Channel route invites before joining and preserve the broadcast name", async t => {
  const records = ["persistent", "ephemeral"].map(mode => ({
    mode, channel_id: mode, invite_code: mode, last_used_at: new Date().toISOString(),
    host: "127.0.0.1", port: 42, trusted_fingerprints: [],
  }));
  const app = await mountScreens(t, ["Sidebar", "QuickCallView", "ChannelsView", "ChannelJoinForm", "PasswordField"], (cmd, args) => {
    if (cmd === "cmd_load_recent_rooms") return records;
    if (cmd === "cmd_parse_invite") return { mode: args.inviteCode, channel_id:"persistent" };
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
  await act(async () => app.button("Sidebar", "Persistent Channels").onClick());
  const modal = "ChannelJoinForm";
  await input(modal, p => p["aria-label"] === "Channel ID", "wrong");
  const submit = () => act(async () => app.find(modal, p => p.onSubmit).onSubmit({preventDefault(){}}));
  await input(modal, p => p.placeholder?.includes("lv2:"), "ephemeral");
  await submit();
  assert.match(app.find(modal, p => p.role === "alert").children, /Quick Call/);
  assert.equal(app.calls.filter(c => c.cmd === "cmd_join_room").length, 0);
  await input(modal, p => p.placeholder?.includes("lv2:"), "persistent");
  await submit();
  assert.match(app.find(modal, p => p.role === "alert").children, /does not match/);
  assert.equal(app.calls.filter(c => c.cmd === "cmd_join_room").length, 0);
  await input(modal, p => p["aria-label"] === "Channel ID", "persistent");
  await input("PasswordField", p => p.type === "password", "secret");
  await submit();
  assert.equal(app.calls.find(c => c.cmd === "cmd_join_room").args.password, "secret");
  await event("room://state", {...app.room, role: "peer", channel_id: "persistent", channel_name: "Team Alpha"});
  assert.equal(JSON.parse(saved.get("rinco.local_channels.v1")).find(ch => ch.channelId === "persistent").name, "Team Alpha");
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
  await act(async () => app.find("VoiceDock", p => p["aria-label"] === "Chat").onClick());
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

test("channel bundles accept localized labels and plain lines without changing token case", () => {
  const id = "ch_0123456789abcdef", code = "lv2:aB-Z_23";
  for (const raw of [formatChannelInviteBundle(id, code), id+"\r\n"+code,
    "频道标识："+id+"\n邀请："+code, "Invite: "+code+"\nChannel ID: "+id]) {
    assert.deepEqual(parseChannelInvitePaste(raw), {channelId:id, inviteCode:code});
  }
  assert.deepEqual(parseChannelInvitePaste("lv1:Ab_q"), {inviteCode:"lv1:Ab_q"});
  assert.deepEqual(parseChannelInvitePaste(id), {channelId:id});
});

test("crop geometry keeps all four edges inside landscape, square and portrait sources", () => {
  for (const [width,height] of [[640,480],[91,901],[257,257]]) {
    for (const zoom of [-4,1,1.55,4,20]) {
      const left = cropGeometry(width,height,{zoom,offsetX:1e6,offsetY:1e6});
      const right = cropGeometry(width,height,{zoom,offsetX:-1e6,offsetY:-1e6});
      assert.equal(left.zoom, Math.min(4,Math.max(1,zoom)));
      assert.equal(left.side, Math.min(width,height)/left.zoom);
      assert.ok(Math.abs(left.sx)+Math.abs(left.sy)<1e-8);
      assert.ok(Math.abs(right.sx+right.side-width)+Math.abs(right.sy+right.side-height)<1e-8);
    }
  }
});

test("sidebar disclosure, friend focus, appearance and rejected dormant invites preserve a healthy call", async t => {
  const id = "ch_0123456789abcdef", fp = "ab".repeat(32);
  const app = await mountScreens(t, ["Sidebar","FriendsView","SettingsModal","DormantChannelView","ChannelJoinForm"], cmd => {
    if (cmd === "cmd_load_recent_rooms") return [{mode:"persistent",channel_id:id, invite_code:"lv2:old"}];
    if (cmd === "cmd_load_friends") return [{device_fp:fp, note:"Squad", nickname:"Alice", preferred_volume:1}];
    if (cmd === "cmd_parse_invite") return {mode:"persistent",channel_id:"ch_ffffffffffffffff"};
    return [];
  });
  const room = {...app.room,mode:"ephemeral"};
  await event("room://state",room);
  const pcs = [...app.connections];
  const sidebar = pred => app.find("Sidebar",pred);
  const click = el => act(async () => el.onClick());
  const disclosure = name => sidebar(p => p["aria-label"] === name);
  assert.equal(disclosure("Channel shortcuts")["aria-expanded"],true);
  assert.equal(disclosure("Friend shortcuts")["aria-expanded"],false);
  await click(disclosure("Channel shortcuts"));
  await click(disclosure("Friend shortcuts"));
  assert.equal(app.props(p => p.activeView).activeView.kind,"quick-call");
  await click(app.button("Sidebar","Squad"));
  assert.equal(app.props(p => p.focusedFriendFp).focusedFriendFp,fp);
  await click(disclosure("Edit profile picture"));
  assert.ok(app.find("SettingsModal",p => p.onChange && p.value === "en"));
  await act(async () => app.props(p => p.initialTab).onClose());
  await click(sidebar(p => p.title === "Settings"));
  assert.equal(app.props(p => p.initialTab).initialTab,"audio");
  await act(async () => app.props(p => p.initialTab).onClose());
  await act(async () => app.props(p => p.onSelectView).onSelectView({kind:"channel",channelId:id}));
  const form = pred => app.find("ChannelJoinForm",pred);
  assert.equal(form(p => p.readOnly).value,id);
  await act(async () => form(p => p.placeholder?.includes("lv2:")).onPaste({
    preventDefault(){}, clipboardData:{getData:() => "ch_ffffffffffffffff\nlv2:wrong"}}));
  assert.equal(form(p => p.readOnly).value,id);
  assert.equal(form(p => p.placeholder?.includes("lv2:")).value,"lv2:wrong");
  await act(async () => form(p => p.onSubmit).onSubmit({preventDefault(){}}));
  assert.match(form(p => p.role === "alert").children,/does not match/);
  assert.ok(!app.calls.some(c => c.cmd === "cmd_join_room"));
  assert.deepEqual(app.connections,pcs);
  assert.ok(pcs.length && pcs.every(pc => pc.connectionState !== "closed"));
});

test("channel dots cover latency thresholds, recovery and failure precedence", () => {
  const dot = (rtt, restart = "idle", reconnecting = false) => channelDot(true, rtt, reconnecting, restart, false);
  assert.equal(channelDot(false, 200, true, "failed", false), "dormant");
  for (const rtt of [null, 0, 59.9]) assert.equal(dot(rtt), "lowLatency");
  for (const rtt of [60, 149.9]) assert.equal(dot(rtt), "mediumLatency");
  assert.equal(dot(null, "idle", true), "mediumLatency");
  assert.equal(dot(20, "restarting"), "mediumLatency");
  assert.equal(dot(150, "restarting"), "channelHighLatency");
  assert.equal(dot(2, "failed", true), "channelHighLatency");
  assert.equal(channelDot(true, null, false, "idle", true), "channelHighLatency");
});

test("channel names keep twenty whole emoji or accented graphemes", () => {
  for (const grapheme of ["👩🏽‍💻", "🇸🇬", "é", "🎮"]) {
    assert.equal(limitChannelName(grapheme.repeat(21)), grapheme.repeat(20));
  }
});

test("the channel name field shares a row with a right-aligned emoji picker", async t => {
  const app = await mountScreens(t, ["ChannelsView", "EmojiPicker"]);
  await act(async () => app.props(p => p.onSelectView).onSelectView({kind: "channels"}));
  const name = () => app.find("ChannelsView", p => p.placeholder === "e.g. mc-squad");
  const emoji = () => app.find("EmojiPicker", p => p["aria-label"] === "Emoji" && p.onClick);
  const row = app.find("ChannelsView", p => p.className === "flex items-end gap-2"
    && p.children?.some?.(child => child.type?.name === "EmojiPicker"));
  assert.ok(row);
  assert.match(name().className, /\bh-10\b/);
  assert.match(emoji().className, /\bh-10\b/);
  await act(async () => name().onChange({target: {value: "a".repeat(19)}}));
  await act(async () => emoji().onClick());
  assert.match(app.find("EmojiPicker", p => p.role === "dialog").className, /absolute.*right-0/);
  await act(async () => app.button("EmojiPicker", "🎮").onClick());
  assert.equal(name().value, "a".repeat(19) + "🎮");
  assert.equal(emoji()["aria-expanded"], false);
  await act(async () => emoji().onClick());
  await act(async () => app.button("EmojiPicker", "🎮").onClick());
  assert.equal(name().value, "a".repeat(19) + "🎮");
});

test("persistent channel picture, counts and clears follow room state without replacing media", async t => {
  const channelId = "ch_0123456789abcdef";
  const picture = {hash:"ba".repeat(32), mime:"image/png", data_base64:"iVBORw0KGgo="};
  let disk = null;
  const app = await mountScreens(t, ["Sidebar", "VoiceRoomView"], (cmd, args) => {
    if (cmd === "cmd_load_channel_avatar") return disk;
    if (cmd === "cmd_save_channel_avatar") { assert.equal(args.imageBase64, picture.data_base64); return disk = picture; }
    if (cmd === "cmd_clear_channel_avatar") { disk = null; return; }
    return [];
  });
  const room = {...app.room, role:"peer", local_peer_id:"b", channel_id:channelId, channel_name:"🎮 Team",
    peers:app.room.peers.map(p => ({...p, capabilities:["avatars_v1"]})), show_member_count:false};
  await event("room://state", {...room, channel_avatar_hash:null});
  await act(async () => app.props(p => p.onSelectView).onSelectView({kind:"channel",channelId}));
  const pcs = [...app.connections];
  const hasCount = screen => !!app.find(screen,p => Array.isArray(p.children) && p.children.some(c => typeof c === "string" && c.trim() === "/"));
  const icon = () => app.find("Sidebar",p => p.alt === "");
  assert.ok(!icon());
  assert.ok(!hasCount("Sidebar") && !hasCount("VoiceRoomView"));
  await event("room://state", {...room, channel_avatar_hash:picture.hash, show_member_count:true});
  await event("room://avatar", picture);
  assert.equal(icon().src, "data:image/png;base64," + picture.data_base64);
  assert.deepEqual(disk, picture);
  assert.ok(hasCount("Sidebar") && hasCount("VoiceRoomView"));
  await event("room://state", {...room, channel_avatar_hash:null});
  assert.equal(disk,null);
  assert.ok(!icon());
  assert.deepEqual(app.connections, pcs);
  assert.ok(pcs.length && pcs.every(pc => pc.connectionState !== "closed"));
  await event("room://state", {...room, role:"host", local_peer_id:"a"});
  assert.ok(hasCount("Sidebar"));
  assert.ok(app.find("VoiceRoomView",p => p["aria-label"] === "Max room members" || p.value === room.max_members));
  await act(async () => app.button("VoiceRoomHeader", "Room Settings").onClick());
  await act(async () => app.find("VoiceRoomView",p => p.type === "checkbox").onChange({target:{checked:true}}));
  assert.deepEqual(app.calls.find(c => c.cmd === "cmd_set_show_member_count").args,{show:true});
});
