// Checks the wide view without a browser. Two machines run side by side with the same buttons:
// one draws the big picture, the other the console's own. After every frame:
//   1. work RAM of the two must be identical (the wide view never changes the game);
//   2. the console-sized middle of the big picture must equal the console's picture, pixel for
//      pixel, except the 8 columns the game hides behind sprites (the big picture shows the map
//      there) and, counted apart, lines where the console drops sprites (16 to a line);
//   3. nothing unseen may be drawn: every cell of the surroundings that lies outside the map or
//      on a square the console's picture has not passed over must have its cover colour;
//   4. a frame whose surroundings are black while the screen is lit, and a change of picture
//      size while the screen is lit, are counted (the first is the fallback, the second a jump).
// Pictures go to local/shots/ (game content); what is printed and logged holds frames, scene names
// and counts only.
//
//   node packages/games/shining-force-2/tools/widecheck.ts [--view 640x360] [--all] [--shots] [--bench]
//        positions            every saved test position, 240 frames each with a few buttons
//        script <name>        a whole button script from power-on (opening, lost, retreat)

import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { Genesis, buttonMask } from "../../../machine/src/genesis.ts";
import type { MachineState } from "../../../machine/src/genesis.ts";
import { encodePng } from "../../../machine/src/cli/png.ts";
import type { InputScript } from "../../../machine/src/script.ts";
import { decodeState } from "../../../machine/src/state.ts";
import { scene } from "../scene.ts";
import { WideView } from "../wideview.ts";
import { DEV, ROOT, loadRom, positionName, writeOut } from "./harness.ts";
import { drawWide, wideRenderer } from "../../../wideview/render.ts";

const args = process.argv.slice(2);
const opt = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const view = /^(\d+)x(\d+)$/.exec(opt("--view") ?? "640x360")!;
const VIEW_W = Number(view[1]);
const VIEW_H = Number(view[2]);
const showAll = args.includes("--all");
const shots = args.includes("--shots");
const bench = args.includes("--bench");
const rom = loadRom();
const NL = String.fromCharCode(10);

/** The colours the cover uses, as the renderer packs them (R in the low byte). */
const pack = (r: number, g: number, b: number) => (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
const COVER = new Set([pack(0, 0, 0), pack(13, 14, 22), pack(18, 20, 30)]);

interface Totals {
  frames: number;
  wideFrames: number;
  drawn: number;
  blackLit: number;
  blackDark: number;
  ramDiffer: number;
  middleCompared: number;
  middleDiffer: number;
  middlePixels: number;
  limitFrames: number;
  unseenCells: number;
  unseenWrong: number;
  jumpsLit: number;
  sizeChanges: number;
  unitsAdded: number;
  rangeFrames: number;
  rangeBlinks: number;
  unitsCompared: number;
  unitsDiffer: number;
  unitsMisplaced: number;
  wideMs: number;
  plainMs: number;
  firstBad: string[];
}

const totals = (): Totals => ({
  frames: 0,
  wideFrames: 0,
  drawn: 0,
  blackLit: 0,
  blackDark: 0,
  ramDiffer: 0,
  middleCompared: 0,
  middleDiffer: 0,
  middlePixels: 0,
  limitFrames: 0,
  unseenCells: 0,
  unseenWrong: 0,
  jumpsLit: 0,
  sizeChanges: 0,
  unitsAdded: 0,
  rangeFrames: 0,
  rangeBlinks: 0,
  unitsCompared: 0,
  unitsDiffer: 0,
  unitsMisplaced: 0,
  wideMs: 0,
  plainMs: 0,
  firstBad: [],
});

class Pair {
  readonly wide = new Genesis(rom, { render: drawWide, battery: true, sound: true });
  readonly plain = new Genesis(rom, { render: drawWide, battery: true, sound: true });
  /** A third picture: the console's with no limit on sprites per line, to tell the limit's lines apart. */
  readonly unlimited = new Genesis(rom, { render: drawWide, battery: true, sound: true });
  readonly rules = new WideView(this.wide);
  readonly t = totals();
  private readonly left = new Float32Array(4096);
  private readonly right = new Float32Array(4096);
  private lastSize = "";
  private rangeBefore = 0;
  private rangeOffFor = 99;

  constructor() {
    this.rules.viewWidth = VIEW_W;
    this.rules.viewHeight = VIEW_H;
    this.rules.showUnexplored = showAll;
    this.unlimited.renderer!.spriteLimit = false;
  }

  restore(state: MachineState): void {
    this.wide.restore(state);
    this.plain.restore(state);
    this.unlimited.restore(state);
  }

  frame(mask: number, label: string): void {
    const t = this.t;
    const w = this.wide;
    const p = this.plain;
    const u = this.unlimited;
    for (const m of [w, p, u]) m.setButtons(0, mask);
    this.rules.beforeFrame();
    let at = performance.now();
    w.runFrame();
    t.wideMs += performance.now() - at;
    at = performance.now();
    p.runFrame();
    t.plainMs += performance.now() - at;
    if (!bench) u.runFrame();
    for (const m of [w, p, u]) if (m.sound) m.sound.drain(this.left, this.right);
    t.frames++;
    if (bench) return;
    // 1. The game itself.
    for (let i = 0; i < 0x10000; i++) {
      if (w.ram[i] !== p.ram[i]) {
        t.ramDiffer++;
        if (t.firstBad.length < 12) t.firstBad.push(`${label} frame ${w.frame}: work RAM differs at $${i.toString(16)}`);
        break;
      }
    }
    // The rule for units against the game's own sprite table, on every unit the game drew.
    const units = this.rules.checkUnits();
    t.unitsCompared += units.compared;
    t.unitsDiffer += units.differ;
    t.unitsMisplaced += units.place;
    if (units.place && t.firstBad.length < 12)
      t.firstBad.push(
        `${label} frame ${w.frame}: ${units.place} of ${units.compared} units are not where the rule puts them (${scene(w).kind})`,
      );
    const r = wideRenderer(w)!;
    const pr = wideRenderer(p)!;
    const ur = wideRenderer(u)!;
    const big = r.outWidth !== pr.outWidth || r.outHeight !== pr.outHeight;
    let lit = (w.vdp.reg[1] & 0x40) !== 0;
    if (lit) {
      lit = false;
      for (let i = 0; i < 64 && !lit; i++) lit = (w.vdp.cram[i] & 0x0eee) !== 0;
    }
    const size = `${r.outWidth}x${r.outHeight}`;
    if (this.lastSize && size !== this.lastSize) {
      t.sizeChanges++;
      if (lit) {
        t.jumpsLit++;
        if (t.firstBad.length < 12)
          t.firstBad.push(`${label} frame ${w.frame}: the picture changed size (${this.lastSize} to ${size}) while the screen was lit`);
      }
    }
    this.lastSize = size;
    if (!big) {
      // The console's size: the two pictures must be the same picture.
      t.middleCompared++;
      let diff = 0;
      for (let i = 0; i < pr.pixels.length; i++) if (r.pixels[i] !== pr.pixels[i]) diff++;
      if (diff) {
        t.middleDiffer++;
        t.middlePixels += diff;
        if (t.firstBad.length < 12) t.firstBad.push(`${label} frame ${w.frame}: console-sized picture differs in ${diff} pixels`);
      }
      return;
    }
    t.wideFrames++;
    const drawn = r.mapDrawn;
    if (drawn) t.drawn++;
    else if (lit) {
      t.blackLit++;
      if (t.firstBad.length < 12) t.firstBad.push(`${label} frame ${w.frame}: surroundings black while lit (${scene(w).kind})`);
    } else t.blackDark++;
    // 2. The middle.
    const hidden = drawn ? 8 : 0;
    let diff = 0;
    let diffUnlimited = 0;
    for (let y = 0; y < 224; y++) {
      const row = (r.top + y) * r.outWidth + r.left;
      for (let x = hidden; x < pr.width; x++) {
        const v = r.pixels[row + x];
        if (v !== pr.pixels[y * pr.outWidth + x]) diff++;
        if (v !== ur.pixels[y * ur.outWidth + x]) diffUnlimited++;
      }
    }
    t.middleCompared++;
    if (diff && !diffUnlimited) t.limitFrames++;
    else if (diff) {
      t.middleDiffer++;
      t.middlePixels += diffUnlimited;
      if (t.firstBad.length < 12)
        t.firstBad.push(
          `${label} frame ${w.frame}: the middle differs from the console's picture in ${diffUnlimited} pixels (${scene(w).kind})`,
        );
    }
    // 3. Nothing unseen. One pixel in every cell of the surroundings, by the map layer's world.
    if (drawn && !showAll) {
      const rules = this.rules;
      const pl = rules.primary;
      const hTable = (w.vdp.reg[13] & 0x3f) << 10;
      const hs = ((w.vdp.vram[hTable + pl * 2] << 8) | w.vdp.vram[hTable + pl * 2 + 1]) & 0xff;
      const vs = w.vdp.vsram[pl] & 0xff;
      const ox = rules.originX[pl] + (((rules.scrollX[pl] - hs + 128) & 255) - 128);
      const oy = rules.originY[pl] + (((vs - rules.scrollY[pl] + 128) & 255) - 128);
      for (let py = 0; py < r.outHeight; py += 8) {
        for (let px = 0; px < r.outWidth; px += 8) {
          const sx = px - r.left;
          const sy = py - r.top;
          if (sx >= 8 && sx < 256 && sy >= 0 && sy < 224) continue;
          const wx = ox + sx;
          const wy = oy + sy;
          const seen = wx >= 0 && wy >= 0 && rules.seen.has(rules.mapShown, Math.floor(wx / 24), Math.floor(wy / 24));
          if (seen) continue;
          t.unseenCells++;
          if (!COVER.has(r.pixels[py * r.outWidth + px])) {
            t.unseenWrong++;
            if (t.firstBad.length < 12) t.firstBad.push(`${label} frame ${w.frame}: an unseen point is drawn at ${px},${py}`);
          }
        }
      }
    }
    for (let n = 0; n < 80; n++) t.unitsAdded += this.rules.spriteSet[n];
    // The marking of reachable squares round the console's picture: on in this frame? A blink is its going off for one to three frames and coming back.
    const rangeOn = this.rules.rangeFound !== this.rangeBefore;
    this.rangeBefore = this.rules.rangeFound;
    if (rangeOn) {
      t.rangeFrames++;
      if (this.rangeOffFor >= 1 && this.rangeOffFor <= 3) t.rangeBlinks++;
      this.rangeOffFor = 0;
    } else this.rangeOffFor++;
  }

  shot(name: string): void {
    const r = wideRenderer(this.wide)!;
    writeOut(
      `local/shots/wide_${name}.png`,
      encodePng({
        width: r.outWidth,
        height: r.outHeight,
        rgba: new Uint8Array(r.pixels.buffer, r.pixels.byteOffset, r.pixels.byteLength).slice(),
      }),
    );
  }
}

function report(title: string, t: Totals): string {
  const lines = [
    `${title}: ${t.frames} frames, view ${VIEW_W}x${VIEW_H}${showAll ? ", show unexplored" : ""}`,
    `  work RAM differs from the plain machine's: ${t.ramDiffer} frames`,
    `  big-picture frames: ${t.wideFrames} (surroundings from the map: ${t.drawn}; black while the screen is dark: ${t.blackDark}; black while lit: ${t.blackLit})`,
    `  middle against the console's picture: ${t.middleCompared} frames compared, ${t.middleDiffer} differ (${t.middlePixels} pixels); ${t.limitFrames} more differ only where the console drops sprites on a crowded line`,
    `  unseen points checked: ${t.unseenCells}, drawn anyway: ${t.unseenWrong}`,
    `  changes of picture size: ${t.sizeChanges}, of which while lit: ${t.jumpsLit}`,
    `  unit sprites added beyond the console's picture: ${t.unitsAdded} (summed over frames)`,
    `  the rule for placing units against the game's own sprite table: ${t.unitsCompared} units compared, ${t.unitsMisplaced} in another place, ${t.unitsDiffer} more in place with another pose, mirroring, priority or slot`,
    `  frames with reachable squares marked round the console's picture: ${t.rangeFrames}; times the marking went off for 1 to 3 frames and came back: ${t.rangeBlinks}`,
    `  time per frame: ${(t.wideMs / Math.max(1, t.frames)).toFixed(2)} ms big, ${(t.plainMs / Math.max(1, t.frames)).toFixed(2)} ms console`,
  ];
  return lines.concat(t.firstBad.map((b) => `  ! ${b}`)).join(NL);
}

const out: string[] = [];
if (args[0] === "script") {
  const name = args[1];
  const script = JSON.parse(
    readFileSync(resolve(ROOT, `packages/games/shining-force-2/scripts/${name}.script.json`), "utf8"),
  ) as InputScript;
  const stop = Number(opt("--stop") ?? script.frames);
  const masks = new Uint16Array(script.frames);
  for (const e of script.events) for (let f = e.at; f < e.at + e.hold && f < script.frames; f++) masks[f] |= buttonMask(e.buttons);
  const pair = new Pair();
  const shotAt = new Set((opt("--at") ?? "").split(",").filter(Boolean).map(Number));
  while (pair.wide.frame < stop) {
    pair.frame(masks[pair.wide.frame], name);
    if (shots && shotAt.has(pair.wide.frame)) pair.shot(`${name}_${pair.wide.frame}`);
  }
  out.push(report(`script ${name}`, pair.t));
} else {
  const names = readdirSync(DEV)
    .filter((f) => f.startsWith("sf2_") && f.endsWith(".state"))
    .map((f) => f.replace(".state", ""))
    .sort();
  const only = opt("--only");
  const wanted = only ? new Set(only.split(",").map((n) => positionName(n))) : null;
  const sum = totals();
  // A little of everything: stand, walk each way, press the two buttons.
  const steps: [number, string][] = [
    [40, ""],
    [24, "Right"],
    [24, "Down"],
    [24, "Left"],
    [24, "Up"],
    [8, "C"],
    [40, ""],
    [8, "B"],
    [48, ""],
  ];
  for (const name of names) {
    if (wanted && !wanted.has(name)) continue;
    const pair = new Pair();
    pair.restore(decodeState(new Uint8Array(readFileSync(resolve(DEV, `${name}.state`)))) as MachineState);
    for (const [frames, buttons] of steps) {
      const mask = buttons ? buttonMask(buttons) : 0;
      for (let f = 0; f < frames; f++) pair.frame(mask, name);
      if (shots && frames === 40 && buttons === "" && pair.t.frames === 40) pair.shot(name);
    }
    const t = pair.t;
    out.push(
      `${name.padEnd(24)} ${String(t.wideFrames).padStart(3)} big frames, ${String(t.drawn).padStart(3)} from the map, black lit ${t.blackLit}, middle differs ${t.middleDiffer}, RAM differs ${t.ramDiffer}, unseen drawn ${t.unseenWrong}, jumps ${t.jumpsLit}, units ${t.unitsAdded}`,
    );
    for (const k of Object.keys(sum) as (keyof Totals)[]) {
      if (k === "firstBad") sum.firstBad.push(...t.firstBad.slice(0, 3));
      else (sum[k] as number) += t[k] as number;
    }
  }
  sum.firstBad = sum.firstBad.slice(0, 20);
  out.push(report("all positions", sum));
}
console.log(out.join(NL));
writeOut(
  `local/logs/widecheck_${args[0] === "script" ? args[1] : "positions"}_${VIEW_W}x${VIEW_H}${showAll ? "_all" : ""}.txt`,
  out.join(NL) + NL,
);
