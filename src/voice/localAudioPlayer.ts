interface PlayerActions {
  changed(): void;
  publish(track: MediaStreamTrack, title: string): Promise<void>;
  stop(): Promise<void>;
}

export class LocalAudioPlayer {
  readonly queue: { title: string; url: string }[] = [];
  index = -1;
  volume = 1;
  sharing = false;
  error: "filePlaybackError" | "monitorError" | "invalid_share_request" | null = null;
  private audio?: HTMLAudioElement;
  private graph?: ReturnType<LocalAudioPlayer["createGraph"]>;
  private send?: MediaStreamAudioDestinationNode;
  private silent = false;
  private sink = "";
  private routeVersion = 0;
  private playbackVersion = 0;
  private readonly actions: PlayerActions;

  constructor(actions: PlayerActions) { this.actions = actions; }
  get current() { return this.queue[this.index]; }
  get playing() { return !!this.audio && !this.audio.paused; }
  get duration() { return Number.isFinite(this.audio?.duration) ? this.audio!.duration : 0; }
  get position() { return this.audio?.currentTime || 0; }

  add(files: Iterable<File>) {
    for (const file of files) {
      const name = file.name.split(/[\\/]/).pop() || "";
      this.queue.push({title: name.replace(/\.[^.]+$/, "") || name, url: URL.createObjectURL(file)});
    }
    if (this.index < 0 && this.queue.length) this.select(0, false);
    this.actions.changed();
  }

  private element() {
    if (this.audio) return this.audio;
    const audio = this.audio = new Audio();
    audio.preload = "metadata";
    audio.ontimeupdate = audio.ondurationchange = audio.onplay = audio.onpause = this.actions.changed;
    audio.onerror = () => { if (this.current && audio.error) this.failPlayback(); };
    audio.onended = () => {
      if (this.index + 1 < this.queue.length) this.select(this.index + 1, true);
      else if (this.sharing) this.stop();
    };
    return audio;
  }

  private createGraph() {
    const context = new AudioContext();
    const source = context.createMediaElementSource(this.element());
    const gain = context.createGain();
    gain.gain.value = 0;
    const destination = context.createMediaStreamDestination();
    source.connect(gain);
    gain.connect(destination);
    const monitor = new Audio();
    monitor.srcObject = destination.stream;
    return {context, source, gain, destination, monitor};
  }

  private ensureGraph() {
    if (!this.graph) {
      this.graph = this.createGraph();
      void this.routeMonitor();
    }
    return this.graph;
  }

  private async routeMonitor() {
    const graph = this.graph;
    if (!graph) return;
    const version = ++this.routeVersion;
    graph.gain.gain.value = 0;
    try {
      if (graph.monitor.setSinkId) await graph.monitor.setSinkId(this.sink);
      else if (this.sink) throw new Error();
      if (version !== this.routeVersion) return;
      await graph.monitor.play();
      if (version !== this.routeVersion) return;
      this.routed = true;
      this.applyGain();
      if (this.error === "monitorError") this.error = null;
    } catch {
      if (version !== this.routeVersion) return;
      this.error = "monitorError";
    }
    this.actions.changed();
  }
  private routed = false;
  private applyGain() {
    if (this.graph) this.graph.gain.gain.value = this.routed && !this.silent ? this.volume : 0;
  }
  setOutput(sink: string | null, silent: boolean) {
    const changed = this.sink !== (sink ?? "");
    this.silent = silent;
    this.sink = sink ?? "";
    if (changed) { this.routed = false; void this.routeMonitor(); }
    this.applyGain();
  }
  setVolume(value: number) {
    this.volume = Math.max(0, Math.min(2, value));
    this.applyGain();
    this.actions.changed();
  }
  seek(seconds: number) {
    if (this.audio && this.duration) this.audio.currentTime = Math.max(0, Math.min(seconds, this.duration));
  }
  select(index: number, play = this.playing) {
    if (!this.queue[index]) return;
    this.playbackVersion++;
    this.index = index;
    this.error = null;
    this.element().src = this.current.url;
    if (this.sharing) void this.publish();
    if (play) void this.play();
    this.actions.changed();
  }
  remove(index: number) {
    const item = this.queue[index];
    if (!item) return;
    const play = this.playing;
    this.queue.splice(index, 1);
    if (index === this.index) {
      if (this.queue.length) this.select(Math.min(index, this.queue.length - 1), play);
      else {
        this.index = -1;
        if (this.sharing) this.stop();
        else this.pause();
        this.audio?.removeAttribute("src");
        this.audio?.load();
      }
    } else if (index < this.index) this.index--;
    URL.revokeObjectURL(item.url);
    this.actions.changed();
  }
  async play() {
    if (!this.current) return;
    const version = ++this.playbackVersion;
    try {
      const graph = this.ensureGraph();
      await Promise.all([graph.context.resume(), this.element().play()]);
    } catch {
      if (version === this.playbackVersion) this.failPlayback();
    }
  }
  pause() { this.playbackVersion++; this.audio?.pause(); }

  clear() {
    if (this.sharing) this.stop();
    else this.pause();
    this.index = -1;
    this.audio?.removeAttribute("src");
    this.audio?.load();
    for (const entry of this.queue.splice(0)) URL.revokeObjectURL(entry.url);
    this.actions.changed();
  }

  private failPlayback() {
    this.error = "filePlaybackError";
    if (this.sharing) this.stop();
    else this.pause();
    this.actions.changed();
  }
  private async publish() {
    const entry = this.current;
    try {
      const graph = this.ensureGraph();
      if (!this.send) {
        this.send = graph.context.createMediaStreamDestination();
        graph.source.connect(this.send);
      }
      await this.actions.publish(this.send.stream.getAudioTracks()[0], entry.title);
    } catch {
      if (this.sharing && this.current === entry) {
        this.error = "invalid_share_request";
        this.release();
      }
    }
  }
  start() {
    if (!this.current || this.sharing) return;
    this.sharing = true;
    this.error = null;
    void this.publish();
    if (this.sharing) void this.play();
    this.actions.changed();
  }
  stop() {
    this.release();
    void this.actions.stop().catch(() => { this.error = "invalid_share_request"; this.actions.changed(); });
  }
  release() {
    this.sharing = false;
    this.pause();
    if (this.send) {
      this.graph?.source.disconnect(this.send);
      this.send.stream.getTracks().forEach(track => track.stop());
      this.send = undefined;
    }
    this.actions.changed();
  }
  dispose() {
    this.release();
    this.routeVersion++;
    if (this.audio) {
      this.audio.onerror = this.audio.onended = this.audio.ontimeupdate = this.audio.ondurationchange =
        this.audio.onplay = this.audio.onpause = null;
      this.audio.removeAttribute("src");
      this.audio.load();
    }
    if (this.graph) {
      this.graph.monitor.pause();
      this.graph.monitor.srcObject = null;
      this.graph.destination.stream.getTracks().forEach(track => track.stop());
      void this.graph.context.close().catch(() => {});
    }
    for (const item of this.queue.splice(0)) URL.revokeObjectURL(item.url);
    this.index = -1;
    this.audio = this.graph = undefined;
    this.routed = false;
  }
}
