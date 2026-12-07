import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { summarizeMonitorLines, summarizeStressDir } from "./stress-summary.mjs";

const sample = { ts: "2026-12-06T00:00:00Z", wss_active: true, peer_count: 3,
  role: "peer", connection_state: "connected", ice_connection_state: "completed",
  rtc_rtt_ms: 12, packets_lost: 2, wss_rtt_ms: 100, anomalies: [] };

test("legacy samples count remote peers and loss increments, preserving unavailable jitter", () => {
  const lines = [sample, { ...sample, packets_lost: 3, rtc_rtt_ms: 18 },
    { ...sample, packets_lost: 1, rtc_rtt_ms: null, connection_state: "disconnected" }];
  const result = summarizeMonitorLines(lines.map(s => JSON.stringify(s)));
  assert.deepEqual(result, { samples: 3, invalidLines: 0, maxPeers: 2, avgRttMs: 15,
    p95RttMs: 18, packetsLost: 4, avgJitterMs: null, peakJitterMs: null,
    disconnectedRatio: 1/3, status: "WARN" });
});

test("directory reports pool observations across both log locations and tolerate missing or broken samples", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "rinco-summary-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal((await summarizeStressDir(dir)).global.status, "WARN");
  for (const [bot, folder] of [["bot-01","monitors"],["bot-02","monitor_logs"]]) {
    const target = path.join(dir, bot, "data", folder);
    await mkdir(target, { recursive: true });
    const metrics = [{ peer_id: "A", ice_state: "connected", rtc_rtt_ms: 10, packets_lost: 2, jitter_ms: 2 },
      { peer_id: "B", ice_state: "completed", rtc_rtt_ms: 20, packets_lost: 1, jitter_ms: 8 }];
    const row = bot === "bot-01" ? { ...sample, peer_metrics: metrics } : sample;
    await writeFile(path.join(target, "call_monitor_test.jsonl"), JSON.stringify(row) + (bot === "bot-02" ? "\n{bad\n{}" : ""));
  }
  await mkdir(path.join(dir, "bot-03"));
  const report = await summarizeStressDir(dir);
  assert.equal(report.instances.length, 3);
  assert.equal(report.instances.find(i => i.instance === "bot-01").status, "PASS");
  assert.deepEqual(report.global, { samples: 2, invalidLines: 2, maxPeers: 2, avgRttMs: 14,
    p95RttMs: 20, packetsLost: 5, avgJitterMs: 5, peakJitterMs: 8, disconnectedRatio: 0, status: "WARN" });
});
