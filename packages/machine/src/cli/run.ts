// Headless runner: boots the user's ROM in our own runtime, with no display and no sound output.
//
//   node packages/machine/src/cli/run.ts --frames 600
//       [--script file.json]        button script (see src/script.ts); also sets the frame count
//       [--rom file.gen]             this cartridge instead of romPath in local/config.json
//       [--state file.state]        start from a saved state instead of power-on
//       [--dump out.bin]            work RAM after every frame, 64 KB each, concatenated
//       [--hashes out.txt]          SHA-256 of work RAM after every frame (for long runs)
//       [--regs out.csv]            CPU registers after every frame
//       [--final out.ram]           work RAM after the last frame
//       [--vram out.bin]            video memory after the last frame
//       [--shots 900,965 --shot-name x]   pictures of those frames, to local/shots/x_<frame>.png
//       [--trace out.txt --trace-from F --trace-count N]   one line per instruction
//       [--boot-offset MCLK]        master clocks already elapsed when frame 0 starts (default: BOOT_OFFSET_MCLK, from timing.ts)
//       [--no-refresh]              leave out the memory-refresh pauses
//       [--six-button]              6-button pads instead of 3-button
//       [--no-sound]                do not run the Z80 and the sound chips (faster; the 68000 then
//                                   differs from the reference for a game whose Z80 uses the cartridge)
//       [--zdump out.bin]           the Z80's 8 KB of RAM after every frame
//       [--zregs out.txt]           the Z80's registers after every frame: pc sp af bc de hl ix iy
//       [--bench]                   print speed only
//
// Output files belong in local/ (gitignored): they contain game data.

import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Genesis } from "../genesis.ts";
import type { MachineState } from "../genesis.ts";
import { decodeState } from "../state.ts";
import { encodePng } from "./png.ts";
import { masksPerFrame } from "../script.ts";
import type { InputScript } from "../script.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);
const hex = (v: number, digits: number) => (v >>> 0).toString(16).toUpperCase().padStart(digits, "0");

function openOutLater(name: string): number | null {
  return openOut(arg(name));
}

function openOut(path: string | undefined): number | null {
  if (!path) return null;
  const full = resolve(ROOT, path);
  mkdirSync(dirname(full), { recursive: true });
  return openSync(full, "w");
}

const cfg = JSON.parse(readFileSync(resolve(ROOT, "local/config.json"), "utf8"));
const rom = new Uint8Array(readFileSync(arg("rom") ?? cfg.romPath));

const scriptPath = arg("script");
const script: InputScript | null = scriptPath ? JSON.parse(readFileSync(resolve(ROOT, scriptPath), "utf8")) : null;
const frames = Number(arg("frames") ?? script?.frames ?? 600);
const masks = script ? masksPerFrame(script) : null;

const shotFrames = new Set((arg("shots") ?? "").split(",").filter(Boolean).map(Number));
const shotName = arg("shot-name") ?? "run";

const machine = new Genesis(rom, {
  render: shotFrames.size > 0 || flag("render"),
  sixButton: flag("six-button"),
  bootOffsetMclk: arg("boot-offset") === undefined ? undefined : Number(arg("boot-offset")),
  refresh: !flag("no-refresh"),
  sound: !flag("no-sound"),
});
const zdumpFd = openOutLater("zdump");
const zregsFd = openOutLater("zregs");
const sinkL = new Float32Array(4096);
const sinkR = new Float32Array(4096);

const startState = arg("state");
if (startState) machine.restore(decodeState(new Uint8Array(readFileSync(resolve(ROOT, startState)))) as MachineState);

const dumpFd = openOut(arg("dump"));
const regsFd = openOut(arg("regs"));
const hashFd = openOut(arg("hashes"));
const traceFd = openOut(arg("trace"));
const traceFrom = Number(arg("trace-from") ?? 0);
let traceLeft = Number(arg("trace-count") ?? 200000);

const cpu = machine.cpu;
function regLine(): string {
  const parts: string[] = [hex(cpu.pc, 6), hex(cpu.getSR(), 4)];
  for (let i = 0; i < 16; i++) parts.push(hex(cpu.r[i], 8));
  return parts.join(" ");
}

let traceBuf: string[] = [];
const onStep = () => {
  if (traceLeft <= 0) return;
  traceLeft--;
  traceBuf.push(regLine());
  if (traceBuf.length >= 4096) {
    writeSync(traceFd!, traceBuf.join("\n") + "\n");
    traceBuf = [];
  }
};

if (regsFd !== null) writeSync(regsFd, "frame pc sr d0 d1 d2 d3 d4 d5 d6 d7 a0 a1 a2 a3 a4 a5 a6 a7\n");

const t0 = performance.now();
let ran = 0;
for (let f = 0; f < frames; f++) {
  if (masks) machine.setButtons(0, f < masks.length ? masks[f] : 0);
  const tracing = traceFd !== null && f >= traceFrom && traceLeft > 0;
  if (tracing) traceBuf.push(`F ${f}`);
  machine.runFrame(tracing ? onStep : undefined);
  if (machine.sound) machine.sound.drain(sinkL, sinkR);
  if (zdumpFd !== null) writeSync(zdumpFd, machine.zram);
  if (zregsFd !== null && machine.sound) {
    const z = machine.sound.z80;
    writeSync(zregsFd, [z.pc, z.sp, z.af, z.bc, z.de, z.hl, z.ix, z.iy].map((v) => hex(v, 4)).join(" ") + "\n");
  }
  ran++;
  if (shotFrames.has(f) && machine.renderer) {
    const rgba = new Uint8Array(
      machine.renderer.pixels.buffer,
      machine.renderer.pixels.byteOffset,
      machine.renderer.pixels.byteLength,
    ).slice();
    const file = resolve(ROOT, `local/shots/${shotName}_${f}.png`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, encodePng({ width: machine.renderer.outWidth, height: machine.renderer.outHeight, rgba }));
  }
  if (dumpFd !== null) writeSync(dumpFd, machine.ram);
  if (hashFd !== null) writeSync(hashFd, createHash("sha256").update(machine.ram).digest("hex").toUpperCase() + "\n");
  if (regsFd !== null) writeSync(regsFd, `${f} ${regLine()}\n`);
  if (cpu.halted) break;
}
const seconds = (performance.now() - t0) / 1000;

if (traceFd !== null) {
  if (traceBuf.length) writeSync(traceFd, traceBuf.join("\n") + "\n");
  closeSync(traceFd);
}
if (dumpFd !== null) closeSync(dumpFd);
if (zdumpFd !== null) closeSync(zdumpFd);
if (zregsFd !== null) closeSync(zregsFd);
if (hashFd !== null) closeSync(hashFd);
if (regsFd !== null) closeSync(regsFd);
function writeOut(path: string | undefined, data: Uint8Array): void {
  if (!path) return;
  const full = resolve(ROOT, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, data);
}
writeOut(arg("final"), machine.ram);
writeOut(arg("vram"), machine.vdp.vram);

console.log(`frames run: ${ran}   instructions: ${cpu.instructions}   CPU cycles: ${cpu.cycles}`);
console.log(
  `speed: ${(ran / seconds).toFixed(0)} frames per second (${(ran / seconds / 59.92).toFixed(1)} times real time), ${(cpu.instructions / seconds / 1e6).toFixed(1)} million instructions per second`,
);
console.log(`final PC $${hex(cpu.pc, 6)}  SR $${hex(cpu.getSR(), 4)}  SP $${hex(cpu.r[15], 8)}`);
if (cpu.halted) console.log(`HALTED: ${cpu.haltReason}`);
if (!flag("bench")) {
  console.log("hardware used (times):");
  for (const [key, n] of [...machine.counts.entries()].sort()) console.log(`  ${String(n).padStart(9)}  ${key}`);
  const reg = [...machine.vdp.reg.slice(0, 24)].map((v) => hex(v, 2)).join(" ");
  console.log(`video registers 0-23: ${reg}`);
  if (machine.cartWriteHigh) console.log(`cartridge-area writes span $${hex(machine.cartWriteLow, 6)}-$${hex(machine.cartWriteHigh, 6)}`);
  let used = 0;
  for (const b of machine.ram) if (b) used++;
  console.log(`work RAM bytes not zero: ${used}`);
}
