import { test } from "node:test";
import assert from "node:assert/strict";
import { Genesis } from "../src/genesis.ts";
import { Renderer, PLANE_CELLS, hScrollRow } from "../src/render.ts";

class SpanRenderer extends Renderer {
  span(y: number, table: number, which: number, from: number, to: number) {
    const dst = new Uint8Array(768).fill(0xdd);
    this.drawPlane(dst, y, table, which, from, to);
    return dst;
  }
}

test("packed tile spans match the original pixel-by-pixel renderer for all scroll modes", () => {
  const m = new Genesis(new Uint8Array(0x10000), { render: false });
  const { reg, vram, vsram } = m.vdp;
  const r = new SpanRenderer(m.vdp);
  let seed = 0x134fb912;
  const rand = (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % max;
  };
  for (let i = 0; i < vram.length; i++) vram[i] = rand(256);
  for (let i = 0; i < vsram.length; i++) vsram[i] = rand(1024);
  const word = (at: number) => (vram[at & 0xffff] << 8) | vram[(at + 1) & 0xffff];
  for (let n = 0; n < 800; n++) {
    reg[11] = n % 8;
    reg[16] = rand(256);
    reg[13] = rand(64);
    r.left = rand(130);
    const from = rand(180),
      to = from + rand(480),
      y = rand(300),
      table = rand(0x10000),
      which = rand(2);
    const planeW = PLANE_CELLS[reg[16] & 3],
      planeH = PLANE_CELLS[(reg[16] >> 4) & 3];
    const hScroll = word(((reg[13] & 0x3f) << 10) + hScrollRow(reg[11] & 3, y) * 4 + which * 2) & 0x3ff;
    const expected = new Uint8Array(768).fill(0xdd);
    for (let i = from; i < to; i++) {
      const x = i - r.left;
      const vIndex = which + (reg[11] & 4 ? Math.min(19, Math.max(0, x >> 4)) << 1 : 0);
      const py = (y + (vsram[vIndex] & 0x3ff)) & (planeH * 8 - 1);
      const px = (x - hScroll) & (planeW * 8 - 1);
      const entry = word(table + (((py >> 3) * planeW + (px >> 3)) << 1));
      const fx = entry & 0x0800 ? 7 - (px & 7) : px & 7;
      const fy = entry & 0x1000 ? 7 - (py & 7) : py & 7;
      const byte = vram[(((entry & 0x7ff) << 5) + (fy << 2) + (fx >> 1)) & 0xffff];
      expected[i] = ((entry >> 8) & 0x80) | ((entry >> 9) & 0x30) | (fx & 1 ? byte & 15 : byte >> 4);
    }
    assert.deepEqual(r.span(y, table, which, from, to), expected, `span ${n}`);
  }
});
