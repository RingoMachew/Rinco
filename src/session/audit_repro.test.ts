import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { act, createElement, Children, isValidElement } from "react";
import { createRoot } from "react-dom/client";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { buildSync } from "esbuild";
import { useSession } from "./useSession.ts";

// React manages hook state, subscriptions, commits and cleanup. The probe
// returns null, so its host container only needs React's event-target surface.
function mountProbe(t, read) {
  const doc = Object.assign(new EventTarget(), { nodeType: 9 });
  globalThis.window = { document: doc, crypto: globalThis.crypto, HTMLIFrameElement: class {} };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(Object.assign(new EventTarget(), {
    nodeType: 1, tagName: "DIV", ownerDocument: doc,
  }));
  function Probe() { read(); return null; }
  t.after(async () => {
    await act(async () => root.unmount());
    clearMocks();
    delete globalThis.window;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  });
  return () => act(async () => root.render(createElement(Probe)));
}

test("a late join reply preserves a newer membership event", async (t) => {
  let session;
  const render = mountProbe(t, () => { session = useSession(); });
  const reply = Promise.withResolvers();
  mockIPC((cmd) => cmd === "cmd_join_room" ? reply.promise : [], { shouldMockEvents: true });
  await render();
  const initial = { ...session.roomState, active: true, role: "peer",
    channel_id: "audit", host_instance_id: "instance", local_peer_id: "me" };
  const current = { ...initial, generation: 2, peers: [
    { peer_id: "host", role: "host", nickname: "Host", capabilities: [],
      is_mic_muted: false, is_deafened: false },
    { peer_id: "me", role: "peer", nickname: "Me", capabilities: [],
      is_mic_muted: false, is_deafened: false },
  ] };
  let joining;
  await act(async () => { joining = session.joinRoom("audit-fixture"); });
  await act(async () => { await emit("room://state", current); });
  assert.equal(session.roomState.generation, 2);
  await act(async () => { reply.resolve(initial); await joining; });
  assert.equal(session.roomState.generation, 2);
});

function loadCreateModal() {
  const compiled = buildSync({ entryPoints: ["src/ui/modals/CreateChannelModal.tsx"],
    bundle: true, write: false, format: "cjs", platform: "node", packages: "external",
    jsx: "automatic" });
  const mod = { exports: {} };
  new Function("module", "exports", "require", compiled.outputFiles[0].text)(
    mod, mod.exports, createRequire(import.meta.url),
  );
  return mod.exports.CreateChannelModal;
}

function findControl(node, matches) {
  if (!isValidElement(node)) return undefined;
  if (matches(node.props)) return node.props;
  return Children.toArray(node.props.children)
    .map(child => findControl(child, matches)).find(Boolean);
}

test("cancel and reopen clears a revealed password draft", async (t) => {
  const Modal = loadCreateModal();
  let open = true;
  let tree;
  const render = mountProbe(t, () => {
    tree = Modal({ open, busy: false, onClose() { open = false; }, onCreate: async () => {} });
  });
  await render();
  const password = () => findControl(tree, p => p.placeholder === "Optional password");
  await act(async () => {
    password().onChange({ target: { value: "synthetic-draft" } });
    findControl(tree, p => p.title === "Show password").onClick();
  });
  assert.equal(password().type, "text");
  findControl(tree, p => p.children === "Cancel").onClick();
  await render();
  assert.equal(tree, null);
  open = true;
  await render();
  assert.deepEqual({ visible: password().type === "text", length: password().value.length },
    { visible: false, length: 0 });
});

test("the create button becomes disabled when busy reaches the form", async (t) => {
  const Modal = loadCreateModal();
  let busy = false;
  let tree;
  const render = mountProbe(t, () => {
    tree = Modal({ open: true, busy, onClose() {}, onCreate: async () => {} });
  });
  await render();
  const name = findControl(tree, p => p.placeholder === "e.g. mc-squad");
  await act(async () => name.onChange({ target: { value: "audit" } }));
  const submit = () => findControl(tree, p => p.type === "submit");
  assert.equal(submit().disabled, false);
  busy = true;
  await render();
  assert.equal(submit().disabled, true);
});

async function handoverProbe(t, role = "peer") {
  let session;
  let snapshot;
  const calls = [];
  let failJoin = false;
  const render = mountProbe(t, () => { session = useSession(); });
  mockIPC((cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "cmd_join_room") {
      if (failJoin) throw new Error("Host unreachable");
      return { ...snapshot, host_instance_id: "new-host" };
    }
    if (cmd === "cmd_request_handover") return "transfer";
    return [];
  }, { shouldMockEvents: true });
  await render();
  snapshot = { ...session.roomState, active: true, channel_id: "channel", role,
    local_peer_id: "self", host_instance_id: "old-host", peers: [{ peer_id: "self", nickname: "Alice" }] };
  await act(async () => { await emit("room://state", snapshot); });
  return {
    get: () => session, calls,
    failJoin: value => { failJoin = value; },
    event: payload => act(async () => {
      await emit("room://handover", { handover_id: "transfer", channel_id: "channel", from_host_instance_id: "old-host", ...payload });
    }),
  };
}

test("an incoming transfer can be declined or accepted with the requested channel and capacity", async t => {
  const probe = await handoverProbe(t);
  const request = { status: "incoming_request", from_nickname: "Old host", mode: "persistent", max_members: 6 };
  await probe.event(request);
  assert.equal(probe.get().handoverState.incomingRequest.from_nickname, "Old host");
  await act(async () => probe.get().rejectHandover());
  assert.equal(probe.calls.find(c => c.cmd === "cmd_reject_handover").args.handoverId, "transfer");
  assert.equal(probe.get().roomState.active, true);
  await probe.event(request);
  await act(async () => probe.get().acceptHandover({ password: "", port: 0 }));
  const accept = probe.calls.find(c => c.cmd === "cmd_accept_handover").args;
  assert.deepEqual([accept.channelId, accept.maxMembers, accept.password], ["channel", 6, null]);
  assert.equal(probe.get().handoverState.incomingRequest, null);
});

test("host timeout and rejection clear pending transfer and preserve the current room", async t => {
  const probe = await handoverProbe(t, "host");
  for (const status of ["timeout", "rejected"]) {
    await act(async () => probe.get().requestHandover("target", true));
    assert.equal(probe.get().handoverState.pendingTarget, "target");
    await probe.event({ status, reason: "Declined" });
    assert.equal(probe.get().handoverState.pendingTarget, null);
    assert.equal(probe.get().roomState.host_instance_id, "old-host");
    assert.equal(probe.get().roomState.active, true);
  }
  assert.ok(!probe.calls.some(c => c.cmd === "cmd_stop_room"));
});

test("password-free migration joins automatically and an unreachable host can be retried", async t => {
  const probe = await handoverProbe(t);
  probe.failJoin(true);
  await probe.event({ status: "migrating", stay_as_peer: true, invite_code: "new-invite", password_required: false });
  assert.match(probe.get().handoverState.statusMessage, /Migration failed/);
  probe.failJoin(false);
  await act(async () => probe.get().completeHandoverJoin(""));
  const joins = probe.calls.filter(c => c.cmd === "cmd_join_room");
  assert.equal(joins.length, 2);
  assert.deepEqual(joins[0].args, { inviteCode: "new-invite", nickname: "Alice", password: null });
  assert.equal(probe.get().roomState.host_instance_id, "new-host");
});

test("password migration waits for entry and keeps the invite bound to the new host", async t => {
  const probe = await handoverProbe(t);
  await probe.event({ status: "migrating", stay_as_peer: true, invite_code: "new-invite", password_required: true });
  assert.ok(!probe.calls.some(c => c.cmd === "cmd_join_room"));
  assert.equal(probe.get().handoverState.passwordPromptForInvite.invite_code, "new-invite");
  await act(async () => probe.get().completeHandoverJoin("fixture"));
  assert.equal(probe.calls.find(c => c.cmd === "cmd_join_room").args.password, "fixture");
  assert.equal(probe.get().handoverState.passwordPromptForInvite, null);
});

test("former host choosing leave stops the room without joining the successor", async t => {
  const probe = await handoverProbe(t, "host");
  await probe.event({ status: "migrating", stay_as_peer: false, password_required: true });
  assert.equal(probe.get().roomState.active, false);
  assert.equal(probe.get().handoverState.leftAfterTransfer, 1);
  assert.ok(!probe.calls.some(c => c.cmd === "cmd_join_room"));
});
