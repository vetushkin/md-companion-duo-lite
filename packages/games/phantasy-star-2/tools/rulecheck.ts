// The three Tweaks (houserules.ts) checked by buttons only, headless. Prints numbers and writes
// them to local/logs/rulecheck_phantasy-star-2.txt.
//
//   node packages/games/phantasy-star-2/tools/rulecheck.ts [--walks 40] [--steps 60] [--save <folder>]
//
// It plays scripts/field.script.json from power-on to its positions ps2_field (free control on
// the open field) and ps2_battle (in the first battle). From ps2_field:
//   walking: the same direction held with and without Fast walking (random battles off in both),
//     frames until the leader has covered 4 squares (the open ground there) and is at rest.
//   encounters: the same walks (legs of 3 squares back and forth on one axis, each stopped at
//     its first battle) with each Random encounters value; battles started (mode $14) counted.
// From ps2_battle:
//   rewards: C pressed to the end of the battle with Battle rewards Normal and x2; experience and
//     money added to the party's records, the numbers the window held ($FFDE6A), and a picture
//     of the battle-end text with each (local/rulecheck/ by default).
// --save writes ps2_field.state and ps2_battle.state (the player's state format) into a folder.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Genesis, buttonMask } from "../../../machine/src/genesis.ts";
import type { MachineState } from "../../../machine/src/genesis.ts";
import { encodeState } from "../../../machine/src/state.ts";
import { masksPerFrame } from "../../../machine/src/script.ts";
import { encodePng } from "../../../machine/src/cli/png.ts";
import type { RomPatch } from "../../../machine/src/patch.ts";
import { romForTool } from "../../library.ts";
import {
  FAST_WALKING,
  HALF_RANDOM_BATTLES,
  NO_RANDOM_BATTLES,
  REWARDS_X2,
  THIRD_RANDOM_BATTLES,
  TWO_THIRDS_RANDOM_BATTLES,
} from "../houserules.ts";
import { drawWide } from "../../../wideview/render.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const args = process.argv.slice(2);
const take = (flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const STEPS = Number(take("--steps") ?? 60);
const TRIALS = Number(take("--walks") ?? 40);
const saveDir = take("--save");
const rom = new Uint8Array(readFileSync(romForTool(["--game", "phantasy-star-2"])));

const lines: string[] = [];
const say = (line: string) => {
  lines.push(line);
  console.log(line);
};
const sinkL = new Float32Array(4096);
const sinkR = new Float32Array(4096);
const word = (m: Genesis, at: number) => (m.ram[at] << 8) | m.ram[at + 1];
const long = (m: Genesis, at: number) => ((word(m, at) << 16) | word(m, at + 2)) >>> 0;
const modeOf = (m: Genesis) => m.ram[0xf600];
const mapOf = (m: Genesis) => word(m, 0xc640);
const leader = (m: Genesis) => [word(m, 0xe40a), word(m, 0xe40e)];
const go = (m: Genesis, mask: number) => {
  m.setButtons(0, mask);
  m.runFrame();
  m.sound!.drain(sinkL, sinkR);
};
function make(patches: RomPatch[], state: MachineState, render = false): Genesis {
  const m = new Genesis(rom, { sound: true, battery: true, render: render && drawWide });
  m.restore(state);
  for (const p of patches) {
    const r = m.applyPatch(p);
    if (r !== "done") throw new Error(`${p.id}: ${r}`);
  }
  return m;
}

const script = JSON.parse(readFileSync(resolve(ROOT, "packages/games/phantasy-star-2/scripts/field.script.json"), "utf8"));
script.events = script.events.filter((e: { buttons: string }) => e.buttons !== "reset");
const masks = masksPerFrame(script);
const boot = new Genesis(rom, { sound: true, battery: true });
let field: MachineState | null = null;
let battle: MachineState | null = null;
for (let t = 0; t < masks.length && !battle; t++) {
  go(boot, masks[t]);
  if (boot.frame === 6767) field = boot.snapshot();
  if (boot.frame === 8252) battle = boot.snapshot();
}
if (!field || !battle) throw new Error("positions not reached");
{
  const f = make([], field);
  const b = make([], battle);
  say(`ps2_field: mode ${modeOf(f)} map ${mapOf(f)} leader ${leader(f).join(",")}; ps2_battle: mode ${modeOf(b)} map ${mapOf(b)}`);
}
if (saveDir) {
  mkdirSync(saveDir, { recursive: true });
  writeFileSync(resolve(saveDir, "ps2_field.state"), encodeState(field));
  writeFileSync(resolve(saveDir, "ps2_battle.state"), encodeState(battle));
  say(`saved ps2_field.state and ps2_battle.state in ${saveDir}`);
}

const DIRS = ["Left", "Right", "Up", "Down"];
const SQUARES = 4;
for (const dir of DIRS) {
  const frames: number[] = [];
  for (const fast of [false, true]) {
    const m = make(fast ? [NO_RANDOM_BATTLES, FAST_WALKING] : [NO_RANDOM_BATTLES], field);
    const [x0, y0] = leader(m);
    let n = -1;
    for (let i = 0; i < 600; i++) {
      go(m, buttonMask(dir));
      const [x, y] = leader(m);
      if (Math.abs(x - x0) + Math.abs(y - y0) >= SQUARES * 16 && modeOf(m) === 0x0c && mapOf(m) === 0) {
        n = i + 1;
        break;
      }
    }
    frames.push(n);
  }
  if (frames[0] > 0) {
    say(`walking ${dir} ${SQUARES} squares: Normal ${frames[0]} frames, Fast ${frames[1]} frames`);
    break;
  }
  say(`walking ${dir}: blocked (Normal ${frames[0]})`);
}

const RATES: [string, RomPatch | null][] = [
  ["Normal", null],
  ["Off", NO_RANDOM_BATTLES],
  ["Two thirds", TWO_THIRDS_RANDOM_BATTLES],
  ["Half", HALF_RANDOM_BATTLES],
  ["A third", THIRD_RANDOM_BATTLES],
];
const OPP: Record<string, string> = { Left: "Right", Right: "Left", Up: "Down", Down: "Up" };
// The axis: both directions move the leader 3 squares from ps2_field with battles off.
const axis = (["Left", "Up"] as const).find((d) =>
  [d, OPP[d]].every((dir) => {
    const m = make([NO_RANDOM_BATTLES], field!);
    const [x0, y0] = leader(m);
    for (let i = 0; i < 3 * 16 + 8; i++) go(m, buttonMask(dir));
    const [x, y] = leader(m);
    return Math.abs(x - x0) + Math.abs(y - y0) >= 3 * 16 && mapOf(m) === 0;
  }),
);
if (!axis) say("encounters: no open axis from ps2_field");
else {
  // A battle at level 1 can end the party, so each walk stops at its first battle. The walks
  // differ only in how many frames the party stands still first (the random numbers move on).
  say(
    `encounters: ${TRIALS} walks of up to ${STEPS} squares, legs of 3 ${axis}/${OPP[axis]}, each stopped at its first battle; walk k waits 5k frames first`,
  );
  for (const [label, patch] of RATES) {
    let battles = 0;
    let squares = 0;
    for (let k = 0; k < TRIALS; k++) {
      const m = make(patch ? [patch] : [], field);
      for (let i = 0; i < 5 * k; i++) go(m, 0);
      let dir: string = axis;
      let leg = 0;
      let steps = 0;
      let last = leader(m);
      let frames = 0;
      while (steps < STEPS && frames < STEPS * 40) {
        frames++;
        go(m, buttonMask(dir));
        if (modeOf(m) === 0x14) {
          battles++;
          break;
        }
        const now = leader(m);
        if (Math.abs(now[0] - last[0]) + Math.abs(now[1] - last[1]) >= 16) {
          steps++;
          last = now;
          if (++leg >= 3) {
            dir = OPP[dir];
            leg = 0;
          }
        }
      }
      squares += steps;
    }
    say(
      `encounters ${label}: battles ${battles} in ${TRIALS} walks, ${squares} squares walked (${battles ? (squares / battles).toFixed(1) : "-"} squares a battle)`,
    );
  }
}

const shots = resolve(ROOT, "local/rulecheck");
mkdirSync(shots, { recursive: true });
for (const [label, patches] of [
  ["Normal", []],
  ["x2", [REWARDS_X2]],
] as [string, RomPatch[]][]) {
  const m = make(patches, battle, true);
  const before = m.ram.slice(0xc000, 0xc200);
  const money0 = long(m, 0xc620);
  const shown: number[] = [];
  let lastShown = long(m, 0xde6a);
  let picture = -1;
  let t = 0;
  let f = 0;
  for (; f < 6000 && modeOf(m) !== 0x0c; f++) {
    go(m, t++ % 40 < 3 ? buttonMask("C") : 0);
    const v = long(m, 0xde6a);
    if (v !== lastShown) {
      shown.push(v);
      lastShown = v;
      // The window draws the number a few frames after it is stored; picture the second one.
      if (shown.length === 2) picture = f + 30;
    }
    if (f === picture) {
      const r = m.renderer!;
      writeFileSync(
        resolve(shots, `battle-end-${label}.png`),
        encodePng({
          width: r.outWidth,
          height: r.outHeight,
          rgba: new Uint8Array(r.pixels.buffer, r.pixels.byteOffset, r.pixels.byteLength).slice(),
        }),
      );
    }
  }
  const after = m.ram.slice(0xc000, 0xc200);
  const gained: string[] = [];
  for (let r = 0; r < 8; r++) {
    for (let o = 0; o < 0x40; o += 2) {
      const a = (before[r * 0x40 + o] << 8) | before[r * 0x40 + o + 1];
      const b = (after[r * 0x40 + o] << 8) | after[r * 0x40 + o + 1];
      if (a !== b && o !== 2 && o !== 6) gained.push(`record ${r} +$${o.toString(16)} ${a}->${b}`);
    }
  }
  say(
    `rewards ${label}: ${f} frames to the map; money ${money0} -> ${long(m, 0xc620)} (+${long(m, 0xc620) - money0}); window numbers ${shown.join(", ")}; record words changed: ${gained.join("; ") || "none"}`,
  );
}

mkdirSync(resolve(ROOT, "local/logs"), { recursive: true });
writeFileSync(resolve(ROOT, "local/logs/rulecheck_phantasy-star-2.txt"), lines.join("\n") + "\n");
