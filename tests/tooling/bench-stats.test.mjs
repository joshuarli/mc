import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePmBench, parseRecorderCsv, percentile, summarizeFrameDeltas } from "../../scripts/bench.mjs";

test("percentile uses nearest-rank on sorted values", () => {
  assert.equal(percentile([1, 2, 3, 4], 50), 2);
  assert.equal(percentile([1, 2, 3, 4], 95), 4);
  assert.equal(percentile([1, 2, 3, 4], 100), 4);
  assert.equal(percentile([], 50), null);
});

test("frame summary computes average, p99 and 1 percent low from deltas", () => {
  const deltas = Array.from({ length: 1000 }, () => 10_000_000);
  deltas.push(100_000_000);
  const summary = summarizeFrameDeltas(deltas);
  assert.equal(summary.frames, 1001);
  assert.equal(summary.medianMs, 10);
  assert.equal(summary.p99Ms, 10);
  assert.equal(summary.worstMs, 100);
  assert.ok(summary.avgFps > 90 && summary.avgFps < 100);
  assert.ok(summary.onePctLowFps < summary.avgFps);
  assert.equal(summarizeFrameDeltas([]), null);
});

test("recorder csv parser separates frame and tick sections", () => {
  const csv = [
    "# scene=traverse frames=3 ticks=2 heapUsedBytes=12345",
    "# frame_delta_ns",
    "10000000",
    "20000000",
    "# tick_delta_ns",
    "50000000",
    ""
  ].join("\n");
  const parsed = parseRecorderCsv(csv);
  assert.equal(parsed.scene, "traverse");
  assert.equal(parsed.heapUsedBytes, 12345);
  assert.deepEqual(parsed.frameDeltas, [10000000, 20000000]);
  assert.deepEqual(parsed.tickDeltas, [50000000]);
});

test("pm bench parser reads upstream result fields and invalid marker", () => {
  const text = [
    "Pure Metal benchmark",
    "Backend: Metal",
    "Resolution: 3024x1898",
    "Frames: 22542 in 30.0 s",
    "Average FPS: 751.4",
    "Median frame ms: 1.30",
    "1% low FPS: 356.3",
    "0.1% low FPS: 153.7",
    "Worst frame ms: 29.81",
    ""
  ].join("\n");
  const parsed = parsePmBench(text);
  assert.equal(parsed.backend, "Metal");
  assert.equal(parsed.avgFps, "751.4");
  assert.equal(parsed.onePctLowFps, "356.3");
  assert.equal(parsed.invalid, null);
  assert.equal(parsePmBench("INVALID: setup commands failed (x)\n").invalid,
    "INVALID: setup commands failed (x)");
});
