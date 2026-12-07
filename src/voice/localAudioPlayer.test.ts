import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import { event, mount, mountScreens } from "../session/appTestHarness.mjs";
import { LocalAudioPlayer } from "./localAudioPlayer.ts";
import { AppAudioCapture, StereoPcmRing } from "./appAudioCapture.ts";

test("revoking an in-flight capture fences a late native start before the next source", async t => {
  let acknowledge;
  const calls = [], published = [];
  const render = mount(t, () => {}, (cmd,args) => {
    calls.push([cmd,args?.pid]);
    if (cmd === "cmd_start_app_audio_capture" && args.pid === 1)
      return new Promise(resolve => { acknowledge = resolve; });
  });
  await render();
  const capture = new AppAudioCapture({changed(){},publish:async (_,name) => {published.push(name);},async stopShare(){}},
    async () => ({track:{}, write(){}}));
  const first = capture.start({pid:1,name:"old.exe"});
  await new Promise(resolve => setImmediate(resolve));
  const released = capture.release();
  const second = capture.start({pid:2,name:"new.exe"});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length,2);
  acknowledge();
  await Promise.all([first,released,second]);
  assert.deepEqual(calls.map(([cmd]) => cmd),["cmd_start_app_audio_capture","cmd_stop_app_audio_capture",
    "cmd_stop_app_audio_capture","cmd_start_app_audio_capture"]);
  assert.deepEqual(published,["new.exe"]);
  await capture.release();
});

test("PCM queue retains newest whole stereo frames through wrap, oversized writes and underrun", () => {
  const ring = new StereoPcmRing(3);
  const write = values => ring.write(new Int16Array(values).buffer);
  const read = n => [...ring.read(n)].map(sample => sample * 32768);
  write([1,-1,2,-2]);
  assert.deepEqual(read(1),[1,-1]);
  write([3,-3,4,-4,5,-5]);
  assert.deepEqual(read(2),[3,-3,4,-4]);
  write([6,-6,7,-7,8,-8,9,-9]);
  assert.deepEqual(read(4),[7,-7,8,-8,9,-9,0,0]);
  ring.write(new ArrayBuffer(3));
  assert.deepEqual(read(1),[0,0]);
});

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
      const track = Object.assign(new EventTarget(), {kind:"audio",readyState:"live",stop(){
        if (this.readyState === "ended") return;
        this.readyState = "ended";
        this.dispatchEvent(new Event("ended"));
      }});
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
  const blobs = new Map();
  t.mock.method(URL, "createObjectURL", item => {
    const url = "blob:test-" + serial++;
    blobs.set(url,item);
    return url;
  });
  t.mock.method(URL, "revokeObjectURL", url => revoked.push(url));
  return {elements, contexts, revoked, blobs};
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
  await act(async () => app.find("AudioSharePanel",p => p.accept === "audio/*,video/mp4,.mp4,.m4a").onChange({
    target:{files:[{name:"C:/private/Track.mp4"}],value:""}}));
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

test("app and file tabs release the previous source, reuse the mesh and stop on revoke, migration and leave", async t => {
  const target = {pid:31,name:"game.exe",title:"Private window"};
  let native, visible = [target];
  const app = await mountScreens(t, ["VoiceRoomView","AudioSharePanel","AppCaptureControls"], (cmd,args) => {
    if (cmd === "cmd_list_audio_capture_targets") return visible;
    if (cmd === "cmd_start_app_audio_capture") native = args.channel;
    return [];
  });
  const room = {...app.room,mode:"ephemeral", peers:app.room.peers.map(p => ({...p,capabilities:["audio_share_v1"]})),
    audio_share:{allow_all:true,max_concurrent:1,active_sharers:[],blocked_peer_ids:[]}};
  await event("room://state",room);
  const peers = [...app.connections], mics = [...app.tracks];
  assert.ok(peers.length && mics.length);
  const {contexts, blobs} = mediaFixture(t);
  const BaseContext = globalThis.AudioContext;
  globalThis.MediaStream = class { constructor(tracks){this.tracks = tracks;} };
  t.after(() => { delete globalThis.MediaStream; });
  globalThis.AudioContext = class extends BaseContext {
    audioWorklet = {async addModule(url){
      const source = await blobs.get(url).text();
      class Processor { port = {postMessage(){}}; }
      new Function("AudioWorkletProcessor","registerProcessor",source)(Processor, (_, Type) => {
        const processor = new Type();
        for (const outputs of [[],[[]],[[new Float32Array(128)]]]) {
          assert.equal(processor.process([],outputs),true);
          assert.equal(processor.pending,false);
        }
      });
    }};
    constructor(options) { super(); this.rate = options?.sampleRate; }
  };
  let node;
  globalThis.AudioWorkletNode = class {
    constructor(){node=this;}
    port = {close(){}, postMessage: block => {this.block = block;}};
    connect(destination){ this.connected = destination; }
    disconnect(){ this.connected = null; }
  };
  t.after(() => {delete globalThis.AudioWorkletNode;});
  const panel = "AudioSharePanel", picker = "AppCaptureControls";
  const click = (screen,label) => act(async () => app.button(screen,label).onClick());
  const grant = source => event("room://state",{...room,audio_share:{...room.audio_share,active_sharers:[
    {peer_id:room.local_peer_id,source,title:""}]}});
  const startApp = async () => {
    await act(async () => app.find(picker,p => p["aria-label"] === "Select an app or game").onChange({target:{value:31}}));
    await click(picker,"Start sharing app audio");
    await grant("app");
    assert.ok(app.props(p => p.shareControls).shareControls.appCapture.active);
  };
  await click("VoiceRoomView","Share Audio");
  const player = app.props(p => p.shareControls).shareControls.player;
  await act(async () => player.add([{name:"sample.wav"}]));
  await click(panel,"Start sharing music");
  await grant("file");
  await click(panel,"App & Game Audio");
  assert.ok(!player.sharing && !player.playing);
  await event("room://state",room);
  await startApp();
  visible = [];
  await click("VoiceRoomView","Share Audio");
  await click("VoiceRoomView","Share Audio");
  const selection = () => app.find(picker,p => p["aria-label"] === "Select an app or game");
  assert.equal(selection().value,target.pid);
  assert.ok(app.find(picker,p => p.value === target.pid && !p.onChange));
  const graph = contexts.at(-1);
  assert.equal(graph.rate,48000);
  assert.equal(node.connected,graph.destinations[0]);
  native.onmessage(new Int16Array([-32768,16384]).buffer);
  node.port.onmessage();
  assert.deepEqual([...node.block.slice(0,4)],[-1,0.5,0,0]);
  assert.deepEqual(app.calls.filter(c=>c.cmd === "cmd_start_audio_share").at(-1).args,{source:"app",title:"game.exe"});
  await click(panel,"Local music");
  assert.equal(graph.closed,true);
  // The previous room snapshot can outlive the local capture during a stop.
  await click("VoiceRoomView","Share Audio");
  await click("VoiceRoomView","Share Audio");
  assert.equal(app.button(panel,"App & Game Audio")["aria-pressed"],true);
  assert.equal(selection().value,0);
  visible = [target];
  await event("room://state",room);
  await click(panel,"Local music");
  await click(panel,"Start sharing music");
  await grant("file");
  await click(panel,"App & Game Audio");
  await event("room://state",room);
  const stops = () => app.calls.filter(c=>c.cmd === "cmd_stop_app_audio_capture").length;
  for (const boundary of ["revoke","capture-error","migration","leave"]) {
    await startApp();
    const before = stops(), ctx = contexts.at(-1);
    if (boundary === "leave") await event("room://state",app.idle);
    else if (boundary === "revoke") await event("room://audio-share-revoked",{peer_id:room.local_peer_id,host_instance_id:room.host_instance_id,reason:"blocked"});
    else if (boundary === "capture-error") await act(async () => native.onmessage(new ArrayBuffer(0)));
    else await event("room://handover",{status:"migrating",from_host_instance_id:room.host_instance_id});
    assert.equal(stops(),before+1);
    assert.ok(ctx.closed);
    assert.equal(ctx.destinations[0].stream.getTracks()[0].readyState,"ended");
    if (boundary !== "leave") {
      assert.deepEqual(app.connections,peers);
      assert.deepEqual(app.tracks,mics);
      assert.ok(peers.every(pc=>pc.connectionState !== "closed") && mics.every(track=>track.readyState === "live"));
      await event("room://state",room);
    }
  }
});

test("stopping a local file submits one stop even if track.stop synchronously emits ended", async t => {
  const app = await mountScreens(t, ["VoiceRoomView","AudioSharePanel"]);
  await event("room://state", {...app.room, mode:"ephemeral"});
  mediaFixture(t);
  const player = app.props(p => p.shareControls).shareControls.player;
  await act(async () => { player.add([{name:"music.wav"}]); player.start(); });
  assert.equal(app.calls.filter(c => c.cmd === "cmd_start_audio_share").length,1);
  await act(async () => player.stop());
  assert.equal(app.calls.filter(c => c.cmd === "cmd_stop_audio_share").length,1);
});
