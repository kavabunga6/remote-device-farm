import assert from 'node:assert/strict';
import test from 'node:test';
import { NvencResolution, fitsFullFrame, isStreamMaxSize, sdStreamSide } from './stream-resolution.mjs';

const limits = [2400, 1920, 1600, 1280, 960, 720];
const screen = { width: 1080, height: 2400 };
function rng(seed) { return () => (seed = Math.imul(1664525, seed) + 1013904223 >>> 0); }

test('generated sides preserve native dimensions, never upscale, and stay within the raw allocation budget', () => {
  const rand = rng(5021);
  for (let i = 0; i < 5000; i++) {
    const width = 300 + rand() % 6000, height = 300 + rand() % 6000;
    const cap = [undefined, 0, ...limits][rand() % 8];
    const { side } = new NvencResolution({ width, height }, cap);
    const long = Math.max(width, height);
    assert.ok(side <= Math.min(long, cap || long));
    assert.ok(fitsFullFrame(side, Math.ceil(side * Math.min(width, height) / long)));
    if (fitsFullFrame(width, height)) assert.equal(side, Math.min(cap || long, long));
    assert.equal(side, new NvencResolution({ width: height, height: width }, cap).side);
  }
  for (const invalid of [-1, 1, 719, 721, 1200, 1600.5, 2401, '720', null, NaN, {}, true]) {
    assert.equal(isStreamMaxSize(invalid), false);
    assert.throws(() => new NvencResolution(screen, invalid));
  }
});

test('generated idle, low refresh, stutters, replays and sustained pressure only step auto down one rung', () => {
  for (let seed = 0; seed < 80; seed++) {
    const rand = rng(775 + seed);
    const manual = [undefined, 0, ...limits][seed % 8];
    const q = new NvencResolution(screen, manual, Date.now, new Map());
    let t = 0, index = 0;
    for (let i = 0; i < 60; i++) {
      const kind = rand() % 5;
      for (let j = 0; j < 36; j++) {
        const dt = [300000, 41667, 16667, 30000, 30000][kind] + rand() % 250;
        const cost = [25000, 1000, 12000, j === 0 ? 29000 : 1000, 22000][kind];
        const change = q.observe(t += dt, cost);
        if (change) {
          assert.equal(manual, undefined);
          assert.equal(kind, 4);
          index++;
        }
        assert.equal(q.side, manual || limits[index]);
        assert.equal(q.observe(t + 1, 0), false);
      }
      t += 300000;
    }
  }
});

test('learn only verified throughput, only for this geometry and for ten minutes', () => {
  let ms = 100, t = 0;
  const cache = new Map(), make = (size = screen, cap) => new NvencResolution(size, cap, () => ms, cache);
  const q = make();
  for (let i = 0; i < 72; i++) q.observe(t += 30000, 28000);
  assert.equal(q.side, 1600);
  assert.equal(make().side, 2400);
  for (let i = 0; i < 108; i++) q.observe(t += 16667, 12000);
  assert.equal(make().side, 1600);
  assert.equal(make({ width: 2400, height: 1080 }).side, 1600);
  assert.equal(make({ width: 1080, height: 2340 }).side, 2340);
  for (const cap of [0, ...limits]) assert.equal(make(screen, cap).side, cap || 2400);
  ms += 600000;
  assert.equal(make().side, 2400);
  for (let i = 0; i < 100; i++) {
    const sample = make({ width: 960, height: 2200 + i });
    for (let n = 0; n < 36; n++) sample.observe(t += 30000, 25000);
    for (let n = 0; n < 108; n++) sample.observe(t += 16667, 14000);
    assert.ok(cache.size <= 32);
  }
});

test('generated SD predictions fit both orientations, preserve smaller screens and respect every manual choice', () => {
  const rand = rng(91912);
  for (let i = 0; i < 4000; i++) {
    const width = 128 + rand() % 6000, height = 128 + rand() % 6000;
    const long = Math.max(width, height), short = Math.min(width, height);
    const side = sdStreamSide({ width, height });
    assert.equal(side, sdStreamSide({ width: height, height: width }));
    assert.ok(side <= Math.min(long, 848));
    assert.ok(Math.ceil(short * side / long) <= 480);
    if (long <= 848 && short <= 480) assert.equal(side, long);
    else assert.equal(side % 8, 0);
    const cap = [undefined, 0, ...limits][i % 8];
    const q = new NvencResolution({ width, height, predictSd: true }, cap);
    assert.equal(q.side, cap === undefined ? side : new NvencResolution({ width, height }, cap).side);
    assert.equal(q.auto, cap === undefined);
  }
  assert.equal(sdStreamSide({ width: 1600, height: 1200 }), 640);
  assert.equal(sdStreamSide(screen), 848);
  assert.equal(sdStreamSide({ width: 411, height: 721 }), 721);
  for (const width of ['720', NaN, 0, {}, null, undefined, -1, Infinity]) {
    assert.equal(sdStreamSide({ width, height: 640 }), 848);
  }
});

test('predicted NVENC starts stay adaptive without contaminating normal startup measurements', () => {
  const cache = new Map(), make = predictSd => new NvencResolution({ ...screen, predictSd }, undefined, () => 1, cache);
  const low = make(true);
  let t = 0;
  for (let i = 0; i < 108; i++) low.observe(t += 16667, 11000);
  assert.equal(cache.size, 0);
  for (let i = 0; i < 36; i++) low.observe(t += 30000, 22000);
  assert.equal(low.side, 720);
  for (let i = 0; i < 108; i++) low.observe(t += 16667, 11000);
  assert.equal(make(true).side, 720);
  assert.equal(make(false).side, 2400);
});
