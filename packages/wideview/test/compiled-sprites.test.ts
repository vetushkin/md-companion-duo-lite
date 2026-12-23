import { test } from "node:test";
import assert from "node:assert/strict";
import { Vdp } from "../../machine/src/vdp.ts";
import type { VdpHost } from "../../machine/src/vdp.ts";
import { forceRasterForTests } from "../../machine/src/raster.ts";
import { WideRenderer } from "../render.ts";
import type { MapSource } from "../render.ts";
const host: VdpHost = {
  dmaRead16: () => 0,
  cpuMclk: () => 0,
  setCpuMclk: () => {},
  setIrq: () => {},
  openBus: () => 0,
  count: () => {},
};
let seed = 0xfe128f7a;
const rand = (max: number) => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return (seed >>> 8) % max;
};
class Probe extends WideRenderer {
  line(y: number, width: number, from: number, to: number) {
    this.sprites.fill(0x55);
    Object.assign(this, { spriteLo: 0x7fffffff, spriteHi: -1 });
    this.drawSprites(y, width, from, to);
    const b = this as unknown as { spriteLo: number; spriteHi: number };
    return { pixels: this.sprites.slice(), lo: b.spriteLo, hi: b.spriteHi };
  }
}
function make() {
  forceRasterForTests(true);
  const vdp = new Vdp(host);
  forceRasterForTests(undefined);
  assert.ok(vdp.raster);
  return vdp;
}
test("compiled sprites match JS on randomized linked lists, sprite masks, clipping and relocated HUDs", () => {
  const vdp = make(),
    r = vdp.raster!,
    render = new Probe(vdp, { left: 80, right: 80, top: 25, bottom: 25 });
  const map: MapSource = {
    tile: () => 0,
    originX: new Int32Array(2),
    originY: new Int32Array(2),
    scrollX: new Int32Array(2),
    scrollY: new Int32Array(2),
    primary: 0,
    cover: () => 0,
    coverRgb: new Uint8Array(12),
    maskLeft: 8,
    parkedY: 511,
    spriteSet: new Uint8Array(80),
    spriteEntry: new Int16Array(320),
    ready: () => true,
    extraCount: 3,
    extraEntry: new Int16Array(12),
  };
  render.map = map;
  render.around = "map";
  render.mapDrawn = true;
  const ty = new Int16Array(80);
  const sx = new Int32Array(80),
    sy = new Int32Array(80);
  render.parkedSpriteY = 511;
  for (let i = 0; i < 65536; i++) vdp.vram[i] = rand(256);
  for (let n = 0; n < 550; n++) {
    const wide = n % 5 !== 0,
      h40 = n % 2 === 0,
      width = h40 ? 320 : 256,
      limit = n % 3 !== 0;
    vdp.reg[12] = Number(h40);
    vdp.reg[5] = 0x70;
    const table = 0xe000;
    render.setView(wide ? 80 : 0, wide ? 80 : 0, wide ? 25 : 0, wide ? 25 : 0);
    render.spriteLimit = limit;
    render.spriteTrueY = n % 3 ? ty : null;
    Object.assign(render, {
      spriteMap: wide && n % 4 === 0 ? map : null,
      cutX: wide ? n % 12 : 0,
      cutY: wide ? n % 7 : 0,
      spriteInX: sx,
      spriteInY: sy,
    });
    const count = 1 + rand(h40 ? 80 : 64);
    vdp.sat.fill(0);
    map.spriteSet.fill(0);
    for (let i = 0; i < count; i++) {
      const y = rand(7) === 0 ? 511 : rand(128) + 80,
        x = rand(9) === 0 ? 0 : rand(9) === 0 ? 65536 - rand(140) : rand(640);
      const size = rand(16),
        attr = rand(65536);
      vdp.sat.set([y >> 8, y & 255, size, i === count - 1 ? 0 : i + 1], i * 8);
      vdp.vram.set([attr >> 8, attr & 255, x >> 8, x & 255], table + i * 8 + 4);
      ty[i] = rand(3) ? rand(200) + 90 : -32768;
      if (rand(5) === 0) {
        map.spriteSet[i] = 1 + rand(2);
        map.spriteEntry.set([rand(500) - 100, rand(160) - 40, size, attr], i * 4);
      }
      sx[i] = rand(20) - 10;
      sy[i] = rand(20) - 10;
    }
    for (let i = 0; i < 12; i += 4) map.extraEntry!.set([rand(500) - 100, rand(160) - 40, rand(16), rand(65536)], i);
    for (let k = 0; k < 8; k++) {
      const y = rand(180) - 30,
        from = rand(100),
        to = Math.min(render.outWidth, from + rand(480));
      r.spritesEnabled = false;
      const expected = render.line(y, width, from, to);
      r.spritesEnabled = true;
      assert.deepEqual(render.line(y, width, from, to), expected, `case ${n} line ${y}`);
    }
  }
});
test("compiled collision scan matches JS flags and persisted line history", () => {
  const v = make(),
    r = v.raster!;
  const scan = v as unknown as { scanSpriteFlags(y: number): void; prevLineLastXNonZero: boolean };
  for (let i = 0; i < 65536; i++) v.vram[i] = rand(256);
  for (let n = 0; n < 200; n++) {
    v.reg[1] = 0x40;
    v.reg[5] = 0x70;
    v.reg[12] = n % 2;
    const count = 1 + rand(v.reg[12] ? 80 : 64);
    v.sat.fill(0);
    for (let i = 0; i < count; i++) {
      const y = rand(45) + 140,
        x = rand(4) ? rand(512) : 0,
        size = rand(16),
        attr = rand(65536);
      v.sat.set([y >> 8, y & 255, size, i === count - 1 ? 0 : i + 1], i * 8);
      v.vram.set([attr >> 8, attr & 255, x >> 8, x & 255], 0xe000 + i * 8 + 4);
    }
    for (let y = 0; y < 80; y++) {
      const status = rand(128),
        prev = rand(2) !== 0;
      const run = (compiled: boolean) => {
        r.spritesEnabled = compiled;
        v.status = status;
        scan.prevLineLastXNonZero = prev;
        r.collision.fill(0);
        scan.scanSpriteFlags(y);
        return [v.status, scan.prevLineLastXNonZero, ...r.collision];
      };
      assert.deepEqual(run(true), run(false), `case ${n} line ${y}`);
    }
  }
});
