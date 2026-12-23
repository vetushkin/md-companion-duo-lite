import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { encodePng } from "../../../machine/src/cli/png.ts";
import { Genesis, buttonMask, type MachineState } from "../../../machine/src/genesis.ts";
import { versionRegister } from "../../../machine/src/game.ts";
import { sha1Hex } from "../../../machine/src/hash.ts";
import { decodeState } from "../../../machine/src/state.ts";
import { drawWide, wideRenderer } from "../../../wideview/render.ts";
import { u16 } from "../../shared/bytes.ts";
import { identify, region } from "../module.ts";
import { field, mapEntry, wideView } from "../wideview.ts";

function picture(m: Genesis, file: string): void {
  const r = m.renderer!;
  writeFileSync(
    file,
    encodePng({
      width: r.outWidth,
      height: r.outHeight,
      rgba: new Uint8Array(r.pixels.buffer, r.pixels.byteOffset, r.pixels.byteLength).slice(),
    }),
  );
}

/** Checks the live renderer from a state reached by the opening walkthrough and controller input.
 * The centre and machine state are compared against the ordinary renderer, then a menu and return
 * are checked. Cells previously in the margins must agree when they cross into the console.
 */
export function checkWide(rom: Uint8Array, state: MachineState, castle = false, out?: string) {
  const id = identify(rom);
  if (id.support !== "supported") throw new Error("Expected a verified cartridge");
  const options = { sound: true, version: versionRegister(region(rom)) };
  const normal = new Genesis(rom, { ...options, render: true });
  const expanded = new Genesis(rom, { ...options, render: drawWide });
  normal.restore(state);
  expanded.restore(state);
  const view = wideView(expanded);
  // Compare the entire original picture with its status in the original position.
  view.panelsAtEdges = false;
  view.viewWidth = 448;
  view.viewHeight = 224;
  const renderer = wideRenderer(expanded)!;
  let wideFrames = 0;
  let matchedCells = 0;
  const expected = new Map<string, number>();
  const matched = new Set<string>();
  const spritesOutside = new Set<string>();
  const spritesEntered = new Set<string>();

  function edges() {
    const map = field(expanded);
    if (!map) return;
    const v = expanded.vdp;
    const table = map.layer ? (v.reg[4] & 7) << 13 : (v.reg[2] & 0x38) << 10;
    const left = Math.ceil(map.x / 8),
      right = Math.floor((map.x + 320) / 8);
    for (let y = Math.ceil(map.y / 8); y < Math.floor((map.y + 224) / 8); y += 2) {
      for (let x = left; x < right; x++) {
        const key = [map.area, x, y].join();
        const word = expected.get(key);
        if (word === undefined || matched.has(key)) continue;
        const chip = u16(v.vram, table + (((y * 8 - map.y + map.vs) & 255) >> 3) * 128 + (((x * 8 - map.x - map.hs) & 511) >> 3) * 2);
        // The expected value must match the streamer when viewed. The map can also contain dynamic
        // blocks, so compare only unchanged definitions, as checked against the live map.
        if (word === mapEntry(expanded.ram, map.stride, map.rows, x, y) && word === chip) {
          matched.add(key);
          matchedCells++;
        }
      }
      for (let x = left - 7; x < right + 7; x++) {
        if (x < 0 || x >= map.stride || (x >= left && x < right)) continue;
        expected.set([map.area, x, y].join(), mapEntry(expanded.ram, map.stride, map.rows, x, y));
      }
    }

    const sat = (v.reg[5] & 126) << 9;
    let index = 0;
    for (let i = 0; i < 80; i++) {
      const at = sat + index * 8;
      const x = (u16(v.vram, at + 6) & 511) - 128;
      const y = (u16(v.vram, at) & 511) - 128;
      const size = v.vram[at + 2],
        attr = u16(v.vram, at + 4);
      const width = ((size >> 2) + 1) * 8,
        height = ((size & 3) + 1) * 8;
      const first = (attr & 2047) * 32;
      const key = [map.area, x + map.x, y + map.y, size, attr, sha1Hex(v.vram.subarray(first, first + (width * height) / 2))].join();
      if (((x >= 320 && x < 384) || (x + width <= 0 && x + width > -64)) && y >= 0 && y < 224) spritesOutside.add(key);
      if (x >= 0 && x + width <= 320 && spritesOutside.has(key)) spritesEntered.add(key);
      index = v.vram[at + 3] & 127;
      if (!index) break;
    }
  }

  function step(button: string, frames: number) {
    for (let i = 0; i < frames; i++) {
      const buttons = button ? buttonMask(button) : 0;
      normal.setButtons(0, buttons);
      expanded.setButtons(0, buttons);
      view.beforeFrame();
      normal.runFrame();
      expanded.runFrame();
      assert.equal(Buffer.compare(normal.ram, expanded.ram), 0, "the wider view leaves every work-RAM byte alone");
      if (!renderer.mapDrawn) continue;
      wideFrames++;
      const centre = normal.renderer!;
      const offset = (renderer.outWidth - centre.outWidth) / 2;
      assert.equal(renderer.outHeight, centre.outHeight);
      for (let y = 0; y < centre.outHeight; y++) {
        const middle = renderer.pixels.subarray(y * renderer.outWidth + offset, y * renderer.outWidth + offset + centre.outWidth);
        const ordinary = centre.pixels.subarray(y * centre.outWidth, (y + 1) * centre.outWidth);
        for (let x = 0; x < middle.length; x++) assert.equal(middle[x], ordinary[x], "the original console picture is pixel identical");
      }
      // Sampling every few frames is enough to cover newly visible cells along a scroll.
      if (i % 5 === 0) edges();
    }
  }

  step("", 70);
  assert.equal(renderer.mapDrawn, true);
  assert.equal(renderer.outWidth, 448);
  const initial = field(expanded)!;
  assert.equal(initial.layer, castle ? 0 : 1);
  if (out) {
    mkdirSync(out, { recursive: true });
    picture(normal, join(out, "console.png"));
    picture(expanded, join(out, "wide.png"));
  }
  if (castle) {
    step("Up", 60);
    step("Left", 35);
  } else {
    // South from the house to the road, then west along it toward the fountain and back.
    step("Down", 65);
    step("Left", 90);
    step("Right", 90);
    step("Left", 180);
    step("Up", 105);
    step("Left", 90);
    step("Right", 90);
  }
  assert.ok(matchedCells > 0, "newly seen cells agree with what the wider picture showed before");
  step("Start", 60);
  step("", 60);
  assert.equal(renderer.mapDrawn, false);
  assert.equal(renderer.outWidth, 320, "the menu uses the original console size");
  step("Start", 60);
  step("", 60);
  assert.equal(renderer.mapDrawn, true);
  if (out) picture(expanded, join(out, "returned.png"));
  return { wideFrames, matchedCells, outsideSprites: spritesOutside.size, enteredSprites: spritesEntered.size };
}

if (import.meta.main) {
  const [romPath, statePath, location, output] = process.argv.slice(2);
  if (!romPath || !statePath) throw new Error("Usage: node widecheck.ts <ROM> <state> [town|castle] [output]");
  const rom = new Uint8Array(readFileSync(romPath));
  const state = decodeState(new Uint8Array(readFileSync(statePath))) as MachineState;
  console.log(checkWide(rom, state, location === "castle", output));
}
