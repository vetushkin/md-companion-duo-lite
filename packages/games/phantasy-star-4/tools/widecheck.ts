// Checks the wide view against a plain machine, frame by frame.
//
//   node packages/games/phantasy-star-4/tools/widecheck.ts positions [name ...] [--frames 240] [--walk] [--view 640x360] [--shots] [--fog]
//   node packages/games/phantasy-star-4/tools/widecheck.ts script <name> [--view 640x360] [--shots f,f,...] [--fog]
//
// Two machines get the same buttons: one plain (the console's picture), one with the wide view
// on. After every frame it checks that
//   - work RAM is identical (the wide view must not change the game by a byte);
//   - the middle of the big picture equals the plain machine's picture, pixel for pixel;
//   - at the console's size the two pictures are identical;
//   - the sprites sprites.ts works out equal the game's own table (for those the game drew);
// and counts frames by kind: big from the map, big but black, changes of size, changes while lit.
// "positions" starts from test positions (local/runtime/dev); with --walk it also walks in four
// directions. "script" replays scripts/<name>.script.json (or local/runtime/<name>.script.json)
// from power-on. --shots writes pictures to local/shots/wide_*.png (game content: never described).
// --fog (either kind) adds a third machine with "Unexplored areas: Hidden" and
// checks after every frame: its work RAM equals the plain machine's; the middle of its picture
// equals the plain picture; round the middle, every pixel whose cell is in its explored record
// equals the Shown machine's pixel, and every other pixel is black.
// --rules <id,id> (either kind) puts the named Tweaks (houserules.ts) on every machine of the
// check, so the wide view is checked on the changed game too.
// --game <id> checks another game of the project (its ROM found by library.ts, its wide view and
// Tweaks from packages/games/<id>/module.ts, its positions those named "<short>_*" such as
// ps2_town, its scripts in packages/games/<id>/scripts/). The sprite-rule counts are IV's on its
// map screen and III's on screen $10; II's stay at 0. Prints numbers only, and writes them to
// local/logs/widecheck_<what>.txt.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Genesis, buttonMask } from "../../../machine/src/genesis.ts";
import type { MachineState } from "../../../machine/src/genesis.ts";
import { decodeState } from "../../../machine/src/state.ts";
import { encodePng } from "../../../machine/src/cli/png.ts";
import { SPRITE_BUFFER, pieces } from "../sprites.ts";
import { SpriteProof } from "../../phantasy-star-3/sprites.ts";
import { isDark } from "../wideview.ts";
import type { WideView } from "../wideview.ts";
import { romForTool } from "../../library.ts";
import { cartridgeImage } from "../../romfile.ts";
import type { GameModule } from "../../../machine/src/game.ts";
import { drawWide, wideRenderer } from "../../../wideview/render.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const args = process.argv.slice(2);
const take = (flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const gameId = take("--game") ?? "phantasy-star-4";
const isIV = gameId === "phantasy-star-4";
const romFile =
  take("--rom") ?? (isIV ? JSON.parse(readFileSync(resolve(ROOT, "local/config.json"), "utf8")).romPath : romForTool(["--game", gameId]));
const rom = cartridgeImage(new Uint8Array(readFileSync(romFile)));
const gameModule = ((await import(`../../${gameId}/module.ts`)) as { game: GameModule }).game;
const houseRules = gameModule.houseRules ?? [];
/** The game's wide view, typed as IV's (the other games' have the same members the check uses). */
const makeRules = (m: Genesis): WideView => gameModule.wideView!(m) as unknown as WideView;
/** Test positions of this game: IV's have no prefix; the others' start with "ps<n>_". */
const ownPosition = (name: string): boolean => (isIV ? !/^ps\d_/.test(name) : name.startsWith(`ps${gameId.slice(-1)}_`));
const has = (flag: string): boolean => {
  const i = args.indexOf(flag);
  if (i >= 0) args.splice(i, 1);
  return i >= 0;
};
const [viewW, viewH] = (take("--view") ?? "640x360").split("x").map(Number);
const framesArg = Number(take("--frames") ?? 240);
const shotsArg = args.includes("--shots") ? (args[args.indexOf("--shots") + 1] ?? "") : null;
const shotFrames = new Set(
  (take("--shots") ?? "")
    .split(",")
    .filter((s) => /^\d+$/.test(s))
    .map(Number),
);
const walk = has("--walk");
const fog = has("--fog");
const ruleIds = (take("--rules") ?? "").split(",").filter(Boolean);
const rulePatches = ruleIds.map((id) => {
  const rule = houseRules.find((r) => r.id === id);
  if (!rule) throw new Error(`no house rule "${id}" (there are: ${houseRules.map((r) => r.id).join(", ")})`);
  return (rule.patchFor ? rule.patchFor(rom) : null) ?? rule.patch;
});
const withRules = (m: Genesis): Genesis => {
  for (const p of rulePatches) {
    const result = m.applyPatch(p);
    if (result !== "done") throw new Error(`house rule patch ${p.id}: ${result}`);
  }
  return m;
};
const mode = args.shift();
/** Black as the renderer packs it (R, G, B, A bytes read as one number on this machine). */
const BLACK = new Uint32Array(new Uint8Array([0, 0, 0, 255]).buffer)[0];
const DEV = resolve(ROOT, "local/runtime/dev");

interface Totals {
  frames: number;
  ramDiffer: number;
  middleDiffer: number;
  consoleDiffer: number;
  big: number;
  fromMap: number;
  blackDark: number;
  blackLit: number;
  sizeChanges: number;
  sizeChangesLit: number;
  gameSprites: number;
  gameSpritesMatched: number;
  ruleKept: number;
  ruleKeptInTable: number;
  extraSprites: number;
  msPlain: number;
  msWide: number;
  // With --fog only.
  fogRamDiffer: number;
  fogMiddleDiffer: number;
  fogSizeDiffer: number;
  fogChecked: number;
  fogWrong: number;
  fogExplored: number;
  fogHidden: number;
  fogCells: number;
}
const zero = (): Totals => ({
  frames: 0,
  ramDiffer: 0,
  middleDiffer: 0,
  consoleDiffer: 0,
  big: 0,
  fromMap: 0,
  blackDark: 0,
  blackLit: 0,
  sizeChanges: 0,
  sizeChangesLit: 0,
  gameSprites: 0,
  gameSpritesMatched: 0,
  ruleKept: 0,
  ruleKeptInTable: 0,
  extraSprites: 0,
  msPlain: 0,
  msWide: 0,
  fogRamDiffer: 0,
  fogMiddleDiffer: 0,
  fogSizeDiffer: 0,
  fogChecked: 0,
  fogWrong: 0,
  fogExplored: 0,
  fogHidden: 0,
  fogCells: 0,
});

function shot(machine: Genesis, name: string): void {
  const r = wideRenderer(machine)!;
  const file = resolve(ROOT, `local/shots/wide_${name}.png`);
  mkdirSync(resolve(ROOT, "local/shots"), { recursive: true });
  writeFileSync(
    file,
    encodePng({
      width: r.outWidth,
      height: r.outHeight,
      rgba: new Uint8Array(r.pixels.buffer, r.pixels.byteOffset, r.pixels.byteLength).slice(),
    }),
  );
}

class Pair {
  readonly plain: Genesis;
  readonly wide: Genesis;
  readonly rules: WideView;
  private readonly sinkL = new Float32Array(4096);
  private readonly sinkR = new Float32Array(4096);
  private lastBig = false;
  private readonly spriteProof = new SpriteProof();

  constructor(state?: MachineState, battery?: Uint8Array | true) {
    const save = battery ?? true;
    this.plain = withRules(new Genesis(rom, { render: drawWide, sound: true, battery: save }));
    this.wide = withRules(new Genesis(rom, { render: drawWide, sound: true, battery: save instanceof Uint8Array ? save.slice() : save }));
    if (state) {
      this.plain.restore(state);
      this.wide.restore(state);
    }
    this.rules = makeRules(this.wide);
    this.rules.viewWidth = viewW;
    this.rules.viewHeight = viewH;
    if (fog) {
      this.fog = withRules(new Genesis(rom, { render: drawWide, sound: true, battery: save instanceof Uint8Array ? save.slice() : save }));
      if (state) this.fog.restore(state);
      this.fogRules = makeRules(this.fog);
      this.fogRules.viewWidth = viewW;
      this.fogRules.viewHeight = viewH;
      this.fogRules.showUnexplored = false;
    }
  }
  /** With --fog: the third machine, with "Unexplored areas: Hidden". */
  readonly fog: Genesis | null = null;
  readonly fogRules: WideView | null = null;

  /**
   * With --fog, after a frame: work RAM equals the plain machine's; the middle of the Hidden
   * picture equals the plain picture; round it every pixel whose cell is explored equals the
   * Shown picture's and every other pixel is black.
   */
  private checkFog(t: Totals): void {
    const fogM = this.fog!;
    const rules = this.fogRules!;
    for (let i = 0; i < 0x10000; i++) {
      if (this.plain.ram[i] !== fogM.ram[i]) {
        t.fogRamDiffer++;
        break;
      }
    }
    const p = wideRenderer(this.plain)!;
    const s = wideRenderer(this.wide)!;
    const h = wideRenderer(fogM)!;
    if (h.outWidth !== s.outWidth || h.outHeight !== s.outHeight || h.left !== s.left || h.top !== s.top) {
      t.fogSizeDiffer++;
      return;
    }
    let differ = false;
    for (let y = 0; y < p.outHeight && !differ; y++) {
      const a = y * p.outWidth;
      const b = (y + h.top) * h.outWidth + h.left;
      for (let x = 0; x < p.outWidth; x++)
        if (p.pixels[a + x] !== h.pixels[b + x]) {
          differ = true;
          break;
        }
    }
    if (differ) t.fogMiddleDiffer++;
    if (h.outWidth === p.outWidth && h.outHeight === p.outHeight) return; // no margins
    // The world pixel at output column 0 and row 0 of the foreground, as the renderer placed it.
    const placed = h as unknown as { mapX: Int32Array; mapY: Int32Array };
    const worldX = placed.mapX[0] - h.left;
    const worldY = placed.mapY[0] - h.top;
    const grid = rules.explored.grid(rules.filedMap);
    const width = p.outWidth;
    for (let y = 0; y < h.outHeight; y++) {
      const inRows = y >= h.top && y < h.top + p.outHeight;
      const cy = (worldY + y) >> 3;
      for (let x = 0; x < h.outWidth; x++) {
        if (inRows && x >= h.left && x < h.left + width) continue; // the console's own picture
        const cx = (worldX + x) >> 3;
        const explored = !!grid && cx >= 0 && cy >= 0 && cx < grid.width && cy < grid.height && grid.cells[cy * grid.width + cx] === 1;
        const i = y * h.outWidth + x;
        t.fogChecked++;
        if (explored) {
          t.fogExplored++;
          if (h.pixels[i] !== s.pixels[i]) t.fogWrong++;
        } else {
          t.fogHidden++;
          if (h.pixels[i] !== BLACK) t.fogWrong++;
        }
      }
    }
  }

  frame(mask: number, t: Totals, shotName: string | null): void {
    const { plain, wide, rules } = this;
    // The rule for object sprites against the game's own table, as work RAM stands before the frame.
    const ram = wide.ram;
    const table = new Set<string>();
    let link = 0;
    let n = 0;
    let listed = 0;
    do {
      const at = SPRITE_BUFFER + link * 8;
      const y = (ram[at] << 8) | ram[at + 1];
      const x = (ram[at + 6] << 8) | ram[at + 7];
      if (y !== 0 || x !== 0) {
        table.add(`${y},${x},${ram[at + 2] & 15},${(ram[at + 4] << 8) | ram[at + 5]}`);
        listed++;
      }
      link = ram[at + 3] & 0x7f;
    } while (link && ++n < 80);
    const inMapMode = isIV && ((ram[0xef00] << 8) | ram[0xef01]) === 12;
    if (inMapMode && rules.extra.known) {
      const mine = pieces(ram, rom)
        .filter((p) => p.kept)
        .map((p) => `${p.y},${p.x},${p.size & 15},${p.attr}`);
      const mineSet = new Set(mine);
      t.gameSprites += listed;
      for (const s of table) if (mineSet.has(s)) t.gameSpritesMatched++;
      t.ruleKept += mine.length;
      for (const s of mine) if (table.has(s)) t.ruleKeptInTable++;
    } else if (gameId === "phantasy-star-3" && ((ram[0xd012] << 8) | ram[0xd013]) === 0x10) {
      const proof = this.spriteProof.frame(ram, rom);
      t.gameSprites += proof.buffer;
      t.gameSpritesMatched += proof.matched;
      t.ruleKept += proof.kept;
      t.ruleKeptInTable += proof.keptInTable;
    }
    plain.setButtons(0, mask);
    wide.setButtons(0, mask);
    const dark = isDark(wide);
    rules.beforeFrame();
    const t0 = performance.now();
    plain.runFrame();
    const t1 = performance.now();
    wide.runFrame();
    const t2 = performance.now();
    plain.sound!.drain(this.sinkL, this.sinkR);
    wide.sound!.drain(this.sinkL, this.sinkR);
    if (this.fog) {
      this.fog.setButtons(0, mask);
      this.fogRules!.beforeFrame();
      this.fog.runFrame();
      this.fog.sound!.drain(this.sinkL, this.sinkR);
      this.checkFog(t);
      t.fogCells = this.fogRules!.explored.count();
    }
    t.msPlain += t1 - t0;
    t.msWide += t2 - t1;
    t.frames++;
    for (let i = 0; i < 0x10000; i++) {
      if (plain.ram[i] !== wide.ram[i]) {
        t.ramDiffer++;
        break;
      }
    }
    const p = wideRenderer(plain)!;
    const w = wideRenderer(wide)!;
    const big = w.outWidth !== p.outWidth || w.outHeight !== p.outHeight;
    if (big !== this.lastBig && t.frames > 1) {
      t.sizeChanges++;
      if (!dark && !isDark(wide)) t.sizeChangesLit++;
    }
    this.lastBig = big;
    let differ = false;
    for (let y = 0; y < p.outHeight && !differ; y++) {
      const a = y * p.outWidth;
      const b = (y + w.top) * w.outWidth + w.left;
      for (let x = 0; x < p.outWidth; x++) {
        if (p.pixels[a + x] !== w.pixels[b + x]) {
          differ = true;
          break;
        }
      }
    }
    if (big) {
      t.big++;
      if (differ) t.middleDiffer++;
      if (w.mapDrawn) {
        t.fromMap++;
        t.extraSprites += rules.extraCount ?? 0;
      } else if (isDark(wide)) t.blackDark++;
      else t.blackLit++;
    } else if (differ) t.consoleDiffer++;
    if (shotName) shot(wide, shotName);
  }
}

function report(what: string, t: Totals): string {
  const lines = [
    `${what}: view ${viewW}x${viewH}, frames ${t.frames}`,
    `  work RAM differs from the plain machine's: ${t.ramDiffer}`,
    `  middle differs from the console's picture (big frames): ${t.middleDiffer}; picture differs at the console's size: ${t.consoleDiffer}`,
    `  big-picture frames ${t.big}: surroundings from the map ${t.fromMap}, black while dark ${t.blackDark}, black while lit ${t.blackLit}`,
    `  changes of picture size ${t.sizeChanges}, of which while lit ${t.sizeChangesLit}`,
    `  game's sprites ${t.gameSprites}, given by the rule ${t.gameSpritesMatched}; rule's kept sprites ${t.ruleKept}, in the game's table ${t.ruleKeptInTable}; sprites added beyond the picture ${t.extraSprites}`,
    `  time per frame: plain ${(t.msPlain / Math.max(1, t.frames)).toFixed(2)} ms, wide ${(t.msWide / Math.max(1, t.frames)).toFixed(2)} ms`,
  ];
  if (fog) {
    lines.push(
      `  fog (Hidden): work RAM differs from the plain machine's: ${t.fogRamDiffer}; middle differs from the console's picture: ${t.fogMiddleDiffer}; size differs from Shown: ${t.fogSizeDiffer}`,
      `  fog (Hidden): margin pixels checked ${t.fogChecked} (explored ${t.fogExplored}, not explored ${t.fogHidden}), wrong ${t.fogWrong}; cells explored at the end ${t.fogCells}`,
    );
  }
  return lines.join("\n");
}

const out: string[] = [];
if (mode === "positions") {
  const names = args.length
    ? args
    : readdirSync(DEV)
        .filter((f) => f.endsWith(".state"))
        .map((f) => f.slice(0, -6))
        .filter(ownPosition)
        .sort();
  const all = zero();
  for (const name of names) {
    const state = decodeState(new Uint8Array(readFileSync(resolve(DEV, `${name}.state`)))) as MachineState;
    const pair = new Pair(state);
    const t = zero();
    const steps = walk ? ["", "Left", "Up", "Right", "Down", ""] : [""];
    for (const buttons of steps) {
      const mask = buttons ? buttonMask(buttons) : 0;
      const count = Math.ceil(framesArg / steps.length);
      for (let f = 0; f < count; f++)
        pair.frame(mask, t, shotsArg !== null && f === count - 1 ? `${name}${buttons ? "_" + buttons.toLowerCase() : ""}` : null);
    }
    out.push(report(name, t));
    for (const k of Object.keys(all) as (keyof Totals)[]) all[k] += t[k];
  }
  out.push(report(`ALL ${names.length} POSITIONS`, all));
} else if (mode === "script") {
  const name = args[0];
  const inModule = resolve(ROOT, `packages/games/${gameId}/scripts/${name}.script.json`);
  const file = existsSync(inModule) ? inModule : resolve(ROOT, `local/runtime/${name}.script.json`);
  const script = JSON.parse(readFileSync(file, "utf8")) as { frames: number; events: { at: number; hold: number; buttons: string }[] };
  const masks = new Uint16Array(script.frames);
  const resets = new Set<number>();
  for (const e of script.events) {
    if (e.buttons === "reset") {
      resets.add(e.at);
      continue;
    }
    const mask = buttonMask(e.buttons);
    for (let f = e.at; f < e.at + e.hold && f < script.frames; f++) masks[f] |= mask;
  }
  let pair = new Pair();
  const t = zero();
  for (let f = 0; f < script.frames; f++) {
    if (resets.has(f)) {
      const keep = pair.plain.battery ? pair.plain.battery.slice() : true;
      pair = new Pair(undefined, keep);
    }
    pair.frame(f < masks.length ? masks[f] : 0, t, shotFrames.has(f) ? `${name}_${f}` : null);
  }
  out.push(report(`script ${name}`, t));
} else {
  console.log(
    "usage: widecheck.ts positions [name ...] [--frames N] [--walk] [--view WxH] [--shots] | script <name> [--view WxH] [--shots f,f]",
  );
  process.exit(2);
}
console.log(out.join("\n"));
mkdirSync(resolve(ROOT, "local/logs"), { recursive: true });
writeFileSync(
  resolve(
    ROOT,
    `local/logs/widecheck_${isIV ? "" : gameId + "_"}${mode}_${mode === "script" ? args[0] : "positions"}_${viewW}x${viewH}${fog ? "_fog" : ""}${ruleIds.length ? "_rules-" + ruleIds.join("-") : ""}.txt`,
  ),
  out.join("\n") + "\n",
);
