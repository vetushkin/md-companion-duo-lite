// Shadowrun's wide view: the area's grids are read as the game draws them, the people the game
// leaves out of its sprite table are placed as it would place them, the game is not changed,
// and the picture is the console's own until a bigger one is asked for. The first tests use
// made-up memory. The rest need a ROM in the library (found by library.ts) and a saved position in
// the first area (local/states/shadowrun/sr_o2.state or $SHADOWRUN_STATES); skipped without them.
// Buttons only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Genesis, buttonMask } from "../../../machine/src/genesis.ts";
import type { MachineState } from "../../../machine/src/genesis.ts";
import { decodeState } from "../../../machine/src/state.ts";
import { findGames } from "../../library.ts";
import { game } from "../module.ts";
import {
  AREA,
  BLOCKS_GROUND,
  BLOCKS_UPPER,
  CAMERA_MAX_X,
  CAMERA_MAX_Y,
  CAMERA_X,
  CAMERA_Y,
  FIELD_WIDTH,
  GRID_GROUND,
  GRID_UPPER,
  ROW_BYTES,
  areaLoaded,
  areaNumber,
  areaSize,
  camera,
  cellEntry,
} from "../map.ts";
import { RECORDS, placedAt, placedRecords } from "../objects.ts";
import { type AreaWideView, wideView } from "../wideview.ts";
import { localPath } from "../../shared/localdata.ts";
import { drawWide, wideRenderer } from "../../../wideview/render.ts";

const put16 = (b: Uint8Array, at: number, v: number) => {
  b[at] = (v >> 8) & 0xff;
  b[at + 1] = v & 0xff;
};
const put32 = (b: Uint8Array, at: number, v: number) => {
  put16(b, at, v >>> 16);
  put16(b, at + 2, v & 0xffff);
};

/** A made-up area: 4 blocks a row, block tables in a made-up ROM at $1000 and in RAM at $6700. */
function madeUp(): { rom: Uint8Array; ram: Uint8Array } {
  const rom = new Uint8Array(0x4000);
  const ram = new Uint8Array(0x10000);
  put16(ram, AREA, 2);
  put16(ram, CAMERA_X, 40 * 16);
  put16(ram, CAMERA_Y, 24 * 16);
  put16(ram, CAMERA_MAX_X, 100 * 16);
  put16(ram, CAMERA_MAX_Y, 50 * 16);
  put32(ram, BLOCKS_GROUND, 0x1000);
  put32(ram, BLOCKS_UPPER, 0xff6700);
  put16(ram, ROW_BYTES, 8);
  // Ground: block 3 at (1, 2). Its cell (2, 1) is tile word $2345.
  put16(ram, GRID_GROUND + 2 * 8 + 1 * 2, 3);
  put16(rom, 0x1000 + 3 * 32 + (1 * 4 + 2) * 2, 0x2345);
  // Upper: block 1 at (0, 0). Its cell (3, 3) is $0123.
  put16(ram, GRID_UPPER, 1);
  put16(ram, 0x6700 + 1 * 32 + (3 * 4 + 3) * 2, 0x0123);
  return { rom, ram };
}

test("the module has a wide view; the picture is the console's own until a bigger one is asked for", () => {
  assert.equal(typeof game.wideView, "function");
  const machine = new Genesis(new Uint8Array(0x400), { render: drawWide, sound: false });
  const rules = wideView(machine);
  assert.equal(rules.viewWidth, 320);
  assert.equal(rules.viewHeight, 224);
  assert.equal(rules.beforeFrame(), false);
  assert.equal(rules.scene, "console");
  assert.equal(machine.renderer!.outWidth, 320);
  // Asked for a bigger one with no area in memory: still the console's.
  rules.viewWidth = 640;
  rules.viewHeight = 360;
  rules.beforeFrame();
  assert.equal(rules.scene, "console");
  assert.equal(machine.renderer!.outWidth, 320);
});

test("a cell's word comes from the grid and the block table, in the ROM or in RAM", () => {
  const { rom, ram } = madeUp();
  assert.ok(areaLoaded(ram, rom.length));
  assert.equal(areaNumber(ram), 2);
  assert.deepEqual(camera(ram), { x: 40, y: 24 });
  assert.deepEqual(areaSize(ram), { left: 0, top: 0, right: 100 + FIELD_WIDTH, bottom: 50 + 224 });
  assert.equal(cellEntry(rom, ram, 1, 4 + 2, 8 + 1), 0x2345);
  // The upper layer's priority bit is turned over, as the game does when it draws it.
  assert.equal(cellEntry(rom, ram, 0, 3, 3), 0x8123);
  // Outside the grid: nothing.
  assert.equal(cellEntry(rom, ram, 1, -1, 0), 0);
  assert.equal(cellEntry(rom, ram, 1, 16, 0), 0);
  assert.equal(cellEntry(rom, ram, 1, 0, 4 * 900), 0);
  assert.equal(areaLoaded(new Uint8Array(0x10000), rom.length), false);
});

test("a point is placed as the game places it: sixteenths, rounded up at a half", () => {
  assert.equal(placedAt(16 * 10, 0), 10);
  assert.equal(placedAt(16 * 10 + 7, 0), 10);
  assert.equal(placedAt(16 * 10 + 8, 0), 11);
  assert.equal(placedAt(0, 16 * 10 + 1), -10);
  assert.equal(placedAt(0, 16 * 10 + 8), -10);
  assert.equal(placedAt(0, 16 * 10 + 9), -11);
});

test("a record in use with a picture gives its pieces; one the game left out is marked", () => {
  const { rom, ram } = madeUp();
  // A frame at $2000: the graphics header, then one piece 3 x 4 cells at (-12, -26), mirrored.
  let p = 0x2000;
  for (const w of [0x8002, 0x0007, 0x813a, 0x0100, 0xfff4, 0xffe6, 0x000b, 0x0800, 0x8000]) {
    put16(rom, p, w);
    p += 2;
  }
  const at = RECORDS + 3 * 0x100;
  put16(ram, at, (40 + 500) * 16);
  put16(ram, at + 4, (24 + 100) * 16);
  put16(ram, at + 8, 0xfffe); // two pixels up
  ram[at + 0x10] = 0x25;
  put32(ram, at + 0x12, 0x2000);
  put16(ram, at + 0x20, 0x49);
  put16(ram, at + 0x2c, 0x6000);
  let list = placedRecords(rom, ram);
  assert.equal(list.length, 1);
  assert.equal(list[0].at, at);
  assert.equal(list[0].leftOut, true); // the game's own y is 0
  assert.deepEqual(list[0].pieces, [{ x: 500 - 12, y: 100 - 2 - 26, size: 0x0b, attr: 0x6849 }]);
  put16(ram, at + 0x0c, 128 + 98);
  list = placedRecords(rom, ram);
  assert.equal(list[0].leftOut, false);
  // Not in use, or without a picture: nothing.
  ram[at + 0x10] = 0x08;
  assert.equal(placedRecords(rom, ram).length, 0);
});

const found = findGames().find((g) => g.known.game.id === "shadowrun");
const STATE = [process.env.SHADOWRUN_STATES, localPath("states/shadowrun")]
  .filter((d): d is string => !!d)
  .map((d) => join(d, "sr_o2.state"))
  .find((f) => existsSync(f));
const skip = !found ? "no ROM found" : !STATE ? "no saved state" : false;

function start(): Genesis {
  const rom = new Uint8Array(readFileSync(found!.path));
  const machine = new Genesis(rom, { render: drawWide, sound: true, battery: true });
  machine.restore(decodeState(new Uint8Array(readFileSync(STATE!))) as MachineState);
  return machine;
}

/** The game's own sprite table as the chip holds it: "x,y,size,attr" of each sprite it shows, sorted. */
function spriteTable(machine: Genesis): string[] {
  const v = machine.vdp.vram;
  const table = (machine.vdp.reg[5] & 0x7e) << 9;
  const out: string[] = [];
  let i = 0;
  for (let n = 0; n < 80; n++) {
    const a = table + i * 8;
    const y = (((v[a] << 8) | v[a + 1]) & 0x3ff) - 128;
    const x = ((((v[a + 6] << 8) | v[a + 7]) << 16) >> 16) - 128;
    if (y > -128) out.push([x, y, v[a + 2] & 0x0f, (v[a + 4] << 8) | v[a + 5]].join(","));
    i = v[a + 3] & 0x7f;
    if (i === 0) break;
  }
  return out.sort();
}

const WALK: [number, string][] = [
  [40, ""],
  [150, "Left"],
  [20, ""],
  [60, "Up"],
  [200, "Down"],
  [200, "Right"],
  [100, "Up"],
  [150, "Left"],
];

test("in the first area the planes show what the grids say, and the sprite table is the records placed one frame earlier", {
  skip,
  timeout: 240000,
}, () => {
  const machine = start();
  const rules = wideView(machine) as AreaWideView;
  rules.viewWidth = 640;
  rules.viewHeight = 360;
  const renderer = wideRenderer(machine)!;
  const placed = () =>
    placedRecords(machine.rom, machine.ram)
      .filter((r) => !r.leftOut)
      .flatMap((r) => r.pieces.map((q) => [q.x, q.y, q.size, q.attr].join(",")))
      .sort();
  let before = placed();
  let frames = 0;
  let drawn = 0;
  let tableSame = 0;
  let leftOutSeen = 0;
  let extras = 0;
  for (const [n, button] of WALK) {
    for (let i = 0; i < n; i++) {
      rules.beforeFrame();
      if (rules.scene === "area" && rules.ready(renderer)) drawn++;
      extras += rules.extraCount;
      machine.setButtons(0, button ? buttonMask(button) : 0);
      machine.runFrame();
      frames++;
      if (spriteTable(machine).join(" ") === before.join(" ")) tableSame++;
      before = placed();
      for (const r of placedRecords(machine.rom, machine.ram)) {
        if (!r.leftOut) continue;
        leftOutSeen++;
        // Whoever the game leaves out shows nothing in the 272 pixels of its picture.
        for (const q of r.pieces) {
          const w = (((q.size >> 2) & 3) + 1) * 8;
          const h = ((q.size & 3) + 1) * 8;
          assert.ok(q.x + w <= 4 || q.x >= FIELD_WIDTH || q.y + h <= 0 || q.y >= 224, `a piece left out at ${q.x},${q.y}`);
        }
      }
    }
  }
  assert.equal(areaNumber(machine.ram), 2);
  assert.equal(tableSame, frames, "every frame's sprite table is the records of the frame before");
  assert.ok(leftOutSeen > frames, "people stand outside the picture throughout");
  assert.ok(extras > frames, "and are handed to the renderer");
  assert.equal(renderer.outWidth, 640);
  assert.equal(renderer.outHeight, 360);
  // The size grows after half a second; from then on every frame's margins come from the grids.
  assert.ok(drawn >= frames - 40, `${drawn} of ${frames} frames drawn from the grids`);
});

test("the game is not changed: work RAM is the same with the wide view on, and the console-size picture is the plain one", {
  skip,
  timeout: 240000,
}, () => {
  const plain = start();
  const wide = start();
  const same = start();
  const rules = wideView(wide);
  rules.viewWidth = 640;
  rules.viewHeight = 360;
  rules.showUnexplored = false;
  const small = wideView(same);
  for (const [n, button] of WALK.slice(0, 4)) {
    for (let i = 0; i < n; i++) {
      const mask = button ? buttonMask(button) : 0;
      rules.beforeFrame();
      small.beforeFrame();
      for (const m of [plain, wide, same]) {
        m.setButtons(0, mask);
        m.runFrame();
      }
    }
  }
  assert.deepEqual(wide.ram, plain.ram);
  assert.equal(same.renderer!.outWidth, 320);
  assert.deepEqual(
    new Uint8Array(same.renderer!.pixels.buffer, same.renderer!.pixels.byteOffset, same.renderer!.pixels.byteLength),
    new Uint8Array(plain.renderer!.pixels.buffer, plain.renderer!.pixels.byteOffset, plain.renderer!.pixels.byteLength),
  );
  // The middle of the bigger picture is the console's, less the panel's 48 columns (moved to the right edge).
  const w = wideRenderer(wide)!;
  const p = wideRenderer(plain)!;
  assert.equal(w.outWidth, 640);
  for (const [x, y] of [
    [0, 0],
    [100, 50],
    [271, 223],
    [136, 112],
  ]) {
    assert.equal(w.pixels[(y + 68) * 640 + x + 160], p.pixels[y * 320 + x], `the console's pixel ${x},${y}`);
  }
  for (const [x, y] of [
    [272, 0],
    [300, 100],
    [319, 223],
  ]) {
    assert.equal(w.pixels[(y + 68) * 640 + 640 - 320 + x], p.pixels[y * 320 + x], `the panel's pixel ${x},${y}`);
  }
  // Fog: what the console's picture has shown is seen, and a far corner is covered.
  const view = rules as AreaWideView;
  assert.ok(view.explored.count(2) > 34 * 28);
  const cover = new Uint8Array(new Uint32Array([w.pixels[2 * 640 + 2]]).buffer);
  assert.deepEqual([...cover], [10, 12, 18, 255]);
  // A state's record goes with it.
  const text = view.stateSave();
  const other = wideView(start()) as AreaWideView;
  other.stateLoad(text);
  assert.equal(other.explored.count(2), view.explored.count(2));
});

test("the character screens keep the console's size, and the area comes back after them", { skip, timeout: 240000 }, () => {
  const machine = start();
  const rules = wideView(machine);
  rules.viewWidth = 640;
  rules.viewHeight = 360;
  const run = (n: number, button = "") => {
    for (let i = 0; i < n; i++) {
      rules.beforeFrame();
      machine.setButtons(0, button ? buttonMask(button) : 0);
      machine.runFrame();
    }
  };
  run(40);
  assert.equal(rules.scene, "area");
  assert.equal(machine.renderer!.outWidth, 640);
  run(5, "Start");
  run(90);
  assert.equal(rules.scene, "console");
  assert.equal(machine.renderer!.outWidth, 320);
  run(5, "Start");
  run(200);
  assert.equal(rules.scene, "area");
  assert.equal(machine.renderer!.outWidth, 640);
});
