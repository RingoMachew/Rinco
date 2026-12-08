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
  assert.ok(app.find("VoiceRoomView", p => Array.isArray(p.children) && p.children.includes("@ ")));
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
  await act(async () => app.button("ChatAttachmentView","Download").onClick());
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
