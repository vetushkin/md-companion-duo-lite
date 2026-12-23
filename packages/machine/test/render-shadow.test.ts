// Invented video memory: shadow/highlight mode (register 12 bit 3) and the left-column blank
// (register 0 bit 5). Colours are chosen so that every shade of every colour is a different pixel.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Genesis } from "../src/index.ts";
import type { Renderer } from "../src/render.ts";
import { drawWide } from "../../wideview/render.ts";
import type { WideRenderer } from "../../wideview/render.ts";

function cart(): Uint8Array {
  const rom = new Uint8Array(0x10000);
  const w16 = (a: number, v: number) => {
    rom[a] = (v >> 8) & 0xff;
    rom[a + 1] = v & 0xff;
  };
  const w32 = (a: number, v: number) => {
    w16(a, v >>> 16);
    w16(a + 2, v & 0xffff);
  };
  w32(0, 0xffffff00);
  w32(4, 0x200);
  w16(0x1f0, 0x60fe);
  for (let v = 2; v < 64; v++) w32(v * 4, 0x1f0);
  w16(0x200, 0x60fe);
  return rom;
}

interface Rig {
  m: Genesis;
  r: Renderer;
  reg(n: number, v: number): void;
  vram(addr: number, words: number[]): void;
  cram(entry: number, word: number): void;
}

/** Plane A at 0xC000, plane B at 0xE000, sprites at 0xF800, scroll at 0xFC00, 64 x 32 planes, 320 wide, display on. */
function rig(wide = false): Rig {
  const m = new Genesis(cart(), { render: wide ? drawWide : true });
  const r = m.renderer as Renderer;
  const ctl = (w: number) => m.write16(0xc00004, w);
  const at = (addr: number, code: number) => {
    ctl(code | (addr & 0x3fff));
    ctl((addr >> 14) & 3);
  };
  for (const w of [0x8004, 0x8144, 0x8c81, 0x8f02, 0x8230, 0x8407, 0x857c, 0x8d3f, 0x9001, 0x8700]) ctl(w);
  return {
    m,
    r,
    reg: (n, v) => ctl(0x8000 | (n << 8) | v),
    vram: (addr, words) => {
      at(addr, 0x4000);
      for (const w of words) m.write16(0xc00000, w);
    },
    cram: (entry, word) => {
      at(entry * 2, 0xc000);
      m.write16(0xc00000, word);
    },
  };
}

/** A pixel as the renderer writes it (R, G, B, A in memory). */
function rgb(r: number, g: number, b: number): number {
  const little = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
  return little ? (0xff000000 | (b << 16) | (g << 8) | r) >>> 0 : ((r << 24) | (g << 16) | (b << 8) | 0xff) >>> 0;
}
/** One colour level (0-7) as normal, shadow and highlight, with the renderer's levels (34 per step). */
const N = (n: number) => 34 * n;
const S = (n: number) => 17 * n;
const H = (n: number) => 17 * n + 119;

/** Tile `t` filled with colour `c`, or with `left` in its left half and `right` in its right half. */
function tile(g: Rig, t: number, left: number, right = left): void {
  const words: number[] = [];
  for (let k = 0; k < 8; k++) words.push((left * 0x1111) & 0xffff, (right * 0x1111) & 0xffff); // four pixels per word
  g.vram(t * 32, words);
}

/** Sprite `n` of the table: 1 x 1 cell at picture (x, y), attribute word `attr`, linked to `link`. */
function sprite(g: Rig, n: number, x: number, y: number, attr: number, link: number): void {
  g.vram(0xf800 + n * 8, [y + 128, link, attr, x + 128]);
}

function px(r: Renderer, x: number, y = 0): number {
  return r.pixels[y * r.outWidth + x];
}

// Colours: backdrop red 6; colour 1 (plane A) red 4; colour 2 (plane B) green 5; colour 3 (sprites)
// blue 7; colour 14 of palette 0 green 3 and blue 3; palette 3 colours 14 and 15 red 7, never shown.
function colours(g: Rig): void {
  g.cram(0, 6 << 1);
  g.cram(1, 4 << 1);
  g.cram(2, 5 << 5);
  g.cram(3, 7 << 9);
  g.cram(14, (3 << 5) | (3 << 9));
  g.cram(62, 7 << 1);
  g.cram(63, 7 << 1);
  tile(g, 1, 1);
  tile(g, 2, 2);
  tile(g, 3, 3);
  tile(g, 4, 14);
  tile(g, 5, 14, 15); // palette 3: highlight operator left, shadow operator right
}

test("planes: shadowed unless either plane has priority there, the backdrop too", () => {
  const g = rig();
  colours(g);
  // Plane A cells 0-5 of row 0; plane B cells 4 and 5.
  g.vram(0xc000, [0x0001, 0x8001, 0x0000, 0x8000, 0x0001, 0x0001]);
  g.vram(0xe000 + 8, [0x8002, 0x8000]);
  g.reg(12, 0x89);
  g.r.renderLine(0);
  assert.equal(px(g.r, 0), rgb(S(4), 0, 0), "low plane A: shadow");
  assert.equal(px(g.r, 8), rgb(N(4), 0, 0), "high plane A: normal");
  assert.equal(px(g.r, 16), rgb(S(6), 0, 0), "backdrop under low planes: shadow");
  assert.equal(px(g.r, 24), rgb(N(6), 0, 0), "backdrop under a transparent high cell: normal");
  assert.equal(px(g.r, 32), rgb(0, N(5), 0), "high plane B over low plane A: normal");
  assert.equal(px(g.r, 40), rgb(N(4), 0, 0), "low plane A over a transparent high plane B cell: normal");
  g.reg(12, 0x81);
  g.r.renderLine(0);
  assert.equal(px(g.r, 0), rgb(N(4), 0, 0), "bit clear: normal");
  assert.equal(px(g.r, 16), rgb(N(6), 0, 0));
});

test("sprites: high priority normal, low priority takes the planes' shade, colour 14 of palettes 0-2 always normal", () => {
  const g = rig();
  colours(g);
  g.vram(0xc000, [0x0001, 0x0001, 0x0001, 0x8001]); // plane A low in cells 0-2, high in cell 3
  sprite(g, 0, 0, 0, 0x8003, 1); // high, colour 3
  sprite(g, 1, 8, 0, 0x0003, 2); // low, colour 3
  sprite(g, 2, 16, 0, 0x0004, 3); // low, colour 14 of palette 0
  sprite(g, 3, 24, 0, 0x0003, 0); // low, behind high plane A
  g.reg(12, 0x89);
  g.r.renderLine(0);
  assert.equal(px(g.r, 0), rgb(0, 0, N(7)), "high sprite: normal");
  assert.equal(px(g.r, 8), rgb(0, 0, S(7)), "low sprite over low planes: shadow");
  assert.equal(px(g.r, 16), rgb(0, N(3), N(3)), "colour 14 of palette 0: normal");
  assert.equal(px(g.r, 24), rgb(N(4), 0, 0), "high plane in front of a low sprite: normal");
  // The same low sprite over a high plane A cell that is transparent: normal.
  g.vram(0xc000 + 2, [0x8000]);
  g.r.renderLine(0);
  assert.equal(px(g.r, 8), rgb(0, 0, N(7)));
});

test("sprites: palette 3 colour 14 raises and colour 15 lowers what is under them, and hide the sprites behind", () => {
  const g = rig();
  colours(g);
  g.vram(0xc000, [0x0001, 0x8001, 0x0001, 0x8001]); // plane A: low, high, low, high
  sprite(g, 0, 0, 0, 0xe005, 1); // high operators over the low cell
  sprite(g, 1, 8, 0, 0xe005, 2); // high operators over the high cell
  sprite(g, 2, 16, 0, 0x6005, 3); // low operators over the low cell
  sprite(g, 3, 24, 0, 0x6005, 4); // low operators behind the high cell: no effect
  sprite(g, 4, 0, 0, 0x8003, 0); // a sprite behind the first operators: hidden by them
  g.reg(12, 0x89);
  g.r.renderLine(0);
  assert.equal(px(g.r, 0), rgb(N(4), 0, 0), "highlight over shadow: normal");
  assert.equal(px(g.r, 4), rgb(S(4), 0, 0), "shadow over shadow: still shadow");
  assert.equal(px(g.r, 8), rgb(H(4), H(0), H(0)), "highlight over normal: highlight (every channel raised)");
  assert.equal(px(g.r, 12), rgb(S(4), 0, 0), "shadow over normal: shadow");
  assert.equal(px(g.r, 16), rgb(N(4), 0, 0), "low highlight over low planes: normal");
  assert.equal(px(g.r, 20), rgb(S(4), 0, 0), "low shadow over low planes: shadow");
  assert.equal(px(g.r, 24), rgb(N(4), 0, 0), "low operators behind a high plane: no effect");
  assert.equal(px(g.r, 28), rgb(N(4), 0, 0));
  // Over the backdrop.
  g.vram(0xc000, [0x0000]);
  g.r.renderLine(0);
  assert.equal(px(g.r, 0), rgb(N(6), 0, 0));
  assert.equal(px(g.r, 4), rgb(S(6), 0, 0));
  // Bit clear: the operators are ordinary colours.
  g.reg(12, 0x81);
  g.r.renderLine(0);
  assert.equal(px(g.r, 0), rgb(N(7), 0, 0));
});

test("register 0 bit 5: the first eight columns show the backdrop", () => {
  const g = rig(true);
  colours(g);
  g.vram(0xc000, [0x0001, 0x0001]);
  sprite(g, 0, 4, 0, 0x8003, 0);
  g.reg(0, 0x24);
  g.r.renderLine(0);
  for (let x = 0; x < 8; x++) assert.equal(px(g.r, x), rgb(N(6), 0, 0));
  assert.equal(px(g.r, 8), rgb(0, 0, N(7)));
  assert.equal(px(g.r, 12), rgb(N(4), 0, 0));
  g.reg(12, 0x89); // in shadow/highlight mode the column is the plain backdrop
  g.r.renderLine(0);
  assert.equal(px(g.r, 0), rgb(N(6), 0, 0));
  assert.equal(px(g.r, 12), rgb(S(4), 0, 0));
  // A margin with nothing in it: the blank still shows in the console's first columns.
  const w = g.r as WideRenderer;
  w.around = "none";
  w.setView(16, 16, 0, 0);
  g.r.renderLine(0);
  assert.equal(px(g.r, 16), rgb(N(6), 0, 0));
  assert.equal(px(g.r, 0), rgb(0, 0, 0));
  g.reg(0, 0x04);
  g.r.renderLine(0);
  assert.equal(px(g.r, 16), rgb(S(4), 0, 0));
});

test("the wide view's plane margins follow the same rule as the middle", () => {
  const g = rig(true);
  colours(g);
  const row: number[] = [];
  for (let c = 0; c < 64; c++) row.push(c & 1 ? 0x8001 : 0x0001);
  g.vram(0xc000, row);
  g.reg(12, 0x89);
  const w = g.r as WideRenderer;
  w.around = "planes";
  w.setView(16, 16, 0, 0);
  g.r.renderLine(0);
  // Output column 0 is plane column -16 (cell 62, low), 8 is cell 63 (high).
  assert.equal(px(g.r, 0), rgb(S(4), 0, 0));
  assert.equal(px(g.r, 8), rgb(N(4), 0, 0));
  assert.equal(px(g.r, 16), rgb(S(4), 0, 0));
  assert.equal(px(g.r, 16 + 320 + 8), rgb(N(4), 0, 0));
});

// A picture from invented, varied memory, with register 12 bit 3 clear. The hash is fixed:
// the picture without shadow/highlight must not change.
const PLAIN_PICTURE = "e3e607c9e78e37f45f8d3f18bc82d364";

function varied(): Rig {
  const g = rig();
  let s = 0x2545f491;
  const next = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return s >>> 0;
  };
  const words: number[] = [];
  for (let a = 0; a < 0xf800; a += 2) words.push(next() & 0xffff);
  g.vram(0, words);
  // 80 sprites spread over the picture, linked in order.
  const sat: number[] = [];
  for (let n = 0; n < 80; n++) {
    const v = next();
    sat.push(128 + (v % 240), ((v >>> 8) & 0x0f) | (n === 79 ? 0 : n + 1), next() & 0xffff, 128 + (next() % 336) - 8);
  }
  g.vram(0xf800, sat);
  const scroll: number[] = [];
  for (let k = 0; k < 0x200; k++) scroll.push(next() & 0x3ff);
  g.vram(0xfc00, scroll);
  for (let e = 0; e < 64; e++) g.cram(e, next() & 0x0eee);
  g.reg(11, 0x03); // scroll per line
  return g;
}

function pictureHash(g: Rig): string {
  for (let y = 0; y < 224; y++) g.r.renderLine(y);
  return createHash("sha256")
    .update(new Uint8Array(g.r.pixels.buffer, g.r.pixels.byteOffset, g.r.pixels.byteLength))
    .digest("hex")
    .slice(0, 32);
}

test("with register 12 bit 3 clear the picture is the one drawn before shadow/highlight", () => {
  const g = varied();
  assert.equal(pictureHash(g), PLAIN_PICTURE);
  g.reg(12, 0x89);
  assert.notEqual(pictureHash(g), PLAIN_PICTURE);
});
