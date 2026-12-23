// Drives the game by steps, with buttons only, and records what it pressed.
//
//   node packages/games/phantasy-star-4/tools/play.ts [--game <id>] [--from <position>] [--name <script>] [--route file.txt] [--battery <file>] <step> <step> ...
//
// Starts from power-on, or from a test position made earlier (--from). Every button it presses is
// recorded with its frame, so the whole run can be replayed as a button script from power-on:
// with --name the script is written to local/runtime/<script>.script.json and the positions made
// to local/runtime/<script>.positions.json. A route file holds steps too, one or more per line;
// "#" starts a comment. --battery starts the machine with that save-memory file (else blank, all
// $FF); a script made that way does not replay from power-on without the file, so routes use
// "reset" instead.
//
// Frames are counted on one clock from power-on, across resets: a reset is recorded in the script
// as an event with buttons "reset" and hold 0 (tools/sweep.ts understands it).
//
// Steps:
//   A:3  Up+A:10     hold those buttons for that many frames (default 3), then one frame released
//   wait:60          run frames with nothing held
//   tap:A            hold until the game's own copy of the pad shows it (at most 12 frames), then release for 2
//   until:<test>:<max>         run released frames until the test holds (at most max, default 600); fails if it never does
//   hold:<buttons>:<test>:<max>  the same with the buttons held
//   again:<buttons>:<gap>:<test>:<max>  press for 3 frames then release for gap frames, again and
//                    again (at most max times), until the test holds at the end of a gap
//   go:<buttons>:<max>  hold until the lead character stops moving for 8 frames, or map, mode or
//                    routine changes (at most max frames, default 600), then one frame released
//   pos:<name>[:<kind>]  save a test position: local/runtime/dev/<name>.state (and the script that
//                    reaches it); kind is structure words joined by "_", e.g. free_control_town_map_19
//   shot:<name>      write local/shots/play_<name>.png (game content: never described)
//   info             print the state line now
//   watch            print the state line whenever it changes, from here on
//   quiet            stop that
//   battery:<file>   write the machine's save memory to that file (a path under local/)
//   reset            power off and on, keeping the save memory (the recording goes on)
//   stats            print save-memory numbers: bytes not $FF, bytes changed since the last stats (or the
//                    start), bytes written and switch writes (both summed over resets)
// Tests: <field><op><value>, op one of = != < >, several joined with & (all must hold); fields as printed by `info`
//   (mode, routine, map, map2, camx, camy, win, x, y, lit, pad, w:<hexaddr> for any word, b:<hexaddr> for any byte).
//
// It never writes to the game's memory. Pictures, states and save files go to local/ (game data).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { Genesis, buttonMask } from "../../../machine/src/genesis.ts";
import type { MachineState } from "../../../machine/src/genesis.ts";
import { decodeState, encodeState } from "../../../machine/src/state.ts";
import { encodePng } from "../../../machine/src/cli/png.ts";
import type { InputScript, ScriptEvent } from "../../../machine/src/script.ts";
import { romForTool } from "../../library.ts";
import { drawWide } from "../../../wideview/render.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const args = process.argv.slice(2);
const take = (flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
// --game <id> plays another game (its ROM found by library.ts, its variables from
// packages/games/<id>/tools/fields.ts); without it, Phantasy Star IV from romPath in local/config.json.
const gameId = take("--game");
const rom = new Uint8Array(
  readFileSync(gameId ? romForTool(["--game", gameId]) : JSON.parse(readFileSync(resolve(ROOT, "local/config.json"), "utf8")).romPath),
);
const { FIELDS, hashes, readField, stateLine, where } = (await import(
  gameId ? `../../${gameId}/tools/fields.ts` : "./fields.ts"
)) as typeof import("./fields.ts");
const from = take("--from");
const name = take("--name");
const route = take("--route");
const batteryFile = take("--battery");
const DEV = resolve(ROOT, "local/runtime/dev");
const LOCAL = resolve(ROOT, "local") + sep;

const startBattery: Uint8Array | true = batteryFile ? new Uint8Array(readFileSync(resolve(ROOT, batteryFile))) : true;
let machine = new Genesis(rom, { render: drawWide, sound: true, battery: startBattery });
let events: ScriptEvent[] = [];
/** Frames run before the last reset: the clock from power-on is base + machine.frame. */
let base = 0;
const now = () => base + machine.frame;
if (from) {
  machine.restore(decodeState(new Uint8Array(readFileSync(resolve(DEV, `${from}.state`)))) as MachineState);
  const prior = resolve(DEV, `${from}.script.json`);
  if (existsSync(prior)) {
    const script = JSON.parse(readFileSync(prior, "utf8")) as InputScript;
    events = script.events;
    base = script.frames - machine.frame;
  } else console.log(`note: ${from} has no script beside it; the recording will not replay from power-on`);
}
// Save-memory numbers summed over the machines this run used (a reset makes a new one).
const SWITCH = "cartridge: save-memory switch written";
let priorWrites = 0;
let priorSwitch = 0;
let lastBattery: Uint8Array | null = machine.battery ? machine.battery.slice() : null;
const positions: { name: string; frame: number; kind: string; at: string; ram: string; vram: string }[] = [];
const left = new Float32Array(4096);
const right = new Float32Array(4096);
let watching = false;
let lastLine = "";

function frame(mask: number, names: string): void {
  if (mask) {
    const last = events[events.length - 1];
    if (last && last.buttons === names && last.at + last.hold === now()) last.hold++;
    else events.push({ at: now(), hold: 1, buttons: names });
  }
  machine.setButtons(0, mask);
  machine.runFrame();
  if (machine.sound) machine.sound.drain(left, right);
  if (watching) {
    const line = stateLine(machine);
    if (line !== lastLine) {
      console.log(`${String(now()).padStart(6)}  ${line}`);
      lastLine = line;
    }
  }
}

function test(all: string): () => boolean {
  const parts = all.split("&").map(one);
  return () => parts.every((p) => p());
}

function one(expr: string): () => boolean {
  const m = /^([a-z0-9:]+)(!=|=|<|>)(-?[0-9a-fx]+)$/i.exec(expr);
  if (!m) throw new Error(`bad test "${expr}"`);
  const value = Number(m[3]);
  const field = m[1];
  if (!(field in FIELDS) && !/^[wb]:[0-9a-f]+$/i.test(field)) throw new Error(`unknown field "${field}"`);
  return () => {
    const got = readField(machine, field);
    return m[2] === "=" ? got === value : m[2] === "!=" ? got !== value : m[2] === "<" ? got < value : got > value;
  };
}

function writeScript(file: string): void {
  const script: InputScript = { frames: now(), events };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(script));
}

let steps = args.slice();
if (route) {
  const text = readFileSync(resolve(ROOT, route), "utf8");
  const fromFile = text.split(/\r?\n/).flatMap((line) => line.replace(/#.*$/, "").split(/\s+/).filter(Boolean));
  steps = [...fromFile, ...steps];
}

for (const step of steps) {
  const [head, ...rest] = step.split(":");
  if (head === "wait") {
    for (let f = 0; f < Number(rest[0] ?? 1); f++) frame(0, "");
  } else if (head === "tap") {
    const mask = buttonMask(rest[0]);
    let held = 0;
    // The game's copy of the pad is in the machine's own button order after its read routine; "any bit set" is enough here.
    do frame(mask, rest[0]);
    while (++held < 12 && readField(machine, "pad") === 0);
    frame(0, "");
    frame(0, "");
  } else if (head === "until" || head === "hold") {
    const buttons = head === "hold" ? rest.shift()! : "";
    const mask = buttons ? buttonMask(buttons) : 0;
    const ok = test(rest[0]);
    const max = Number(rest[1] ?? 600);
    let n = 0;
    while (!ok() && n++ < max) frame(mask, buttons);
    if (!ok()) {
      console.log(`FAILED at frame ${now()}: "${step}" never held. ${stateLine(machine)}`);
      process.exitCode = 1;
      break;
    }
    if (mask) frame(0, "");
  } else if (head === "again") {
    const mask = buttonMask(rest[0]);
    const gap = Number(rest[1]);
    const ok = test(rest[2]);
    const max = Number(rest[3] ?? 200);
    let n = 0;
    let done = false;
    while (!done && n++ < max) {
      for (let f = 0; f < 3; f++) frame(mask, rest[0]);
      for (let f = 0; f < gap; f++) frame(0, "");
      done = ok();
    }
    if (!done) {
      console.log(`FAILED at frame ${now()}: "${step}" never held. ${stateLine(machine)}`);
      process.exitCode = 1;
      break;
    }
  } else if (head === "go") {
    const mask = buttonMask(rest[0]);
    const max = Number(rest[1] ?? 600);
    const start = `${readField(machine, "map")} ${readField(machine, "mode")} ${readField(machine, "routine")}`;
    let still = 0;
    let n = 0;
    while (n++ < max && still < 8) {
      const before = `${readField(machine, "x")},${readField(machine, "y")}`;
      frame(mask, rest[0]);
      if (`${readField(machine, "map")} ${readField(machine, "mode")} ${readField(machine, "routine")}` !== start) break;
      still = `${readField(machine, "x")},${readField(machine, "y")}` === before ? still + 1 : 0;
    }
    frame(0, "");
  } else if (head === "pos") {
    mkdirSync(DEV, { recursive: true });
    writeFileSync(resolve(DEV, `${rest[0]}.state`), encodeState(machine.snapshot()));
    writeScript(resolve(DEV, `${rest[0]}.script.json`));
    positions.push({ name: rest[0], frame: now(), kind: (rest[1] ?? "").replace(/_/g, " "), at: where(machine), ...hashes(machine) });
    console.log(`position ${rest[0]} at frame ${now()}`);
  } else if (head === "shot") {
    const file = resolve(ROOT, `local/shots/play_${rest[0]}.png`);
    mkdirSync(dirname(file), { recursive: true });
    const r = machine.renderer!;
    writeFileSync(
      file,
      encodePng({
        width: r.outWidth,
        height: r.outHeight,
        rgba: new Uint8Array(r.pixels.buffer, r.pixels.byteOffset, r.pixels.byteLength).slice(),
      }),
    );
  } else if (head === "info") {
    console.log(`${String(now()).padStart(6)}  ${stateLine(machine)}`);
  } else if (head === "watch") {
    watching = true;
  } else if (head === "quiet") {
    watching = false;
  } else if (head === "battery") {
    if (!machine.battery) throw new Error("this machine has no save memory");
    const file = resolve(ROOT, rest.join(":"));
    if (!file.startsWith(LOCAL)) throw new Error("save-memory files go under local/");
    if (file.includes("runtime-save")) throw new Error("never write local/runtime-save/");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, machine.battery.slice());
    console.log(`save memory written to ${rest.join(":")}`);
  } else if (head === "reset") {
    priorWrites += machine.batteryWrites;
    priorSwitch += machine.counts.get(SWITCH) ?? 0;
    const keep: Uint8Array | true = machine.battery ? machine.battery.slice() : true;
    events.push({ at: now(), hold: 0, buttons: "reset" });
    base = now();
    machine = new Genesis(rom, { render: drawWide, sound: true, battery: keep });
    console.log(`reset at frame ${base}`);
  } else if (head === "stats") {
    let changed = 0;
    if (machine.battery) for (const b of machine.battery) if (b !== 0xff) changed++;
    const writes = priorWrites + machine.batteryWrites;
    const switches = priorSwitch + (machine.counts.get(SWITCH) ?? 0);
    let moved = 0;
    if (machine.battery && lastBattery) for (let i = 0; i < machine.battery.length; i++) if (machine.battery[i] !== lastBattery[i]) moved++;
    lastBattery = machine.battery ? machine.battery.slice() : null;
    console.log(
      `${String(now()).padStart(6)}  save memory: ${machine.battery?.length ?? 0} bytes, ${changed} not $FF, ${moved} changed since the last stats; bytes written ${writes}; switch writes ${switches}`,
    );
  } else {
    const mask = buttonMask(head);
    for (let f = 0; f < Number(rest[0] ?? 3); f++) frame(mask, head);
    frame(0, "");
  }
}

console.log(`${String(now()).padStart(6)}  ${stateLine(machine)}`);
if (name) {
  writeScript(resolve(ROOT, `local/runtime/${name}.script.json`));
  writeFileSync(resolve(ROOT, `local/runtime/${name}.positions.json`), JSON.stringify(positions));
  console.log(`script ${name}: ${now()} frames, ${events.length} presses, ${positions.length} positions`);
}
