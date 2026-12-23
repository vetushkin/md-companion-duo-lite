import { test } from "node:test";
import assert from "node:assert/strict";
import { forceRasterForTests, newRaster } from "../src/raster.ts";
function make() {
  forceRasterForTests(true);
  const r = newRaster();
  forceRasterForTests(undefined);
  assert.ok(r, "compiled raster instantiated");
  return r;
}
let seed = 0x123a456b;
function rand(n: number) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return (seed >>> 8) % n;
}
function word(ram: Uint8Array, p: number) {
  return (ram[p & 65535] << 8) | ram[(p + 1) & 65535];
}
function pixel(vram: Uint8Array, entry: number, x: number, y: number) {
  x = entry & 2048 ? 7 - x : x;
  y = entry & 4096 ? 7 - y : y;
  const byte = vram[((entry & 2047) << 5) + (y << 2) + (x >> 1)];
  return ((entry >> 8) & 128) | ((entry >> 9) & 48) | (x & 1 ? byte & 15 : byte >> 4);
}
test("compiled plane spans match per-pixel reference in normal and column-scroll modes", () => {
  const r = make();
  for (let i = 0; i < r.vram.length; i++) r.vram[i] = rand(256);
  for (let i = 0; i < r.vsram.length; i++) r.vsram[i] = rand(1024);
  for (let n = 0; n < 800; n++) {
    const pw = [32, 64, 128][rand(3)],
      ph = [32, 64, 128][rand(3)];
    const from = rand(240),
      to = from + rand(480),
      left = rand(240),
      y = rand(300),
      table = rand(65536),
      which = rand(2),
      hs = rand(1024),
      cs = n & 1;
    const expected = new Uint8Array(2048).fill(0xdd);
    r.layers[which].fill(0xdd);
    for (let i = from; i < to; i++) {
      const x = i - left,
        vi = which + (cs ? Math.max(0, Math.min(19, x >> 4)) << 1 : 0);
      const px = (x - hs) & (pw * 8 - 1),
        py = (y + (r.vsram[vi] & 1023)) & (ph * 8 - 1);
      expected[i] = pixel(r.vram, word(r.vram, table + (((py >> 3) * pw + (px >> 3)) << 1)), px & 7, py & 7);
    }
    r.wasm.draw_plane(which, y, table, which, from, to, left, pw, ph, hs, cs);
    assert.deepEqual(r.layers[which], expected, `span ${n}`);
  }
});
test("compiled map tiles match original tile flips; external tile-bank spans are rejected atomically", () => {
  const r = make();
  for (let i = 0; i < r.vram.length; i++) r.vram[i] = rand(256);
  for (let n = 0; n < 500; n++) {
    const layer = n & 1,
      row = r.rows[layer];
    for (let i = 0; i < row.length; i++) row[i] = rand(65536);
    const from = rand(150),
      to = from + rand(520),
      ox = rand(2000) - 1000,
      first = ox >> 3,
      fy = rand(8);
    const expected = new Uint8Array(2048).fill(0xdd);
    r.layers[layer].fill(0xdd);
    for (let i = from; i < to; i++) expected[i] = pixel(r.vram, row[((ox + i) >> 3) - first], (ox + i) & 7, fy);
    assert.equal(r.wasm.draw_map(layer, from, to, ox, first, fy), 1);
    assert.deepEqual(r.layers[layer], expected);
    if (to > from) {
      row[((ox + from) >> 3) - first] = 0x10000;
      assert.equal(r.wasm.draw_map(layer, from, to, ox, first, fy), 0);
      assert.deepEqual(r.layers[layer], expected, "no partial writes on fallback");
    }
  }
});

function front(s: number, a: number, b: number, back: number) {
  if ((s & 0x8f) > 0x80) return s & 63;
  if ((a & 0x8f) > 0x80) return a & 63;
  if ((b & 0x8f) > 0x80) return b & 63;
  return s & 15 ? s & 63 : a & 15 ? a & 63 : b & 15 ? b & 63 : back;
}
function shadow(s: number, a: number, b: number, back: number) {
  const af = (a & 0x8f) > 0x80;
  const bf = (b & 0x8f) > 0x80;
  let shade = (a | b) & 128 ? 0 : 64;
  let c = af ? a : bf ? b : a & 15 ? a : b & 15 ? b : back;
  if (s & 15 && (s & 128 || !(af || bf))) {
    if ((s & 62) === 62) shade = s & 1 ? 64 : shade ? 0 : 128;
    else {
      c = s;
      if (s & 128 || (s & 15) === 14) shade = 0;
    }
  }
  return shade + (c & 63);
}
test("compiled composition preserves priority, shadow and moved-panel cover color at partial tile edges", () => {
  const r = make();
  for (let n = 0; n < 300; n++) {
    for (const layer of r.layers) for (let i = 0; i < layer.length; i++) layer[i] = rand(256);
    for (let i = 0; i < r.palette.length; i++) r.palette[i] = i + 0xff000000;
    for (let i = 0; i < r.covers.length; i++) r.covers[i] = i + 0x12340000;
    for (let i = 0; i < r.cover.length; i++) r.cover[i] = rand(3) ? 0 : rand(256);
    const from = rand(400),
      to = from + rand(1000),
      ox = rand(4000) - 2000,
      first = ox >> 3,
      back = rand(64),
      sh = n & 1,
      useCover = (n >> 1) & 1;
    const expected = new Uint32Array(2048).fill(0xdeadbeef);
    r.output.fill(0xdeadbeef);
    for (let i = from; i < to; i++) {
      const a = r.layers[0][i],
        b = r.layers[1][i],
        s = r.layers[2][i],
        hide = useCover ? r.cover[((ox + i) >> 3) - first] : 0;
      expected[i] = hide
        ? s & 64 && s & 15
          ? r.palette[s & 63]
          : r.covers[hide]
        : r.palette[sh ? shadow(s, a, b, back) : front(s, a, b, back)];
    }
    r.wasm.compose(from, to, back, sh, useCover, ox, first);
    assert.deepEqual(r.output, expected, `composition ${n}`);
  }
});

test("SIMD and direct frame output match scalar for mixed priorities, covers, shadows and clipped spans", () => {
  const r = make();
  assert.ok(r.simdAvailable, "Node supports SIMD");
  for (let n = 0; n < 600; n++) {
    for (const layer of r.layers) for (let i = 0; i < layer.length; i++) layer[i] = rand(256);
    for (let i = 0; i < r.palette.length; i++) r.palette[i] = rand(0xffffff) | 0xff000000;
    for (let i = 0; i < r.covers.length; i++) r.covers[i] = rand(0xffffff) | 0xff000000;
    for (let i = 0; i < r.cover.length; i++) r.cover[i] = rand(5) ? 0 : rand(256);
    const from = rand(300),
      to = from + rand(1200),
      ox = rand(2000) - 1000,
      first = ox >> 3,
      back = rand(64),
      sh = n % 3 === 0 ? 1 : 0,
      cover = n % 4 === 0 ? 0 : 1;
    const base = rand(200000),
      slot = n & 1,
      frame = r.frames[slot];
    r.output.fill(0xdeadbeef);
    r.wasm.compose(from, to, back, sh, cover, ox, first);
    const expected = r.output.slice();
    for (const simd of [0, 1]) {
      r.output.fill(0xdeadbeef);
      r.wasm.compose_experimental(from, to, back, sh, cover, ox, first, -1, 0, simd);
      assert.deepEqual(r.output, expected, `line ${n} SIMD ${simd}`);
      frame.fill(0xdeadbeef, base, base + 2048);
      r.wasm.compose_experimental(from, to, back, sh, cover, ox, first, slot, base, simd);
      assert.deepEqual(frame.subarray(base, base + 2048), expected, `direct frame ${n} SIMD ${simd}`);
    }
  }
  r.sharedFrameEnabled = true;
  const a = r.newFrame(320 * 224)!,
    b = r.newFrame(480 * 270)!;
  assert.notEqual(a.byteOffset, b.byteOffset);
  a.fill(42);
  b.fill(23);
  assert.equal(a[0], 42);
  assert.equal(r.newFrame(1000 * 1000), null);
});
