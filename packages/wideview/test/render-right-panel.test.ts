// The renderer's right panel round a map (render.ts, MapSource.rightPanel), on a video chip filled
// in by hand: the console's plane A empty but for one cell, a map whose every cell is solid.

import { test } from "node:test";
import assert from "node:assert/strict";
import { ChipMap } from "../chipmap.ts";
import { WideRenderer } from "../render.ts";
import type { MapSource } from "../render.ts";
import { Vdp } from "../../machine/src/vdp.ts";
import type { VdpHost } from "../../machine/src/vdp.ts";

const LINES = 224;
const BACKDROP = 0x20;
const SOLID_12 = 0x40; // a tile whose every pixel is colour 12
const SOLID_6 = 0x50; // colour 6
const NAME_A = 0xc000; // reg 2 = 0x30; planes 64 x 32 cells

const host: VdpHost = {
  dmaRead16: () => 0,
  cpuMclk: () => 0,
  setCpuMclk: () => {},
  setIrq: () => {},
  openBus: () => 0,
  count: () => {},
};

/** The chip: 320 wide, no window, plane A empty but for cell (30, 5), which is solid colour 12. */
function makeChip(): Vdp {
  const vdp = new Vdp(host);
  const reg = vdp.reg;
  reg[1] = 0x40;
  reg[2] = 0x30;
  reg[4] = 0x07;
  reg[5] = 0x5c;
  reg[7] = BACKDROP;
  reg[12] = 0x81;
  reg[13] = 0x2b;
  reg[16] = 0x01;
  vdp.vram.fill(0xcc, SOLID_12 * 32, (SOLID_12 + 1) * 32);
  vdp.vram.fill(0x66, SOLID_6 * 32, (SOLID_6 + 1) * 32);
  const at = NAME_A + (5 * 64 + 30) * 2;
  vdp.vram[at] = SOLID_12 >> 8;
  vdp.vram[at + 1] = SOLID_12 & 0xff;
  for (let i = 0; i < 64; i++) vdp.cram[i] = ((i & 7) << 1) | (((i >> 3) & 7) << 5) | (((i * 5 + 3) & 7) << 9);
  return vdp;
}

/** A map whose layer 0 is solid colour 6 everywhere. */
function source(rightPanel?: number): MapSource {
  const src: MapSource = {
    tile: (layer) => (layer === 0 ? SOLID_6 : 0),
    originX: new Int32Array(2),
    originY: new Int32Array(2),
    scrollX: new Int32Array(2),
    scrollY: new Int32Array(2),
    primary: 0,
    cover: () => 0,
    coverRgb: new Uint8Array(6),
    maskLeft: 0,
    parkedY: -1,
    spriteSet: new Uint8Array(80),
    spriteEntry: new Int16Array(320),
    ready: () => true,
  };
  if (rightPanel !== undefined) src.rightPanel = rightPanel;
  return src;
}

function draw(vdp: Vdp, map: MapSource, left: number, right: number): WideRenderer {
  const r = new WideRenderer(vdp);
  r.setView(left, right, 16, 16);
  r.around = "map";
  r.map = map;
  for (let y = 0; y < LINES; y++) r.renderLine(y);
  assert.equal(r.mapDrawn, true);
  return r;
}

/** The pixel at output column `x`, picture row `y`. */
const px = (r: WideRenderer, x: number, y: number) => r.pixels[(r.top + y) * r.outWidth + x];

test("a right panel is drawn at the right edge and the map where it was", () => {
  const vdp = makeChip();
  for (const [left, right] of [
    [160, 160],
    [40, 40],
    [0, 8],
  ]) {
    const plain = draw(vdp, source(), left, right);
    const moved = draw(vdp, source(104), left, right);
    const twelve = px(plain, left + 240, 40); // the console's cell (30, 5)
    const six = px(plain, left + 320, 40); // the map, right of the console's picture
    const backdrop = px(plain, left + 100, 40); // the console's empty plane
    assert.notEqual(twelve, six);
    assert.notEqual(twelve, backdrop);
    // The panel's columns, as the console drew them, end at the picture's right edge.
    for (let y = 0; y < LINES; y++) {
      for (let x = 0; x < 104; x++)
        assert.equal(px(moved, moved.outWidth - 104 + x, y), px(plain, left + 216 + x, y), `${left}/${right} panel ${x},${y}`);
    }
    // Where the panel was, the map (as far as the moved panel leaves it showing).
    const stripEnd = Math.min(left + 320, moved.outWidth - 104);
    for (let x = left + 216; x < stripEnd; x++) assert.equal(px(moved, x, 40), six, `${left}/${right} strip ${x}`);
    // The rest of the console's picture, and the left margin, are as before.
    for (let y = 0; y < LINES; y++) for (let x = 0; x < left + 216; x++) assert.equal(px(moved, x, y), px(plain, x, y));
  }
});

test("the moved panel's column is black above and below the picture too, the map beside it", () => {
  const vdp = makeChip();
  const black = new Uint32Array(new Uint8Array([0, 0, 0, 255]).buffer)[0]; // opaque black, as the renderer writes it
  for (const [left, right] of [
    [160, 160],
    [40, 40],
  ]) {
    const plain = draw(vdp, source(), left, right);
    const moved = draw(vdp, source(104), left, right);
    const rows = [-16, -1, LINES, LINES + 15];
    for (const y of rows) {
      for (let x = moved.outWidth - 104; x < moved.outWidth; x++) assert.equal(px(moved, x, y), black, `${left} col ${x} row ${y}`);
      for (let x = 0; x < moved.outWidth - 104; x++) assert.equal(px(moved, x, y), px(plain, x, y), `${left} map ${x},${y}`);
    }
  }
});

test("without margins, or with rightPanel 0, the picture is unchanged", () => {
  const vdp = makeChip();
  const plain = draw(vdp, source(), 40, 40);
  assert.deepEqual(draw(vdp, source(0), 40, 40).pixels, plain.pixels);
  const noRight = draw(vdp, source(), 40, 0);
  assert.deepEqual(draw(vdp, source(104), 40, 0).pixels, noRight.pixels);
});

/** Composes a ChipMap frame by the same rule as presentchip.ts (alpha 255/128/0). */
function composeChip(r: WideRenderer, chip: ChipMap): Uint32Array {
  const w = r.outWidth;
  const h = r.outHeight;
  const out = new Uint32Array(w * h);
  const tiles = chip.tiles;
  const cells = chip.cells;
  const cw = chip.cellsWide;
  const colours = chip.colours;
  const orig = chip.origin;
  const first = chip.first;
  const tilePix = (entry: number, wx: number, wy: number, bank: number): number => {
    let fx = wx & 7;
    let fy = wy & 7;
    if (entry & 0x0800) fx = 7 - fx;
    if (entry & 0x1000) fy = 7 - fy;
    const b = tiles[bank * 0x10000 + ((((entry & 0x7ff) << 5) + (fy << 2) + (fx >> 1)) & 0xffff)];
    return fx & 1 ? b & 15 : b >> 4;
  };
  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      const i = py * w + px;
      const over = r.pixels[i];
      const a = over >>> 24;
      if (a > 191) {
        out[i] = over;
        continue;
      }
      const wcx = px + orig[4];
      const wcy = py + orig[5];
      const hide = cells[(((wcy >> 3) - first[5]) * cw + ((wcx >> 3) - first[4])) * 4 + 2];
      if (hide !== 0) {
        out[i] = colours[64 + hide];
        continue;
      }
      const wax = px + orig[0];
      const way = py + orig[1];
      const wbx = px + orig[2];
      const wby = py + orig[3];
      const at = (((way >> 3) - first[1]) * cw + ((wax >> 3) - first[0])) * 4;
      const bt = (((wby >> 3) - first[3]) * cw + ((wbx >> 3) - first[2])) * 4;
      const ea = cells[at];
      const eb = cells[bt + 1];
      const ca = tilePix(ea, wax, way, cells[at + 3] & 1);
      const cb = tilePix(eb, wbx, wby, (cells[bt + 3] >> 1) & 1);
      let idx: number;
      if (ca !== 0 && ea & 0x8000) idx = ((ea >> 9) & 0x30) | ca;
      else if (cb !== 0 && eb & 0x8000) idx = ((eb >> 9) & 0x30) | cb;
      else if (a > 64) {
        out[i] = (over | 0xff000000) >>> 0;
        continue;
      } else if (ca !== 0) idx = ((ea >> 9) & 0x30) | ca;
      else if (cb !== 0) idx = ((eb >> 9) & 0x30) | cb;
      else idx = chip.backdrop;
      out[i] = colours[idx];
    }
  }
  return out;
}

test("on the chip path, the old panel columns stay clear on clean frames too", () => {
  const vdp = makeChip();
  for (const [left, right] of [
    [160, 160],
    [40, 40],
    [0, 8],
  ]) {
    const map = source(104);
    const soft = draw(vdp, map, left, right);
    const r = new WideRenderer(vdp);
    const chip = new ChipMap();
    chip.keepReference = true;
    r.chip = chip;
    r.setView(left, right, 16, 16);
    r.around = "map";
    r.map = map;

    const stripEnd = Math.min(left + 320, r.outWidth - 104);
    // Frame 1 is cold (all rows dirty); frame 2 has clean rows (where consoleRow's panel must still be cleared);
    // frame 3 adds a sprite in the strip, and frame 4 removes it (dirty -> clean transition).
    map.extraEntry = new Int16Array(4);
    for (let frame = 1; frame <= 4; frame++) {
      if (frame === 3) {
        map.extraCount = 1;
        map.extraEntry[0] = 220; // inside the old panel strip
        map.extraEntry[1] = 40;
        map.extraEntry[2] = 0x00; // 1x1 cell
        map.extraEntry[3] = SOLID_12; // low priority sprite
      } else {
        map.extraCount = 0;
      }
      for (let y = 0; y < LINES; y++) r.renderLine(y);
      assert.equal(r.mapDrawn, true);
      assert.equal(chip.active, true);
      const want = frame === 3 ? draw(vdp, map, left, right).pixels : soft.pixels;
      // Without a sprite on row 40, every old-panel column is left at alpha 0 for the shader.
      if (frame !== 3) {
        for (let x = left + 216; x < stripEnd; x++) {
          assert.equal(px(r, x, 40) >>> 24, 0, `${left}/${right} frame ${frame} strip col ${x}`);
        }
      }
      for (let y = 0; y < LINES; y++) assert.equal(chip.changed[r.top + y], 1, `${left}/${right} frame ${frame} changed row ${y}`);
      const composed = composeChip(r, chip);
      assert.deepEqual(composed, want, `${left}/${right} frame ${frame} composed differs from software`);
      // Check against chip.reference too (where pixels is alpha 0, reference holds the software map pixel).
      const ref = chip.reference!;
      for (let y = 0; y < LINES; y++) {
        for (let x = left + 216; x < stripEnd; x++) {
          const i = (r.top + y) * r.outWidth + x;
          if (r.pixels[i] >>> 24 === 0) assert.equal(ref[i], want[i], `${left}/${right} frame ${frame} ref ${x},${y}`);
        }
      }
      chip.sent();
    }
  }
});

test("a map's own tile bank: entries above $FFFF read their tile there, on both paths", () => {
  const vdp = makeChip();
  const map = source();
  // Tile SOLID_6 in the bank is colour 9; in video memory it stays colour 6. The top half of the
  // map takes the bank, the bottom half video memory.
  map.mapTiles = new Uint8Array(0x10000);
  map.mapTiles.fill(0x99, SOLID_6 * 32, (SOLID_6 + 1) * 32);
  map.tile = (layer, _x, y) => (layer === 0 ? (y < 2 ? 0x10000 | SOLID_6 : SOLID_6) : 0);
  const soft = draw(vdp, map, 40, 40);
  const nine = px(soft, 10, -8);
  const six = px(soft, 10, LINES + 8);
  assert.notEqual(nine, six);
  const r = new WideRenderer(vdp);
  const chip = new ChipMap();
  r.chip = chip;
  r.setView(40, 40, 16, 16);
  r.around = "map";
  r.map = map;
  for (let y = 0; y < LINES; y++) r.renderLine(y);
  assert.equal(chip.active, true);
  assert.deepEqual(composeChip(r, chip), soft.pixels);
});

test("experimental chip path handles changing top/bottom panel layout and skipped presentations", () => {
  const vdp = makeChip();
  // Give the window a non-uniform pattern so moved HUD pixels are identifiable.
  vdp.vram[NAME_A + 20] = SOLID_12 >> 8;
  vdp.vram[NAME_A + 21] = SOLID_12 & 0xff;
  vdp.vram[NAME_A + 32 * 2 + 20] = SOLID_12 >> 8;
  vdp.vram[NAME_A + 32 * 2 + 21] = SOLID_12 & 0xff;
  const map = source();
  const r = new WideRenderer(vdp),
    soft = new WideRenderer(vdp);
  const chip = new ChipMap();
  chip.experimental = chip.keepReference = true;
  r.chip = chip;
  for (const renderer of [r, soft]) {
    renderer.setView(160, 160, 16, 16);
    renderer.around = "map";
    renderer.map = map;
  }
  // Also reconstruct what the presenter's dirty-row updates would upload. A skipped
  // presentation cannot discard old dirty rows while the panel is changing shape.
  const texture = new Uint32Array(640 * 256);
  const frames: { panel: Partial<MapSource>; seenW?: number; seenH?: number; skip?: boolean }[] = [
    { panel: { topPanel: 16, topPanelSplit: 144 } },
    { panel: { topPanel: 16, topPanelSplit: 144 } },
    { panel: { topPanel: 16, topPanelSplit: 144, topPanelFloat: true }, seenW: 500, seenH: 210, skip: true },
    { panel: { topPanel: 32, topPanelSplit: 144, topPanelBelow: 8 }, seenW: 500, seenH: 210 },
    { panel: { topPanel: 32, topPanelSplit: 144, topPanelInMiddle: true }, seenW: 500, seenH: 210 },
    { panel: { bottomPanel: 32, topPanelSplit: 144, topPanelCaps: { left: [0, 1], right: [318, 319] } } },
    { panel: { topPanel: 0, topPanelSplit: 144 } },
  ];
  for (let frame = 0; frame < frames.length; frame++) {
    const { panel, seenW, seenH, skip } = frames[frame];
    Object.assign(
      map,
      {
        topPanel: undefined,
        bottomPanel: undefined,
        topPanelSplit: undefined,
        topPanelFloat: undefined,
        topPanelInMiddle: undefined,
        topPanelCaps: undefined,
        topPanelBelow: undefined,
      },
      panel,
    );
    for (const renderer of [r, soft]) {
      renderer.seenWidth = seenW ?? Infinity;
      renderer.seenHeight = seenH ?? Infinity;
      for (let y = 0; y < LINES; y++) renderer.renderLine(y);
    }
    assert.equal(chip.active, true);
    assert.deepEqual(composeChip(r, chip), soft.pixels, `frame ${frame}`);
    if (skip) continue;
    for (let y = 0; y < r.outHeight; y++) {
      const full =
        chip.all || chip.changed[y] || (y >= r.top && y < r.top + LINES && chip.changed.subarray(r.top, r.top + LINES).some(Boolean));
      if (full) texture.set(r.pixels.subarray(y * r.outWidth, (y + 1) * r.outWidth), y * r.outWidth);
      else if (y >= r.top && y < r.top + LINES)
        texture.set(r.pixels.subarray(y * r.outWidth + r.left, y * r.outWidth + r.left + 320), y * r.outWidth + r.left);
    }
    assert.deepEqual(texture, r.pixels, `texture frame ${frame}`);
    chip.sent();
  }
});

test("experimental tile uploads repair every changed row, across skipped frames and toggles", () => {
  const vdp = makeChip(),
    map = source(),
    chip = new ChipMap();
  map.mapTiles = new Uint8Array(0x10000);
  const rgb = new Uint32Array(64),
    covers = new Uint32Array(256);
  const capture = () => chip.capture(vdp.vram, rgb, covers, 0, map, map.originX, map.originY, 80, 16, 480, 256);
  const texture = new Uint8Array(0x20000);
  const versions = [-1, -1];
  const upload = (bank: number) => {
    const [lo, hi] = chip.tileUploadRows(bank, versions[bank]);
    const start = (bank * 256 + lo) * 256,
      end = (bank * 256 + hi) * 256;
    texture.set(chip.tiles.subarray(start, end), start);
    versions[bank] = bank ? chip.bankVersion : chip.tilesVersion;
    return hi - lo;
  };
  chip.experimental = true;
  capture();
  assert.equal(upload(0), 256);
  assert.equal(upload(1), 256);
  assert.deepEqual(texture, chip.tiles);
  vdp.vram[17 * 256 + 4] = 11;
  map.mapTiles[3 * 256 + 7] = 123;
  capture();
  vdp.vram[32 * 256 + 8] = 12;
  map.mapTiles[4 * 256 + 99] = 234;
  capture();
  assert.equal(upload(0), 16);
  assert.equal(upload(1), 2);
  assert.deepEqual(texture, chip.tiles);
  vdp.vram[20 * 256 + 4] = 13;
  capture();
  assert.equal(upload(0), 1);
  assert.equal(upload(1), 0);
  assert.deepEqual(texture, chip.tiles);
  chip.experimental = false;
  vdp.vram[33 * 256 + 8] = 14;
  capture();
  chip.experimental = true;
  assert.equal(upload(0), 256);
  assert.deepEqual(texture, chip.tiles);
});
