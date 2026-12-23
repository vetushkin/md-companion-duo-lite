// Drives our runtime by a list of steps and saves pictures: the scripted way to look around.
// DEV TOOLING. Pictures and states go to local/ (they are game data).
//
//   node packages/machine/src/cli/drive.ts [--rom file.gen] [--state file.state] [--battery file.bin] [--no-sound] <step> <step> ...
//
// Steps:
//   A:3  Up+A:10        hold those buttons for that many frames (default 3)
//   wait:60             run frames with nothing held
//   shot:name           write local/shots/drive_<name>.png
//   save:file.state     write the machine state (path relative to the project root)
//   battery:file.bin    write the cartridge's save memory
//   ram:file.ram        write work RAM
//   bench:N             run N frames with nothing held and say how long a frame takes
//   reset               power off and on again, keeping the save memory
// Prints, at the end, which hardware was used and whether save memory changed.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Genesis, buttonMask } from "../genesis.ts";
import type { MachineState } from "../genesis.ts";
import { decodeState, encodeState } from "../state.ts";
import { encodePng } from "./png.ts";
import { parseDriveArgs } from "./drive-args.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const { rom: romPath, state: statePath, battery: batteryPath, sound, steps: args } = parseDriveArgs(process.argv.slice(2));
const rom = new Uint8Array(readFileSync(romPath ?? JSON.parse(readFileSync(resolve(ROOT, "local/config.json"), "utf8")).romPath));
const out = (path: string, data: Uint8Array) => {
  const full = resolve(ROOT, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, data);
};

let battery: Uint8Array | true =
  batteryPath && existsSync(resolve(ROOT, batteryPath)) ? new Uint8Array(readFileSync(resolve(ROOT, batteryPath))) : true;
let machine = new Genesis(rom, { render: true, battery, sound });
if (statePath) machine.restore(decodeState(new Uint8Array(readFileSync(resolve(ROOT, statePath)))) as MachineState);
let batteryWrites = 0;
const left = new Float32Array(4096);
const right = new Float32Array(4096);
const run = (frames: number, mask: number) => {
  for (let f = 0; f < frames; f++) {
    machine.setButtons(0, mask);
    machine.runFrame();
    if (machine.sound) machine.sound.drain(left, right);
    if (machine.batteryDirty) {
      batteryWrites++;
      machine.batteryDirty = false;
    }
  }
};

for (const step of args) {
  const [word, value] = step.split(":");
  if (word === "wait") run(Number(value ?? 60), 0);
  else if (word === "shot")
    out(
      `local/shots/drive_${value}.png`,
      encodePng({
        width: machine.renderer!.outWidth,
        height: machine.renderer!.outHeight,
        rgba: new Uint8Array(
          machine.renderer!.pixels.buffer,
          machine.renderer!.pixels.byteOffset,
          machine.renderer!.pixels.byteLength,
        ).slice(),
      }),
    );
  else if (word === "bench") {
    const started = performance.now();
    run(Number(value), 0);
    const ms = (performance.now() - started) / Number(value);
    console.log(`${machine.renderer!.outWidth} x ${machine.renderer!.outHeight}: ${ms.toFixed(2)} ms per frame`);
  } else if (word === "save") out(value, encodeState(machine.snapshot()));
  else if (word === "battery") {
    if (machine.battery) out(value, machine.battery.slice());
  } else if (word === "ram") out(value, machine.ram.slice());
  else if (word === "reset") {
    if (machine.battery) battery = machine.battery.slice();
    machine = new Genesis(rom, { render: true, battery, sound });
  } else {
    run(Number(value ?? 3), buttonMask(word));
    machine.setButtons(0, 0);
  }
}
let changed = 0;
if (machine.battery) for (const b of machine.battery) if (b !== 0xff) changed++;
console.log(
  `frame ${machine.frame}; frames with save-memory writes: ${batteryWrites}; save-memory bytes not $FF: ${changed}${machine.cpu.halted ? `; HALTED ${machine.cpu.haltReason}` : ""}`,
);
console.log("hardware used (times):");
for (const [key, n] of [...machine.counts.entries()].sort()) console.log(`  ${String(n).padStart(9)}  ${key}`);
