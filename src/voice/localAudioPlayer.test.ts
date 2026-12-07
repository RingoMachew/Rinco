import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import { event, mountScreens } from "../session/appTestHarness.mjs";
import { LocalAudioPlayer } from "./localAudioPlayer.ts";

function mediaFixture(t) {
  const elements = [], contexts = [], revoked = [];
  class Element {
    paused = true;
    constructor() { elements.push(this); }
    async setSinkId(id) { this.sink = id; }
    async play() { this.paused = false; }
    pause() { this.paused = true; }
    removeAttribute() {}
    load() {}
  }
  class Node {
    outputs = new Set();
    connect(other) { this.outputs.add(other); }
    disconnect(other) { this.outputs.delete(other); }
  }
  class Context {
    source = new Node();
    gain = Object.assign(new Node(), {gain:{value:1}});
    destinations = [];
    constructor() { contexts.push(this); }
    createMediaElementSource() { return this.source; }
    createGain() { return this.gain; }
    createMediaStreamDestination() {
      const track = {kind:"audio",readyState:"live",stop(){ this.readyState = "ended"; }};
      const destination = {stream:{getTracks:() => [track], getAudioTracks:() => [track]}};
      this.destinations.push(destination);
      return destination;
    }
    async resume() {}
    async close() { this.closed = true; }
  }
  globalThis.Audio = Element;
  globalThis.AudioContext = Context;
  t.after(() => { delete globalThis.Audio; delete globalThis.AudioContext; });
  let serial = 0;
  t.mock.method(URL, "createObjectURL", () => "blob:test-" + serial++);
  t.mock.method(URL, "revokeObjectURL", url => revoked.push(url));
  return {elements, contexts, revoked};
}

test("playlist advances and republishes titles on the same unity branch while monitoring follows the sink and mute", async t => {
  const {elements,contexts,revoked} = mediaFixture(t);
  const published = [];
  let stops = 0;
  const player = new LocalAudioPlayer({changed(){}, async publish(track,title){published.push({track,title});}, async stop(){stops++;}});
  player.setOutput("headset",false);
  player.add([{name:"C:/private/First.mp3"},{name:"Second.ogg"},{name:"Final.m4a"}]);
  const urls = player.queue.map(item => item.url);
  player.start();
  await new Promise(resolve => setImmediate(resolve));
  const [audio, monitor] = elements;
  const [graph] = contexts;
  const [monitorDest,sendDest] = graph.destinations;
  assert.equal(monitor.sink,"headset");
  assert.deepEqual([...graph.source.outputs],[graph.gain, sendDest]);
  assert.deepEqual([...graph.gain.outputs],[monitorDest]);
  player.setVolume(1.8);
  assert.equal(graph.gain.gain.value,1.8);
  player.setOutput("headset",true);
  assert.equal(graph.gain.gain.value,0);
  assert.ok(graph.source.outputs.has(sendDest));
  player.setOutput(null,false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(monitor.sink,"");
  assert.equal(graph.gain.gain.value,1.8);
  audio.duration = 120;
  player.seek(50);
  assert.equal(player.position,50);
  audio.onended();
  player.remove(0);
  assert.equal(player.current.title,"Second");
  audio.onended();
  assert.deepEqual(published.map(p => p.title),["First","Second","Final"]);
  assert.ok(published.every(p => p.track === sendDest.stream.getTracks()[0]));
  audio.onended();
  assert.equal(stops,1);
  assert.equal(player.playing,false);
  assert.equal(published[0].track.readyState,"ended");
  player.start();
  assert.notEqual(published.at(-1).track,published[0].track);
  player.dispose();
  assert.deepEqual(revoked,urls);
  assert.ok(graph.closed);
});

test("room and share panel mix two streams independently, administer grants and preserve voice media", async t => {
  const app = await mountScreens(t, ["VoiceRoomView","AudioSharePanel"]);
  const room = {...app.room,mode:"ephemeral",max_members:5,peers:[...app.room.peers,{...app.room.peers[1],peer_id:"c",nickname:"Casey"}],
    audio_share:{allow_all:true,max_concurrent:2,blocked_peer_ids:[],active_sharers:[
      {peer_id:"b",source:"file",title:"Song"},{peer_id:"c",source:"app",title:"Game"}]}};
  await event("room://state",room);
  const connections = [...app.connections], mics = [...app.tracks];
  assert.equal(connections.length,2);
  assert.ok(mics.length > 0);
  const panel = pred => app.find("AudioSharePanel",pred);
  const click = element => act(async () => element.onClick());
  const change = (element,value) => act(async () => element.onChange({target:{value}}));
  const toggle = () => click(app.button("VoiceRoomView","Share Audio"));
  const slider = name => panel(p => p["aria-label"] === "Shared audio volume for " + name);
  await toggle();
  await change(slider("Bot-01"),"0.4");
  await change(slider("Casey"),"1.8");
  await click(app.button("AudioSharePanel","Mute shared audio"));
  assert.equal(slider("Bot-01").value,0.4);
  assert.equal(slider("Casey").value,1.8);
  await toggle(); await toggle();
  assert.ok(app.button("AudioSharePanel","Unmute shared audio")["aria-pressed"]);
  await click(app.button("AudioSharePanel","Mute shared audio"));
  assert.deepEqual(app.props(p => p.shareControls).shareControls.shareMix,{b:{volume:0.4,muted:true},c:{volume:1.8,muted:true}});
  await change(panel(p => p["aria-label"] === "Sharing permissions"),"host");
  await change(panel(p => p.onChange && p.value === 2),"3");
  await click(app.button("VoiceRoomView","Block audio sharing"));
  await click(app.button("AudioSharePanel","Stop sharing"));
  assert.deepEqual(app.calls.filter(c => c.cmd === "cmd_set_audio_share_policy").map(c => c.args),
    [{allowAll:false,maxConcurrent:2},{allowAll:true,maxConcurrent:3}]);
  assert.deepEqual(app.calls.find(c => c.cmd === "cmd_set_peer_audio_share_blocked").args,{peerId:"b",blocked:true});
  assert.deepEqual(app.calls.find(c => c.cmd === "cmd_stop_peer_audio_share").args,{peerId:"b"});
  assert.deepEqual(app.connections,connections);
  assert.deepEqual(app.tracks,mics);
  assert.ok(connections.every(pc => pc.connectionState !== "closed") && mics.every(track => track.readyState === "live"));
  await event("room://state",app.idle);
  await event("room://state",{...room,role:"peer",host_instance_id:"new"});
  assert.deepEqual(app.props(p => p.shareControls).shareControls.shareMix,{});
  assert.ok(!app.button("VoiceRoomView","Block audio sharing"));
});

test("file sharing pauses on rejection and revocation, and clears object URLs at room boundaries", async t => {
  const app = await mountScreens(t, ["VoiceRoomView","AudioSharePanel"]);
  const room = {...app.room,mode:"ephemeral",audio_share:{allow_all:true,max_concurrent:1,blocked_peer_ids:[],active_sharers:[]}};
  await event("room://state",room);
  const {revoked} = mediaFixture(t);
  const click = (screen,label) => act(async () => app.button(screen,label).onClick());
  await click("VoiceRoomView","Share Audio");
  await act(async () => app.find("AudioSharePanel",p => p.accept === "audio/*").onChange({
    target:{files:[{name:"C:/private/Track.flac"}],value:""}}));
  const player = app.props(p => p.shareControls).shareControls.player;
  await click("AudioSharePanel","Start sharing music");
  assert.deepEqual(app.calls.find(c => c.cmd === "cmd_start_audio_share").args,{source:"file",title:"Track"});
  const identity = {peer_id:room.local_peer_id,host_instance_id:room.host_instance_id};
  await event("room://audio-share-error",{...identity,code:"share_limit_reached"});
  assert.equal(player.playing,false);
  assert.match(app.find("AudioSharePanel",p => p.role === "alert").children,/slots/);
  await click("AudioSharePanel","Start sharing music");
  await event("room://state",{...room,audio_share:{...room.audio_share,active_sharers:[{peer_id:room.local_peer_id,source:"file",title:"Track"}]}});
  assert.ok(player.sharing && player.playing);
  await event("room://audio-share-revoked",{...identity,reason:"host_stopped"});
  assert.ok(!player.sharing && !player.playing);
  await click("AudioSharePanel","Clear playlist");
  assert.equal(player.queue.length,0);
  assert.deepEqual(revoked,["blob:test-0"]);
  await act(async () => player.add([{name:"Next.wav"}]));
  await event("room://state",app.idle);
  assert.deepEqual(revoked,["blob:test-0","blob:test-1"]);
});
