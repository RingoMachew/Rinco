import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { component, event, findProps, mount, mountScreens } from "./appTestHarness.mjs";
import { ChatTransfers } from "./chatAttachments.ts";

const menuItem = (app, label) => app.props(p => p.role === "menuitem" && p.children === label);
const click = item => act(async () => item.onClick());
const rightClick = (target, element = {}) => act(async () => target.onContextMenu({
  clientX: 50, clientY: 50,
  currentTarget: { isConnected: true, focus() {} },
  target: element, preventDefault() { this.defaultPrevented = true; },
}));

function mockClipboard(t) {
  const copied = [];
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    async writeText(text) { copied.push(text); },
  } });
  t.after(() => { delete navigator.clipboard; });
  return copied;
}

test("context menus flip within the viewport and dismiss without disabling text editing", async t => {
  const place = component("src/ui/ContextMenu.tsx", "placeContextMenu");
  assert.deepEqual(place(790, 590, 180, 120, 800, 600), {left:610, top:470});
  assert.deepEqual(place(0, 1, 120, 100, 800, 600), {left:8, top:8});
  const app = await mountScreens(t, ["VoiceRoomView", "ChatPanel"]);
  await event("room://state", {...app.room, mode:"ephemeral"});
  const menu = () => app.props(p => p.role === "menu");
  let selected = "";
  window.getSelection = () => selected;
  const context = async (closest = () => null) => {
    const event = new Event("contextmenu", {cancelable:true});
    Object.defineProperty(event, "target", {value: {closest}});
    await act(async () => document.dispatchEvent(event));
    return event.defaultPrevented;
  };
  assert.equal(await context(), true);
  const element = selector => ({closest: query => query.split(", ").includes(selector) ||
    (selector.startsWith("input") && query.split(", ").includes("input")) ? {} : null});
  for (const selector of ["input:not([type])", "input[type=search]", "textarea", "[contenteditable=true]"]) {
    assert.equal(await context(element(selector).closest), false);
  }
  assert.equal(await context(element("input[type=checkbox]").closest), true);
  assert.equal(await context(element("input[type=range]").closest), true);
  selected = "message selection";
  assert.equal(await context(), false);
  selected = "";

  const member = app.find("MemberCard", p => p.onContextMenu);
  await rightClick(member, element("input[type=range]"));
  assert.ok(menu());
  const focused = [];
  const buttons = ["first", "last"].map(name => ({focus: () => focused.push(name)}));
  Object.defineProperty(document, "activeElement", {value: buttons[0]});
  const arrow = key => menu().onKeyDown({key, preventDefault() {},
    currentTarget:{querySelectorAll: selector => {
      assert.equal(selector, "button:not(:disabled)");
      return buttons;
    }}});
  arrow("ArrowDown");
  arrow("ArrowUp");
  assert.deepEqual(focused, ["last", "last"]);
  const escape = Object.assign(new Event("keydown", {cancelable:true}), {key:"Escape"});
  await act(async () => document.dispatchEvent(escape));
  assert.equal(escape.defaultPrevented, true);
  assert.equal(menu(), undefined);
  await rightClick(member);
  await act(async () => document.dispatchEvent(new Event("pointerdown")));
  assert.equal(menu(), undefined);
  await rightClick(member);
  await act(async () => window.dispatchEvent(new Event("scroll")));
  assert.equal(menu(), undefined);
  await rightClick(member);
  await act(async () => window.dispatchEvent(new Event("blur")));
  assert.equal(menu(), undefined);
  await rightClick(member);
  assert.equal(await context(), true);
  assert.equal(menu(), undefined);
});

test("member and message menus share one instance and preserve the active mesh", async t => {
  const copied = mockClipboard(t);
  const fp = "a".repeat(64);
  const app = await mountScreens(t, ["VoiceRoomView", "ChatPanel", "FriendsView", "HandoverModal"], (cmd, args) => {
    if (cmd === "cmd_load_friends") return [{device_fp:fp, note:"Squad", nickname:"Charlie", preferred_volume:1}];
    if (cmd === "cmd_update_friend") return {device_fp:fp, note:"Squad", preferred_volume:args.preferredVolume};
    return [];
  });
  const room = {...app.room, mode:"ephemeral", peers:[...app.room.peers,
    {peer_id:"c", role:"peer", nickname:"Charlie", device_fp:fp, capabilities:["host_handover_v1"]}]};
  await event("room://state", room);
  const connections = [...app.connections];
  const tracks = [...app.tracks];
  const member = () => app.find("MemberCard", p => p.onContextMenu);
  const volume = () => app.find("MemberCard", p => p.type === "range");
  const action = async label => { await rightClick(member()); await click(menuItem(app, label)); };
  await act(async () => volume().onChange({target:{value:"1.5"}}));
  await action("Mute member");
  assert.equal(volume().value, 0);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 330)); });
  assert.deepEqual(app.calls.filter(c => c.cmd === "cmd_update_friend").map(c => c.args.preferredVolume), [1.5]);
  await action("Unmute member");
  assert.equal(volume().value, 1.5);
  await action("Reset volume to 100%");
  assert.equal(volume().value, 1);
  await act(async () => volume().onChange({target:{value:"0"}}));
  await action("Unmute member");
  assert.equal(volume().value, 1);
  await rightClick(member());
  assert.equal(menuItem(app, "Reset volume to 100%").disabled, true);
  await action("Block audio sharing");
  assert.deepEqual(app.calls.find(c => c.cmd === "cmd_set_peer_audio_share_blocked")?.args, {peerId:"c", blocked:true});
  await action("Transfer host to this member");
  assert.equal(app.find("HandoverModal", p => p.autoFocus && p.onChange).value, "c");
  assert.ok(!app.calls.some(c => c.cmd === "cmd_request_handover"));
  await click(app.button("HandoverModal", "Cancel"));
  await action("@ Mention member");
  const input = () => app.find("ChatPanel", p => p.rows === 2);
  assert.equal(input().value, "@Squad ");
  await event("room://chat", {id:"message", host_instance_id:"old", from_peer_id:"b",
    from_nickname:"Bot-01", text:"Hello", ts:"2026-12-08T00:00:00Z"});
  const article = () => app.find("ChatPanel", p => p.onContextMenu);
  await rightClick(member());
  assert.ok(menuItem(app, "Mute member"));
  await rightClick(article());
  assert.equal(menuItem(app, "Mute member"), undefined);
  await click(menuItem(app, "Copy text"));
  assert.deepEqual(copied, ["Hello"]);
  await rightClick(article());
  await click(menuItem(app, "@ Mention sender"));
  assert.equal(input().value, "@Squad @Bot-01 ");
  await click(app.button("ChatPanel", "Send"));
  assert.deepEqual(app.calls.find(c => c.cmd === "cmd_send_chat_message").args.mentions, ["c","b"]);
  await action("View friend");
  assert.equal(app.props(p => p.focusedFriendFp).focusedFriendFp, fp);
  assert.deepEqual(app.connections, connections);
  assert.deepEqual(app.tracks, tracks);
  assert.ok(connections.length && connections.every(pc => pc.connectionState !== "closed"));
  assert.ok(tracks.length && tracks.every(track => track.readyState === "live"));
});

test("attachment preview survives scrolling and releases its URL when unmounted", async t => {
  const View = component("src/ui/room/ChatAttachmentView.tsx", "ChatAttachmentView");
  let notify, tree, show = true, fetches = 0;
  globalThis.IntersectionObserver = class {
    constructor(callback) { notify = callback; }
    observe() {}
    disconnect() {}
  };
  const revoked = [];
  const revoke = URL.revokeObjectURL;
  URL.revokeObjectURL = url => { revoked.push(url); revoke.call(URL, url); };
  t.after(() => { delete globalThis.IntersectionObserver; URL.revokeObjectURL = revoke; });
  const meta = {id:"image", kind:"image", name:"test.gif", size:6};
  const transfers = { fetch: async () => { fetches++; return new Blob(["GIF89a"]); } };
  function Preview() {
    tree = View({meta, transfers});
    tree.props.ref.current = {};
    return null;
  }
  const render = mount(t, () => show ? createElement(Preview) : null);
  await render();
  assert.equal(fetches, 0);
  const visibility = isIntersecting => act(async () => notify([{isIntersecting}]));
  await visibility(true);
  const url = findProps(tree, p => p.alt === "test.gif").src;
  await click(findProps(tree, p => p["aria-label"] === "Preview image"));
  await visibility(false);
  assert.ok(findProps(tree, p => p.onClose));
  assert.deepEqual(revoked, []);
  await visibility(true);
  assert.equal(fetches, 1);
  show = false;
  await render();
  assert.deepEqual(revoked, [url]);
});

test("attachment IPC validates and frames the bytes actually read", async t => {
  const frames = [];
  const render = mount(t, () => null, (cmd, frame) => { frames.push(frame); });
  await render();
  const transfers = new ChatTransfers("host");
  const send = (size, content, kind) => transfers.send({name:"test", size, arrayBuffer:async () => content.buffer},
    kind, "", [], false);
  for (const size of [1, 10]) {
    await send(size, new Uint8Array([3, 4, 5]), "file");
    const frame = frames.at(-1);
    const offset = 4 + new DataView(frame.buffer).getUint32(0, true);
    assert.deepEqual([...frame.slice(offset)], [3, 4, 5]);
  }
  await assert.rejects(send(1, new Uint8Array(4*1024*1024 + 1), "image"), /attachment_image_large/);
  assert.equal(frames.length, 2);
});

test("sidebar channel menus copy identifiers and require confirmation to delete dormant channels", async t => {
  const copied = mockClipboard(t);
  const activeId = "ch_0000000000000001", dormantId = "ch_0000000000000002";
  const recent = [{mode:"persistent", channel_id:activeId}, {mode:"persistent", channel_id:dormantId}];
  const app = await mountScreens(t, ["Sidebar", "DormantChannelView"], cmd => {
    if (cmd === "cmd_load_recent_rooms") return recent;
    if (cmd === "cmd_remove_recent_room") return recent.slice(0, 1);
    return [];
  });
  window.localStorage = { setItem() {} };
  await event("room://state", {...app.room, channel_id:activeId, channel_name:"Active"});
  const channel = name => app.find("Sidebar", p => p.onContextMenu &&
    p.children[0]?.props.children[1]?.props.children === name);
  await rightClick(channel("Active"));
  assert.equal(menuItem(app, "Delete Channel").disabled, true);
  await click(menuItem(app, "Copy channel ID"));
  await rightClick(channel(dormantId));
  await click(menuItem(app, "Copy channel name"));
  assert.deepEqual(copied, [activeId, dormantId]);
  await rightClick(channel(dormantId));
  await click(menuItem(app, "Enter channel"));
  assert.equal(app.props(p => p.activeView).activeView.channelId, dormantId);
  await rightClick(channel(dormantId));
  await click(menuItem(app, "Delete Channel"));
  assert.ok(!app.calls.some(c => c.cmd === "cmd_remove_recent_room"));
  await click(app.button("DormantChannelView", "Cancel"));
  assert.equal(app.button("DormantChannelView", "Confirm Delete"), undefined);
  await rightClick(channel(dormantId));
  await click(menuItem(app, "Delete Channel"));
  await click(app.button("DormantChannelView", "Confirm Delete"));
  assert.equal(app.calls.find(c => c.cmd === "cmd_remove_recent_room").args.channelId, dormantId);
});

test("room chat sends Emoji, counts unread once, bounds history and preserves the voice connection", async t => {
  const app = await mountScreens(t, ["VoiceRoomView", "ChatPanel", "EmojiPicker"], () => []);
  const room = {...app.room, mode: "ephemeral"};
  await event("room://state", room);
  const [pc] = app.connections;
  assert.ok(pc);
  const chat = () => app.props(p => p.chat).chat;
  const chatButton = () => app.find("VoiceDock", p => p["aria-label"] === "Chat");
  const toggle = () => act(async () => chatButton().onClick());
  const msg = (id, from = "b", host = "old") => event("room://chat", {
    host_instance_id: host, id: String(id), from_peer_id: from, from_nickname: "Bravo",
    ts: "2026-12-07T00:00:00Z", text: "hello",
  });
  await msg(1); await msg(1); await msg(2, "a"); await msg(3, "b", "previous");
  assert.equal(chat().unreadCount, 1);
  assert.equal(chatButton()["aria-expanded"], false);
  assert.equal(chat().messages.length, 2);
  await toggle();
  assert.equal(chat().unreadCount, 0);
  assert.equal(chatButton()["aria-expanded"], true);
  assert.ok(app.find("ChatPanel", p => p.id === chatButton()["aria-controls"]));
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

test("mentions autocomplete respects the caret, remarks, IME and message ownership", async t => {
  const app = await mountScreens(t, ["VoiceRoomView", "ChatPanel"]);
  const room = {...app.room, mode: "ephemeral"};
  await event("room://state", room);
  const chat = () => app.props(p => p.chat).chat;
  const toggle = () => act(async () => chat().toggle());
  const incoming = (id, from, mentions, all) => event("room://chat", {
    id, from_peer_id: from, host_instance_id: room.host_instance_id, ts: "2026-12-07T00:00:00Z",
    from_nickname:"Peer", text: "hi", mentions, mention_all: all,
  });
  await incoming("all","b",[],true);
  await incoming("person","b",["a"],false);
  await incoming("self","a",[],true);
  assert.equal(chat().unreadMentions, 2);
  assert.ok(app.find("VoiceDock", p => Array.isArray(p.children) && p.children.includes("@")));
  assert.match(app.find("VoiceDock", p => p["aria-label"] === "Chat")["aria-description"], /including mentions/);
  await toggle();
  assert.equal(chat().unreadMentions, 0);
  assert.ok(app.find("ChatPanel", p => p.className?.includes("border-accent bg-accent")));
  const input = () => app.find("ChatPanel", p => p.rows === 2);
  const type = value => act(async () => input().onChange({target:{value,selectionStart:value.length}}));
  const key = (key, composing = false) => act(async () => input().onKeyDown({key, nativeEvent:{isComposing:composing},preventDefault(){}}));
  await type("mail@");
  assert.ok(!app.find("ChatPanel", p => p.role === "listbox"));
  await type("hey @");
  await key("ArrowDown"); await key("Enter", true);
  assert.equal(input().value, "hey @");
  await key("Tab");
  assert.equal(input().value, "hey @Bot-01 ");
  await type("hey @Bot-01 @所有人 ");
  await key("Enter");
  const args = app.calls.find(c => c.cmd === "cmd_send_chat_message").args;
  assert.deepEqual(args, {text: "hey @Bot-01 @所有人 ", mentions:["b"], mentionAll:true});
});

test("draft edits drop removed identities and remark search finds a nickname match", async () => {
  const {mentionChoices, editMentions, draftMentions} = await import("./chatMentions.ts");
  const peers = [{peer_id:"a",nickname:"Host"}, {peer_id:"b",nickname:"Bravo",device_fp:"fp"}];
  const friends = new Map([["fp",{note:"队友"}]]);
  for (const query of ["队", "brav"]) assert.equal(mentionChoices(peers,friends,"a",query,"all")[0].label, "队友");
  const marks = [{id:"b",label:"队友",start:0}];
  assert.deepEqual(draftMentions("hi @队友 ", editMentions("@队友 ","hi @队友 ",marks)).mentions, ["b"]);
  assert.deepEqual(draftMentions("@队长 ", editMentions("@队友 ","@队长 ",marks)).mentions, []);
  assert.ok(draftMentions("@all!", []).mentionAll);
  assert.deepEqual(draftMentions("Hi @队友!", [], peers, friends, "a").mentions, ["b"]);
  assert.deepEqual(draftMentions("@Bravo", [], [...peers,{peer_id:"c",nickname:"Bravo"}], friends, "a").mentions, []);
});

test("binary attachments, on-demand download and lightbox release room URLs and preserve the mesh", async t => {
  const fetches = [], revoked = [], downloads = [];
  const app = await mountScreens(t, ["VoiceRoomView","ChatPanel","ChatAttachmentView"], (cmd,args) => {
    if (cmd === "cmd_fetch_chat_attachment") {
      fetches.push(args.attachment.id);
      return new Uint8Array([71,73,70,56,57,97]).buffer;
    }
    return [];
  });
  const create = document.createElement;
  document.createElement = name => name === "a" ? {click() { downloads.push(this.download); }} : create(name);
  const oldRevoke = URL.revokeObjectURL;
  URL.revokeObjectURL = url => { revoked.push(url); oldRevoke.call(URL,url); };
  t.after(() => { URL.revokeObjectURL = oldRevoke; });
  const room = {...app.room, mode:"ephemeral"};
  await event("room://state",room);
  const connections = [...app.connections];
  await act(async () => app.props(p => p.chat).chat.toggle());
  const drop = app.find("ChatPanel", p => p.onDrop);
  await act(async () => drop.onDrop({preventDefault(){},dataTransfer:{files:[
    {name:"large.bin",size:16*1024*1024+1,type:"application/octet-stream"}]}}));
  assert.match(app.find("ChatPanel", p => p.role === "status").children,/16 MiB/);
  const image = new File(["GIF89a"],"emoji.gif",{type:"image/gif"});
  const input = () => app.find("ChatPanel", p => p.rows === 2);
  await act(async () => input().onPaste({preventDefault(){},clipboardData:{items:[
    {kind:"file",type:"image/gif",getAsFile:() => image}]}}));
  await act(async () => app.button("ChatPanel","Send").onClick());
  const frame = app.calls.find(c => c.cmd === "cmd_send_chat_attachment").args;
  const length = new DataView(frame.buffer,frame.byteOffset).getUint32(0,true);
  assert.equal(JSON.parse(new TextDecoder().decode(frame.slice(4,4+length))).kind,"image");
  assert.equal(new TextDecoder().decode(frame.slice(4+length)),"GIF89a");
  const message = (kind,id) => event("room://chat", {id,from_peer_id:"b",from_nickname:"Bob",host_instance_id:"old",
    text:"",ts:"2026-12-07T00:00:00Z", attachment:{kind,id,name:id,mime:kind === "image"?"image/gif":"application/octet-stream", size:6, sha256:"0".repeat(64)}});
  await message("file","notes.bin");
  assert.deepEqual(fetches,[]);
  await rightClick(app.find("ChatPanel", p => p.onContextMenu));
  await click(menuItem(app, "Download"));
  assert.deepEqual(downloads,["notes.bin"]);
  assert.deepEqual(fetches,["notes.bin"]);
  await message("image","emoji.gif");
  const thumb = app.find("ChatAttachmentView", p => p.alt === "emoji.gif");
  assert.ok(thumb.src.startsWith("blob:"));
  await act(async () => app.find("ChatAttachmentView",p => p["aria-label"] === "Preview image").onClick());
  assert.ok(app.find("ChatAttachmentView",p => p.onClose && p["aria-label"] === "Preview image"));
  assert.deepEqual(fetches,["notes.bin","emoji.gif"]);
  assert.deepEqual(app.connections,connections);
  assert.ok(connections.length && connections.every(pc => pc.connectionState !== "closed"));
  await event("room://state",app.idle);
  assert.ok(revoked.includes(thumb.src));
});
