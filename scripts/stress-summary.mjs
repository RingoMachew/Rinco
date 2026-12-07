import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const valid = n => Number.isFinite(n) && n >= 0;
const connected = state => state === "connected" || state === "completed";
const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;

function counters() {
  return { samples: 0, invalidLines: 0, maxPeers: 0, packetsLost: 0, disconnected: 0, rtts: [], jitters: [] };
}

function consume(lines, totals) {
  // Loss counters are cumulative within a connection. A new file starts a session.
  let lastLoss = new Map();
  for (const line of lines) {
    if (!line.trim()) continue;
    let sample;
    try { sample = JSON.parse(line); } catch { totals.invalidLines++; continue; }
    if (!Number.isInteger(sample?.peer_count) || sample.peer_count < 0 ||
        typeof sample.wss_active !== "boolean" || typeof sample.connection_state !== "string") {
      totals.invalidLines++;
      continue;
    }
    const peers = Math.max(0, sample.peer_count - 1); // membership includes self
    const metrics = Array.isArray(sample.peer_metrics) ? sample.peer_metrics : null;
    totals.samples++;
    totals.maxPeers = Math.max(totals.maxPeers, peers);
    const up = peers > 0 && sample.wss_active && !sample.signaling_reconnecting &&
      connected(sample.connection_state) && connected(sample.ice_connection_state) &&
      (!metrics || (metrics.length === peers && metrics.every(p => connected(p?.ice_state))));
    if (!up) totals.disconnected++;

    const observations = metrics ?? [{ peer_id: "aggregate", packets_lost: sample.packets_lost,
      rtc_rtt_ms: sample.rtc_rtt_ms, jitter_ms: sample.jitter_ms }];
    const nextLoss = new Map();
    for (const p of observations) {
      if (!p || typeof p.peer_id !== "string") continue;
      if (valid(p.rtc_rtt_ms)) totals.rtts.push(p.rtc_rtt_ms);
      if (valid(p.jitter_ms)) totals.jitters.push(p.jitter_ms);
      if (valid(p.packets_lost)) {
        const prev = lastLoss.get(p.peer_id) ?? 0;
        totals.packetsLost += p.packets_lost >= prev ? p.packets_lost - prev : p.packets_lost;
        nextLoss.set(p.peer_id, p.packets_lost);
      }
    }
    lastLoss = nextLoss;
  }
}

function result(t) {
  const sorted = t.rtts.sort((a, b) => a - b);
  return {
    status: t.samples && !t.invalidLines && !t.disconnected ? "PASS" : "WARN",
    samples: t.samples, invalidLines: t.invalidLines, maxPeers: t.maxPeers,
    avgRttMs: mean(sorted), p95RttMs: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null,
    packetsLost: t.packetsLost, avgJitterMs: mean(t.jitters),
    peakJitterMs: t.jitters.length ? t.jitters.reduce((a, b) => Math.max(a, b)) : null,
    disconnectedRatio: t.samples ? t.disconnected / t.samples : null,
  };
}

export function summarizeMonitorLines(lines) {
  const totals = counters();
  consume(typeof lines === "string" ? lines.split(/\r?\n/) : lines, totals);
  return result(totals);
}

export async function summarizeStressDir(baseDir) {
  const instances = new Map();
  async function visit(dir) {
    const isMonitorDir = ["monitors", "monitor_logs"].includes(path.basename(dir)) &&
      path.basename(path.dirname(dir)) === "data";
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory() && entry.name !== "webview2") {
        if (/^bot-\d+$/i.test(entry.name)) instances.set(path.relative(baseDir, file), counters());
        await visit(file);
      } else if (isMonitorDir && entry.isFile() && entry.name.endsWith(".jsonl")) {
        const instance = path.relative(baseDir, path.dirname(path.dirname(dir))) || ".";
        if (!instances.has(instance)) instances.set(instance, counters());
        consume((await readFile(file, "utf8")).split(/\r?\n/), instances.get(instance));
      }
    }
  }
  await visit(baseDir);
  const global = counters();
  const rows = [];
  for (const [instance, t] of instances) {
    rows.push({ instance, ...result(t) });
    for (const key of ["samples", "invalidLines", "packetsLost", "disconnected"]) global[key] += t[key];
    global.maxPeers = Math.max(global.maxPeers, t.maxPeers);
    for (const value of t.rtts) global.rtts.push(value);
    for (const value of t.jitters) global.jitters.push(value);
  }
  const summary = result(global);
  if (rows.some(row => row.status === "WARN")) summary.status = "WARN";
  return { instances: rows, global: summary };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    if (!process.argv[2]) throw new Error("Usage: node scripts/stress-summary.mjs <BaseDir>");
    const report = await summarizeStressDir(process.argv[2]);
    console.table([...report.instances, { instance: "ALL", ...report.global }]);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
