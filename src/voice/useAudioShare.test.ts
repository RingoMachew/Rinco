import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import { event, mount } from "../session/appTestHarness.mjs";
import { useAudioShare } from "./useAudioShare.ts";

test("only a room grant attaches the source and revocation, migration and leave release it", async t => {
  let room = {active:true, peers:[], host_instance_id:"host",local_peer_id:"me"};
  let attached = null, hook, listening = false;
  const engine = {
    canShareTrack: () => true,
    setShareMembers() {},
    setShareListening(enabled) { listening = enabled; },
    async setSharedAudioTrack(next) {
      if (attached !== next) attached?.stop();
      attached = next;
    },
  };
  const render = mount(t, () => { hook = useAudioShare(engine,room); });
  const track = () => ({kind:"audio",readyState:"live",stop(){this.readyState="ended";}});
  await render();
  const first = track();
  await act(async () => hook.startAudioShare("file",first));
  assert.equal(attached,null);
  const share = {active_sharers:[{peer_id:"me",source:"file",title:""}]};
  room = {...room,audio_share:share};
  await render();
  assert.equal(attached,first);
  await event("room://audio-share-revoked",{host_instance_id:"older",peer_id:"me",reason:"blocked"});
  assert.equal(attached,first);
  await event("room://audio-share-revoked",{host_instance_id:"host",peer_id:"me",reason:"blocked"});
  assert.equal(first.readyState,"ended");
  assert.equal(hook.shareError,"share_blocked");
  room = {...room,audio_share:{active_sharers:[]}};
  await render();
  const pending = track();
  await act(async () => hook.startAudioShare("app",pending));
  await event("room://audio-share-error",{host_instance_id:"host",peer_id:"me",code:"share_limit_reached"});
  assert.equal(pending.readyState,"ended");
  for (const boundary of [{host_instance_id:"new",local_peer_id:"promoted"},{active:false}]) {
    const next = track();
    await act(async () => hook.startAudioShare("file",next));
    room = {...room,audio_share:{active_sharers:[{peer_id:room.local_peer_id,source:"file"}]}};
    await render();
    assert.equal(attached,next);
    await act(async () => hook.setShareListening(true));
    assert.ok(listening);
    room = {...room,...boundary};
    await render();
    assert.equal(next.readyState,"ended");
    assert.equal(attached,null);
    assert.equal(listening,false);
    assert.equal(hook.shareListening,false);
  }
});
