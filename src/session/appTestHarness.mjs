import { createRequire } from "node:module";
import { act, Children, createElement, isValidElement } from "react";
import { createRoot } from "react-dom/client";
import { buildSync } from "esbuild";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";

// Null-rendering React host. Only the browser and IPC boundaries are simulated.
export function mount(t, read, ipc = () => []) {
  const doc = Object.assign(new EventTarget(), { nodeType: 9 });
  globalThis.window = Object.assign(new EventTarget(), {
    document: doc, crypto: globalThis.crypto, HTMLIFrameElement: class {}, setInterval, clearInterval,
  });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(Object.assign(new EventTarget(), { nodeType: 1, tagName: "DIV", ownerDocument: doc }));
  mockIPC(ipc, { shouldMockEvents: true });
  function Probe() { return read() ?? null; }
  t.after(async () => {
    await act(async () => root.unmount());
    clearMocks();
    delete globalThis.window;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  });
  return () => act(async () => root.render(createElement(Probe)));
}

export const event = (name, payload) => act(async () => { await emit(name, payload); });

const renderedChildren = new WeakMap();

export function findProps(node, predicate) {
  if (!isValidElement(node)) return;
  if (predicate(node.props)) return node.props;
  if (renderedChildren.has(node.props)) return findProps(renderedChildren.get(node.props), predicate);
  return Children.toArray(node.props.children).map(child => findProps(child, predicate)).find(Boolean);
}

export function component(path, name) {
  const code = buildSync({ entryPoints: [path], write: false,
    bundle: true, packages: "external", platform: "node", format: "cjs", jsx: "automatic" });
  const mod = { exports: {} };
  new Function("module", "exports", "require", code.outputFiles[0].text)(mod, mod.exports, createRequire(import.meta.url));
  return mod.exports[name];
}

// Render the application hooks, navigation and actual modal form. Stub only desktop/media APIs.
export async function mountApp(t, ipc = () => [], renderScreens, stressConfig = null) {
  const App = component("src/ui/RincoApp.tsx", "RincoApp");
  const Modal = component("src/ui/modals/HandoverModal.tsx", "HandoverModal");
  const calls = [], tracks = [], connections = [];
  const layoutTrees = new Map();
  let tree, dialog, menuTree;
  function Form(props) { dialog = Modal(props); return null; }
  function Menus({node, children}) {
    const content = node.type(node.props);
    menuTree = Children.toArray(content.props.children).slice(1);
    return createElement(content.type, {value: content.props.value}, children);
  }
  function Layout({node}) {
    const content = node.type(node.props);
    layoutTrees.set(node.type.name, content);
    renderedChildren.set(node.props, content);
    if (renderScreens) return renderScreens(content);
    const form = findProps(content, p => typeof p.onRequest === "function");
    return form && createElement(Form, form);
  }
  function layouts(node) {
    if (!isValidElement(node)) return [];
    if (["AppBanners", "AppModals"].includes(node.type.name)) {
      return [createElement(Layout, { key: node.type.name, node })];
    }
    return Children.toArray(node.props.children).flatMap(layouts);
  }
  const render = mount(t, () => {
    tree = App();
    dialog = null;
    return createElement(tree.type, { language: tree.props.language },
      createElement(Menus, {node: tree.props.children}, layouts(tree), renderScreens?.(tree)));
  }, (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "cmd_request_handover") return "transfer";
    if (cmd === "cmd_get_stress_config") return stressConfig;
    return ipc(cmd, args);
  });
  globalThis.document = Object.assign(new EventTarget(), { documentElement: { setAttribute() {} }, createElement: () => ({ pause() {}, remove() {} }) });
  globalThis.RTCPeerConnection = class {
    constructor() { connections.push(this); }
    connectionState = "new";
    addTrack() { return { replaceTrack: async () => {} }; }
    async getStats() { return new Map(); }
    close() { this.connectionState = "closed"; }
  };
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: Object.assign(new EventTarget(), {
    enumerateDevices: async () => [],
    getUserMedia: async () => {
      const track = { readyState: "live", stop() { this.readyState = "ended"; } };
      tracks.push(track);
      return { getAudioTracks: () => [track] };
    },
  }) });
  t.after(() => { delete globalThis.document; delete globalThis.RTCPeerConnection; delete navigator.mediaDevices; });
  await render();
  const props = pred => findProps(tree, pred) ??
    [...layoutTrees.values(), ...menuTree].map(node => findProps(node, pred)).find(Boolean);
  const idle = props(p => p.activeView).roomState;
  const peer = (id, role, nickname) => ({ peer_id: id, role, nickname, capabilities: ["host_handover_v1"] });
  const room = { ...idle, active: true, role: "host", mode: "persistent", host_instance_id: "old",
    channel_id: "channel", local_peer_id: "a", peers: [peer("a", "host", "Alpha"), peer("b", "peer", "Bot-01")] };
  const submit = () => act(async () => findProps(dialog, p => p.onSubmit).onSubmit({ preventDefault() {} }));
  return { calls, props, tracks, connections, idle, room, submit, field: pred => findProps(dialog, pred) };
}

export async function mountScreens(t, names, ipc) {
  // Inspect real React screen/row components while mocking only the native boundaries.
  const screens = new Map();
  function inspect(node) {
    if (Array.isArray(node)) return node.flatMap(inspect);
    if (!isValidElement(node)) return [];
    const children = ["MemberCard", "VoiceRoomHeader", "RoomManageMenu", "VoiceDock", "DeviceControl", "SettingsAppearanceTab", "SettingsAudioTab",
      "SettingsNetworkTab", "DiagnosticsInspector"];
    if (names.includes(node.type.name) || children.includes(node.type.name)) {
      return [createElement(Screen, {key: node.type.name + (node.key ?? ""), node})];
    }
    return Children.toArray(node.props.children).flatMap(inspect);
  }
  function Screen({node}) {
    const content = node.type(node.props);
    renderedChildren.set(node.props, content);
    screens.set(node.type.name, createElement("div", null, content));
    return inspect(content);
  }
  const app = await mountApp(t, ipc, inspect);
  const find = (screen, predicate) => findProps(screens.get(screen), predicate);
  const button = (screen, label) => find(screen, p => p.onClick && Children.toArray(p.children)
    .some(c => c === label || (isValidElement(c) && c.props.children === label)));
  return {...app, find, button};
}
