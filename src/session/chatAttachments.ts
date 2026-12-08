import { invoke } from "@tauri-apps/api/core";
import type { ChatAttachmentMeta } from "./types.ts";

export type AttachmentKind = "image" | "file";
export function preflight(file: File, kind: AttachmentKind) {
  if (file.size > (kind === "image" ? 4 : 16) * 1024 * 1024)
    throw Error(kind === "image" ? "attachment_image_large" : "attachment_file_large");
  if (kind === "image" && !file.size) throw Error("attachment_image_type");
}

// The room owns a single stop-and-wait stream. A hidden thumbnail can cancel its queued read.
export class ChatTransfers {
  private tail = Promise.resolve();
  private active = true;
  readonly host: string;
  constructor(host: string) { this.host = host; }
  dispose() { this.active = false; }
  activate() { this.active = true; }
  private queue<T>(work: () => Promise<T>, signal?: AbortSignal) {
    const task = this.tail.then(() => {
      if (!this.active || signal?.aborted) throw Error("chat_unavailable");
      return work();
    });
    this.tail = task.then(() => {}, () => {});
    return task;
  }
  send(file: File, kind: AttachmentKind, text: string, mentions: string[], mentionAll: boolean) {
    preflight(file, kind);
    return this.queue(async () => {
      const header = new TextEncoder().encode(JSON.stringify({host_instance_id: this.host, kind,
        name: Array.from(file.name).slice(0,120).join(""), text, mentions, mention_all: mentionAll}));
      const frame = new Uint8Array(4 + header.length + file.size);
      new DataView(frame.buffer).setUint32(0, header.length, true);
      frame.set(header, 4);
      frame.set(new Uint8Array(await file.arrayBuffer()), 4 + header.length);
      if (!this.active) throw Error("chat_unavailable");
      await invoke("cmd_send_chat_attachment", frame);
    });
  }
  fetch(attachment: ChatAttachmentMeta, signal: AbortSignal) {
    return this.queue(async () => {
      const bytes = await invoke<ArrayBuffer>("cmd_fetch_chat_attachment", {hostInstanceId: this.host, attachment});
      if (!this.active || signal.aborted) throw Error("chat_unavailable");
      return new Blob([bytes], {type: attachment.mime});
    }, signal);
  }
}
