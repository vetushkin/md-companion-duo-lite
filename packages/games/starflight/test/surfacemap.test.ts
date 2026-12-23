// Starflight: the planet surface map for the companion (surfacemap.ts).
// First on a cartridge of our own: another build gets no map. Then, with a ROM in the library and a
// local saved state on a surface (skipped without them), on the real game, driven by buttons only:
// the code is where the table says with the addresses read out of it; every tile's kind equals the
// game's own terrain routine asked as the zoomed-out view asks it (D7 non-zero); the game's own
// Map, opened from the vehicle's list, shows exactly the picture's pixels; and the page companion
// keeps the picture where the panel page reads it, with a view that names it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PanelStore } from "../../../companion-kit/src/pagepanels.ts";
import { readCartridge } from "../../../machine/src/cartridge.ts";
import { Genesis, buttonMask } from "../../../machine/src/genesis.ts";
import type { MachineState } from "../../../machine/src/genesis.ts";
import { SCREEN_HEIGHT, SCREEN_WIDTH } from "../../../machine/src/render.ts";
import { decodeState } from "../../../machine/src/state.ts";
import { cramPaletteRgb, decodeArtMap, renderArtMapRgba } from "../../shared/artmap.ts";
import { clampCenter, createViewport, panViewport } from "../../shared/artmappanel.ts";
import { localPath } from "../../shared/localdata.ts";
import { cartridgeImage } from "../../romfile.ts";
import { game } from "../module.ts";
import { openPageCompanion } from "../pagecompanion.ts";
import {
  ORE,
  SURFACE_MAP_NAME,
  SurfaceMapper,
  groundKind,
  mapSide,
  oreCells,
  surfaceCode,
  surfaceMapKey,
  surfacePicture,
  surfacePlanet,
} from "../surfacemap.ts";
import { SurfaceTerrain } from "../terrain.ts";
import { ownRom00, ownRomFile } from "./ownfiles.ts";
import { drawWide } from "../../../wideview/render.ts";

test("a cartridge without the game's code gets no map, and the mapper shows nothing", () => {
  const rom = new Uint8Array(0x100000);
  assert.equal(surfaceCode(rom), null);
  const mapper = new SurfaceMapper(rom);
  assert.equal(mapper.update(new Uint8Array(0x10000)), null);
  assert.equal(mapper.view, null);
});

// ------------------------------------------------------------------ with local game files

const file = ownRomFile();
const rom = file ? cartridgeImage(file) : null;
const DEV = localPath("runtime/dev");
const position = (name: string) => {
  const at = join(DEV, `starflight_${name}.state`);
  return existsSync(at) ? at : null;
};
const noRom = "no verified Starflight revision 01 ROM in the ROM folders";
const skipSurface = !rom ? noRom : !position("surface_tv_start") ? "no developer position surface_tv_start" : false;

function onSurface(): Genesis {
  const m = new Genesis(rom!, { render: drawWide, cartridge: readCartridge(rom!, game.cartridge), battery: true });
  m.restore(decodeState(new Uint8Array(readFileSync(position("surface_tv_start")!))) as MachineState);
  return m;
}

test("both ROMs in the library: the code is where the table says, with the addresses read out of it", { skip: !rom && noRom }, () => {
  const c = surfaceCode(rom!)!;
  assert.ok(c);
  assert.deepEqual(
    [c.grid, c.shiftAt, c.setAt, c.palette, c.table, c.sets, c.tiles, c.firstTile],
    [0x8b26, 0x9430, 0xb7ca, 0x8020, 0x6d180, [0x7e7d6, 0x9ad84, 0x9c3e4], 192, 0x600],
  );
  const rom00 = ownRom00();
  if (rom00) {
    const c0 = surfaceCode(rom00)!;
    assert.ok(c0, "revision 00 has the same code");
    // The tables sit $19A lower, as all the game's tables do; the tile set's byte is a moved variable.
    assert.deepEqual(
      [c0.grid, c0.palette, c0.table, c0.sets, c0.setAt],
      [0x8b26, 0x8020, 0x6d180 - 0x19a, [0x7e7d6 - 0x19a, 0x9ad84 - 0x19a, 0x9c3e4 - 0x19a], 0xb7ca - 0x1f8],
    );
  }
});

test("on a surface: every map tile's kind is the game's own terrain routine's answer with D7 non-zero", { skip: skipSurface }, () => {
  const m = onSurface();
  const c = surfaceCode(rom!)!;
  const side = mapSide(c, m.ram);
  assert.equal(side, 128);
  const terrain = new SurfaceTerrain(m);
  assert.equal(terrain.update(), true);
  const seen = new Set<number>();
  for (let ty = 0; ty < side; ty++) {
    for (let tx = 0; tx < side; tx++) {
      const kind = groundKind(c, rom!, m.ram, tx, ty);
      // Any cell of the 4 by 4 gives the same kind; the routine is asked at a corner and the middle.
      assert.equal(terrain.kind(tx * 4, ty * 4), kind, `tile ${tx}, ${ty}`);
      if ((tx + ty) % 7 === 0) assert.equal(terrain.kind(tx * 4 + 2, ty * 4 + 3), kind, `tile ${tx}, ${ty} inside`);
      seen.add(kind);
    }
  }
  assert.ok(seen.size > 20, "many kinds of ground");
  assert.ok(Math.max(...seen) < c.tiles, "every kind has a tile");
});

test("the game's own Map, opened from the vehicle's list by buttons, shows the picture's pixels", { skip: skipSurface }, () => {
  const m = onSurface();
  const c = surfaceCode(rom!)!;
  const pic = surfacePicture(c, rom!, m.ram)!;
  assert.ok(pic);
  assert.deepEqual([pic.width, pic.height], [1024, 1024]);
  // C opens the vehicle's list; Map is its second row.
  const press = (names: string, frames: number) => {
    for (let f = 0; f < frames; f++) {
      m.setButtons(0, names ? buttonMask(names) : 0);
      m.runFrame();
    }
  };
  press("C", 3);
  press("", 30);
  press("Down", 3);
  press("", 10);
  press("A", 3);
  press("", 90);
  assert.equal(m.ram[0x82eb], 1, "the zoomed-out view is on");
  // The picture in the game's colours now (the hour may have changed nothing; the key says so).
  const now = surfacePicture(c, rom!, m.ram)!;
  const rgba = renderArtMapRgba(now);
  const frame = new Uint8Array(m.renderer!.pixels.buffer, m.renderer!.pixels.byteOffset, m.renderer!.pixels.byteLength).slice();
  const W = m.renderer!.outWidth;
  assert.equal(W, SCREEN_WIDTH);
  // Where the frame sits in the picture: the offset that matches a sample of its pixels (the planet wraps).
  const pixel = (x: number, y: number) => {
    const at = ((y & 1023) * 1024 + (x & 1023)) * 4;
    return (rgba[at] << 16) | (rgba[at + 1] << 8) | rgba[at + 2];
  };
  const shown = (x: number, y: number) => {
    const at = (y * W + x) * 4;
    return (frame[at] << 16) | (frame[at + 1] << 8) | frame[at + 2];
  };
  const sample: [number, number][] = [];
  for (let i = 0; i < 60; i++) sample.push([8 + ((i * 37) % 300), 8 + ((i * 53) % 200)]);
  // The game's view origin, a quarter: the frame is near there.
  const ox = Math.floor(((m.ram[0x8aa6] << 8) | m.ram[0x8aa7]) / 4),
    oy = Math.floor(((m.ram[0x8aa8] << 8) | m.ram[0x8aa9]) / 4);
  let best = { dx: 0, dy: 0, hits: -1 };
  for (let dy = oy - 160; dy <= oy + 160; dy++) {
    for (let dx = ox - 160; dx <= ox + 160; dx++) {
      let hits = 0;
      for (const [x, y] of sample) if (pixel(dx + x, dy + y) === shown(x, y)) hits++;
      if (hits > best.hits) best = { dx, dy, hits };
    }
  }
  let same = 0,
    all = 0;
  for (let y = 0; y < SCREEN_HEIGHT; y++) {
    for (let x = 0; x < SCREEN_WIDTH; x++) {
      all++;
      if (pixel(best.dx + x, best.dy + y) === shown(x, y)) same++;
    }
  }
  // All but the sprites (the vehicle, the ship) and the left column the game blanks.
  assert.ok(same / all > 0.97, `${same} of ${all} pixels at offset ${best.dx}, ${best.dy}`);
  if (process.env.SFM_DEBUG) console.log(`map: ${same} of ${all} pixels equal at offset ${best.dx}, ${best.dy}`);
  // The colours are the game's own (render.ts levels).
  assert.equal(cramPaletteRgb(now.cram).length, 576);
});

/** A page store in memory (IndexedDB in the page). */
function memoryStore(map = new Map<string, Uint8Array>()): PanelStore & { map: Map<string, Uint8Array> } {
  return {
    map,
    get: async (k) => map.get(k) ?? null,
    set: async (k, b) => void map.set(k, b.slice()),
    keys: async (p) => [...map.keys()].filter((k) => k.startsWith(p)).sort(),
  };
}

test("fed as the page feeds it, the companion keeps the picture for the panel page and its view names it", {
  skip: skipSurface,
}, async () => {
  const m = onSurface();
  const store = memoryStore();
  const page = await openPageCompanion({ rom: file!, store, now: () => Date.parse("2026-12-08T10:00:00Z") }, { later: null });
  let worst = 0;
  for (let i = 0; i < 240; i++) {
    m.setButtons(0, i < 40 ? buttonMask("Left") : buttonMask("Up"));
    m.runFrame();
    if (i % 4 === 3) {
      const t0 = performance.now();
      page.take(m.frame, m.ram.slice(), []);
      worst = Math.max(worst, performance.now() - t0);
    }
  }
  await new Promise((ok) => setTimeout(ok, 0));
  const view = page.views().surfaceMap!;
  assert.ok(view, "a surface map view");
  const bytes = store.map.get(SURFACE_MAP_NAME);
  assert.ok(bytes, "the picture is kept");
  const pic = decodeArtMap(bytes!)!;
  assert.equal(pic.key, view.key);
  assert.equal(pic.key, surfaceMapKey(surfaceCode(rom!)!, m.ram));
  assert.equal(view.world, 4096);
  // The ship stayed where it landed; the vehicle drove off west; the planet's sites are all listed.
  assert.deepEqual(view.ship, { x: 1296, y: 1296 });
  assert.ok(view.vehicle && view.vehicle.x < 1280, `vehicle at ${JSON.stringify(view.vehicle)}`);
  assert.ok(view.sites.length > 10);
  assert.ok(view.sites.every((s) => s.kind >= 1 && s.kind <= 4 && s.x >= 0 && s.x < 4096 && s.y >= 0 && s.y < 4096));
  assert.ok(bytes!.length < 64000, `${bytes!.length} bytes`);
  // The picture is made once (a few milliseconds); a delivery stays cheap.
  assert.ok(worst < 250, `slowest delivery ${worst.toFixed(1)} ms`);
  if (process.env.SFM_DEBUG) console.log(`picture ${bytes!.length} bytes; slowest delivery ${worst.toFixed(1)} ms`);
});

test("while the planet's colours fade the view keeps the last picture of the planet, never dropping out", { skip: skipSurface }, () => {
  // Driving north from this position the hour turns about 800 frames in: three new colour keys.
  const m = onSurface();
  const mapper = new SurfaceMapper(rom!);
  const keys = new Set<string>();
  let shown = false;
  for (let i = 0; i < 960; i++) {
    m.setButtons(0, buttonMask("Up"));
    m.runFrame();
    if (i % 4) continue;
    mapper.update(m.ram.slice());
    if (mapper.view) [shown] = [true, keys.add(mapper.view.key)];
    else assert.ok(!shown, `the view dropped out at frame ${i}`);
  }
  assert.ok(keys.size >= 2, `the colours changed (${keys.size} pictures shown)`);
  assert.equal(new Set([...keys].map(surfacePlanet)).size, 1);
});

test("the scanner's ore: the ore grid picks a pattern, the square's dig grid the chance, the top row's the element", () => {
  // A planet of 2 by 2 squares; square (1, 1) has pattern 2, whose cell 9 (row 1, column 1) reads 5 and cell 10 reads 4.
  const ram = new Uint8Array(0x10000);
  ram[ORE.mask + 1] = 1;
  ram[ORE.shift + 1] = 1;
  ram[ORE.grid + 3] = 0x20;
  ram[ORE.patterns + 64 + 9] = 5;
  ram[ORE.patterns + 64 + 10] = 4;
  ram[ORE.dig + 3] = 0xa0; // chance 10
  ram[ORE.dig + 1] = 0x30; // the top row of column 1: element slot 3
  const cell = (row: number, col: number) => (row * 16 + col) * 64 + 10 * 4 + 3;
  assert.deepEqual(oreCells(ram), [cell(9, 9)], "without kit bit 7 only values above 4 show");
  ram[ORE.kit] = 0x80;
  assert.deepEqual(oreCells(ram), [cell(9, 9), cell(9, 10)]);
});

test("the surface map wraps east and west: a drag past an edge goes on round the planet; north and south still stop", () => {
  // A planet picture of 512 by 512 in a view of 200 by 200 at scale 1.
  const v = createViewport("p", 512, 512, 200, 200, { x: 500, y: 100 }, "one", 1, true);
  assert.equal(v.cx, 500, "no clamp to 412 at the east edge");
  const east = panViewport(v, -50, 0); // drag left: the view moves east, past x 512
  assert.equal(east.cx, 38);
  const north = panViewport(v, 0, 400);
  assert.equal(north.cy, 100, "north and south stop at the edge");
  // Without wrap (every other game) the edge still stops the view.
  assert.equal(clampCenter(550, 100, 1, 512, 512, 200, 200).x, 412);
  assert.equal(clampCenter(-10, 100, 1, 512, 512, 200, 200, 1, true).x, 502);
});
