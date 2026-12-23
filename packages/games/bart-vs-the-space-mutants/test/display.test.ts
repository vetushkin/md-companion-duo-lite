// Opening checks, using the level Tweak only to reach separate display fixtures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { Genesis, buttonMask } from "../../../machine/src/genesis.ts";
import type { MachineState } from "../../../machine/src/genesis.ts";
import { drawWide, wideRenderer } from "../../../wideview/render.ts";
import type { WideRenderer } from "../../../wideview/render.ts";
import { ChipMap } from "../../../wideview/chipmap.ts";
import { findGames } from "../../library.ts";
import { cartridgeImage } from "../../romfile.ts";
import { placeStatusLine } from "../hud.ts";
import { u16, u32 } from "../../shared/bytes.ts";
import { readGameStyle, contrast } from "../../shared/gamestyle.ts";
import { game } from "../module.ts";
import { BART_STYLE } from "../gamestyle.ts";
import { pagePanels, rows } from "../companion/pagepanels.ts";
import { status, meter } from "../status.ts";
import { CLIP, readPiece } from "../objects.ts";
import { longerSelection } from "../houserules.ts";
import { wideView, streetMismatches, CAMERA_X, levelColumns, streetRows } from "../wideview.ts";
import { id, opening } from "../tools/positions.ts";
import type { HookEvent } from "../../../companion-kit/src/memory/source.ts";
import { decodeState } from "../../../machine/src/state.ts";
import { localPath } from "../../shared/localdata.ts";
import { recallArtPicture, decodeArtMap } from "../../shared/artmap.ts";

const found = findGames().find((g) => g.known.game.id === id);
const rom = found ? cartridgeImage(new Uint8Array(readFileSync(found.path))) : null;

test("Status ignores a level card and reads packed figures, item counts, proofs and meters", () => {
  const ram = new Uint8Array(65536);
  ram[0x1b9] = 1;
  assert.equal(status(ram), null);
  ram[0x32f] = 1;
  ram[0x1b6] = 3;
  ram.set([0x12, 0x34, 0x56], 0x1bb);
  ram.set([0x08, 0x12, 0x24], 0x1c4);
  ram[0x1e3] = 1;
  ram[0x1a5] = 0x12;
  ram[0x1a6] = 1;
  ram[0x2c9] = 255;
  ram[0x264] = 65;
  const v = status(ram)!;
  assert.deepEqual([v.score, v.time, v.remaining, v.progress, v.item, v.count, v.meter], [123456, 812, 24, 1, "Coins", 12, "32/32"]);
  assert.ok(rows(v).some(([, value]) => value === "Coins 12"));
  ram[0x1b4] = 9;
  ram[0x1b3] = 4;
  assert.equal(meter(ram, 3), "1/4");
  assert.equal(meter(ram, 4), "4/4");
  ram[0x1b9] = 5;
  ram[0x1b2] = 3;
  assert.ok(rows(status(ram)!).some(([name, value]) => name === "Rods held" && value === "3/4"));
  ram[5] = 255;
  assert.equal(status(ram), null);
});

test("the item frame identifies the font and rejects wrong tiles", () => {
  const reg = new Uint8Array(24),
    vram = new Uint8Array(65536),
    cram = new Uint16Array(64);
  reg[4] = 7;
  reg[16] = 1;
  const f = BART_STYLE; // A made-up pair of lit and dark pixels per byte.
  for (let i = 1; i <= 63; i++) vram.fill(0x95, i * 32, i * 32 + 32);
  const data = new DataView(vram.buffer);
  for (const [i, t] of f.frameTiles!.entries()) data.setUint16(0xe000 + 128 * Math.floor(i / 3) + 2 * (i % 3), t | 0xe000);
  cram[57] = 0xeee;
  const look = readGameStyle(f, { reg, vram, cram })!;
  assert.ok(contrast(look.text, look.back) > 7);
  assert.equal(f.charOf(0x21), "A");
  assert.equal(f.charOf(0x10), "0");
  vram[0x21 * 32] = 0x33;
  assert.equal(readGameStyle(f, { reg, vram, cram }), null);
});

function press(m: Genesis, key: string, frames: number) {
  m.setButtons(0, key ? buttonMask(key) : 0);
  for (let i = 0; i < frames; i++) m.runFrame();
}

test("longer selection extends the pause choice, then returns to glasses", { skip: !rom }, () => {
  assert.ok(game.houseRules?.includes(longerSelection));
  for (const changed of [false, true]) {
    const copy = rom!.slice();
    const m = new Genesis(copy);
    if (changed) assert.equal(m.applyPatch(longerSelection.patch), "done");
    const sum = (a: Uint8Array) => {
      let n = 0;
      for (let i = 512; i < a.length; i += 2) n += u16(a, i);
      return n & 65535;
    };
    assert.equal(sum(m.rom), sum(rom!));
    m.restore(opening(rom!, 1).snapshot());
    for (const key of ["Start", "", "Down", "", "Start", ""]) press(m, key, 5);
    assert.equal(status(m.ram)!.count, 10);
    assert.equal(m.ram[0x275], changed ? 241 : 141);
    press(m, "", 160);
    assert.equal(status(m.ram)!.item, changed ? "Coins" : "X-ray glasses");
    press(m, "", 100);
    assert.equal(status(m.ram)!.item, "X-ray glasses");
  }
});

// Compare a real sprite pixel with the tile and palette it names. Count only
// visible ink, leaving priority scenery and overlapping sprites out of the proof.
function ink(m: Genesis, r: WideRenderer, x: number, y: number, size: number, attr: number): boolean {
  const w = 8 * (1 + ((size >> 2) & 3)),
    height = 8 * (1 + (size & 3));
  const { vram, cram } = m.vdp;
  const rgba = new Uint8Array(r.pixels.buffer, r.pixels.byteOffset, r.pixels.byteLength);
  for (let j = 0; j < height; j++)
    for (let i = 0; i < w; i++) {
      const screen = x + i + r.left;
      if (screen < 0 || screen >= r.outWidth || y + j < 0 || y + j >= 168 || (x + i >= 0 && x + i < 320)) continue;
      const a = attr & 0x800 ? w - 1 - i : i,
        b = attr & 0x1000 ? height - 1 - j : j;
      const tile = ((attr & 2047) + (a >> 3) * (height >> 3) + (b >> 3)) & 2047;
      const byte = vram[tile * 32 + (b & 7) * 4 + ((a & 7) >> 1)],
        colour = a & 1 ? byte & 15 : byte >> 4;
      if (!colour) continue;
      const word = cram[((attr >> 9) & 48) + colour],
        at = ((y + j) * r.outWidth + screen) * 4;
      if (word && [0, 1, 2].every((k) => rgba[at + k] === 34 * ((word >> (4 * k + 1)) & 7))) return true;
    }
  return false;
}

test("moving the strip updates both rows in the chip overlay", () => {
  const r = wideRenderer(new Genesis(new Uint8Array(65536), { render: drawWide }))!;
  r.setView(160, 160, 68, 68);
  const chip = (r.chip = new ChipMap());
  chip.keepReference = true;
  chip.begin(r.pixels, r.outWidth, r.outHeight, 1);
  chip.sent();
  chip.begin(r.pixels, r.outWidth, r.outHeight, 1);
  const y = 192;
  const source = r.top + y;
  const target = source + r.bottom;
  r.pixels[source * r.outWidth + r.left + 48] = 0xff112233;
  placeStatusLine(r, y, y - 168, new Uint32Array(320));
  for (const row of [source, target]) {
    assert.equal(chip.dirty[row], 1);
    assert.equal(chip.changed[row], 1);
    const at = row * r.outWidth;
    assert.deepEqual(chip.reference!.subarray(at, at + r.outWidth), r.pixels.subarray(at, at + r.outWidth));
  }
  assert.equal(r.pixels[target * r.outWidth + 96], 0xff112233);
  assert.notEqual(r.pixels[source * r.outWidth + r.left + 48], 0xff112233);
});

function checkBar(r: WideRenderer, plain: WideRenderer) {
  const left = (x: number) => Math.round((x * r.outWidth) / 320);
  const right = (x: number) => r.outWidth - left(320 - x);
  // All boxes at their proportional offsets. Compare against the untouched
  // picture, including the moving portrait, current digits and frame joins.
  for (let y = 168; y < 224; y++) {
    const runs = [
      [0, 48, 0],
      [208, 256, right(256) - 48],
      [256, 280, right(280) - 24],
      [280, 312, right(312) - 32],
      ...(y < 192
        ? [
            [48, 160, left(48)],
            [160, 192, right(208) - 48],
          ]
        : [
            [48, 112, left(48)],
            [112, 136, left(112)],
            [136, 176, right(176) - 40],
            [176, 208, right(208) - 32],
          ]),
    ];
    if (y < 192) {
      const offset = (r.outHeight - 224 + y) * r.outWidth;
      const gap = r.pixels.subarray(offset + right(208) - 16, offset + right(256) - 48);
      assert.ok(gap.every((pixel) => pixel === plain.pixels[y * 320 + 200]));
    }
    for (const [x, end, to] of runs) {
      const a = (r.outHeight - 224 + y) * r.outWidth + to,
        b = y * 320 + x;
      assert.deepEqual(r.pixels.subarray(a, a + end - x), plain.pixels.subarray(b, b + end - x));
    }
  }
}
for (let level = 1; level <= 5; level++)
  test("display walk, level " + level, { skip: !rom, timeout: 90000 }, async () => {
    const from = opening(rom!, level);
    const first = status(from.ram)!;
    assert.equal(first.remaining, [24, 25, 32, 6, 16][level - 1]);
    assert.equal(first.level, level);
    assert.ok(first.goal);
    assert.equal(first.item, "X-ray glasses");
    assert.equal(first.lives, 3);
    assert.equal(first.hits, 2);
    assert.equal(first.score, 0);
    assert.equal(streetMismatches(from), 0);
    assert.equal(u32(from.ram, 0x32c), [0x2bd02, 0x37ca0, 0x46e80, 0x527a2, 0x637ac][level - 1]);
    assert.equal(u32(from.ram, 0x330), [0x2c342, 0x38420, 0x47380, 0x52d42, 0x63e8c][level - 1]);
    // Museum and plant camera limits run beyond the column table's start.
    assert.equal(levelColumns(from.ram), [1600, 1920, 320, 1440, 1760][level - 1]);
    if (level === 5) {
      assert.equal(u16(from.ram, CAMERA_X), 1008);
      assert.equal(u16(from.ram, 0x1cc), 0);
    }
    const look = readGameStyle(BART_STYLE, from.vdp)!;
    assert.ok(look);
    assert.equal(look.text, "#eeeeee");
    assert.equal(look.back, "#000000");
    const page = await pagePanels.observe!({
      rom: rom!,
      store: { get: async () => null, set: async () => {}, keys: async () => [] },
      now: Date.now,
    });
    page.take(from.frame, from.ram, [{ kind: "game_style", frame: from.frame, fields: { ...look }, data: new Uint8Array(0) }]);
    assert.deepEqual(page.views(), { current: first, gameStyle: look });
    const m = new Genesis(from.rom, { render: drawWide }),
      plain = new Genesis(from.rom, { render: drawWide });
    const snapshot = from.snapshot();
    plain.restore(snapshot);
    m.restore(snapshot);
    const rules = wideView(m),
      r = wideRenderer(m)!,
      p = wideRenderer(plain)!;
    rules.viewWidth = 700;
    rules.panelsAtEdges = true;
    let checked = 0,
      drawn = 0,
      left = 0,
      right = 0,
      extra = 0,
      back = 0,
      high = 0;
    const piece = new Int16Array(4);
    // On the unmodified run, compare each predicted piece with all four fields
    // of the sprite the game has just written. A1 still addresses that piece.
    plain.onExec(CLIP, () => readPiece(plain, piece, 0));
    plain.onExec(0x25910, () => {
      const a = plain.cpu.r[9] & 65535;
      assert.equal(piece[0], u16(plain.ram, a + 6) - 128);
      assert.equal(piece[1], (u16(plain.ram, a) & 511) - 128);
      assert.equal(piece[2], plain.ram[a + 2]);
      assert.equal(piece[3] & 65535, u16(plain.ram, a + 4));
      checked++;
    });
    for (let i = 0; i < 480; i++) {
      rules.beforeFrame();
      const key = i < 260 ? "Right" : "Left";
      press(m, key, 1);
      press(plain, key, 1);
      if (i % 30 === 0) assert.deepEqual(m.ram, plain.ram);
      if (!r.mapDrawn) continue;
      drawn++;
      const x = u16(m.ram, CAMERA_X);
      high = Math.max(high, x);
      if (x < high) back++;
      if (i % 25 === 0) {
        for (let y = 0; y < 168; y += 3)
          assert.deepEqual(
            r.pixels.subarray(y * r.outWidth + r.left, y * r.outWidth + r.left + 320),
            p.pixels.subarray(y * 320, (y + 1) * 320),
          );
      }
      if (i === 90 || i === 170) checkBar(r, p);
      if (i === 90 || i === 170) assert.equal(streetMismatches(m), 0);
      const v = m.vdp.vram;
      for (let a = 0xd020; a < 0xd280; a += 8) {
        const sx = u16(v, a + 6) - 128;
        if ((sx < 0 || sx >= 320) && ink(m, r, sx, u16(v, a) - 128, v[a + 2], u16(v, a + 4))) {
          if (sx < 0) left++;
          else right++;
        }
        if (!v[a + 3]) break;
      }
      const list = rules.extraEntry;
      for (let a = 0; a < rules.extraCount * 4; a += 4) {
        assert.ok(list[a] <= -128 || list[a] >= 384);
        if (ink(m, r, list[a], list[a + 1], list[a + 2], list[a + 3])) extra++;
      }
    }
    console.log({ level, drawn, high, back, checked, left, right, extra });
    assert.ok(drawn > 300 && checked > 500);
    assert.ok(high > u16(from.ram, CAMERA_X) + 64);
    assert.ok(left && right);
    assert.ok(back > 20);
    if (level === 1 || level === 2) assert.ok(extra > 0);
    // The chip path must upload the entire moved strip. The middle choice
    // must return every pixel to its original position.
    m.restore(snapshot);
    plain.restore(snapshot);
    r.chip = new ChipMap();
    r.chip.keepReference = true;
    for (let i = 0; i < 90; i++) {
      rules.panelsAtEdges = i !== 89;
      rules.beforeFrame();
      press(m, "", 1);
      press(plain, "", 1);
      if (i === 88) {
        assert.ok(r.mapDrawn);
        checkBar(r, p);
        assert.ok(r.chip.changed.slice(168).every((x) => x === 1));
      }
      r.chip.sent();
    }
    assert.ok(r.mapDrawn);
    for (let y = 168; y < 224; y++)
      assert.deepEqual(
        r.pixels.subarray(y * r.outWidth + r.left, y * r.outWidth + r.left + 320),
        p.pixels.subarray(y * 320, (y + 1) * 320),
      );
    // A shallow margin overlaps the source strip. At full height the whole
    // strip clears the playfield and the one-screen tabs at the top.
    for (const height of [240, 360, 400]) {
      rules.viewHeight = height;
      rules.panelsAtEdges = true;
      rules.beforeFrame();
      press(m, "", 1);
      press(plain, "", 1);
      assert.equal(r.outHeight, height);
      assert.ok(r.mapDrawn);
      checkBar(r, p);
      assert.deepEqual(
        r.pixels.subarray((r.top + 80) * r.outWidth + r.left, (r.top + 80) * r.outWidth + r.left + 320),
        p.pixels.subarray(80 * 320, 81 * 320),
      );
      r.chip.sent();
    }
    rules.forceConsole = true;
    rules.beforeFrame();
    press(m, "", 1);
    assert.equal(r.outWidth, 320);
  });

for (let level = 1; level <= 5; level++) {
  const path = localPath("states/" + id + "/level" + level + ".state");
  test("Longer display walk and Map in level " + level, { skip: !rom || !existsSync(path) }, async () => {
    const m = new Genesis(rom!, { sound: true, render: drawWide });
    m.restore(decodeState(readFileSync(path)) as MachineState);
    const rules = wideView(m);
    rules.viewWidth = 700;
    const events: HookEvent[] = [];
    const hook = game.watch!(m, {
      push: (kind, fields, data) => events.push({ frame: m.frame, kind, fields, data: Uint8Array.from(data ?? []) }),
    });
    const page = await pagePanels.observe!({
      rom: rom!,
      store: { get: async () => null, set: async () => {}, keys: async () => [] },
      now: Date.now,
    });
    assert.equal(pagePanels.quick?.panel, "map");
    const start = u16(m.ram, CAMERA_X);
    let high = start,
      far = 0,
      beyond = 0;
    for (let f = 0; f < 1200; f++) {
      m.setButtons(0, buttonMask(f % 70 < 45 ? ["Right", "B"] : ["Right"]));
      rules.beforeFrame();
      m.runFrame();
      hook.afterFrame();
      page.take(m.frame, m.ram, events.splice(0));
      const view = page.views();
      if (f === 100) {
        assert.equal(view.current?.level, level);
        assert.ok(view.street);
        const map = decodeArtMap(recallArtPicture(view.street.key)!)!;
        assert.deepEqual([map.width, map.height], [levelColumns(m.ram) * 8, streetRows(m.ram) * 8]);
        assert.ok(map.tileCount > 30);
      }
      if (!wideRenderer(m)!.mapDrawn || !view.street) continue;
      assert.equal(view.street.x, u16(m.ram, CAMERA_X));
      high = Math.max(view.street.x, high);
      if (view.street.x >= start + 320) {
        beyond++;
        if (rules.extraCount) far++;
        if (f % 60 === 0) assert.ok(streetMismatches(m) <= 48);
      }
    }
    assert.ok(high - start >= 320 && beyond > 0);
    if (level >= 2 && level <= 4) assert.ok(far > 0);
    console.log("Walk", level, start, high, beyond, far);
  });
}
