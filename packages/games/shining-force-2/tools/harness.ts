// Shared by this game's developer tools: a machine with a ROM in the library, saved test positions
// and the button presses that lead to each. Node only. Everything written goes under local/ (game
// data, gitignored).
//
// A test position is two files in local/runtime/dev/, named through positionName() so they
// never collide with another game's positions in the same folder:
//   sf2_<name>.state         the machine at that moment (the page's ?dev= loads the same file)
//   sf2_<name>.script.json   the buttons that lead there from power-on (frames and buttons only)
// Because the machine is deterministic, running the script from power-on gives the state again.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Genesis, buttonMask } from "../../../machine/src/genesis.ts";
import type { MachineState } from "../../../machine/src/genesis.ts";
import type { InputScript, ScriptEvent } from "../../../machine/src/script.ts";
import { decodeState, encodeState } from "../../../machine/src/state.ts";
import { encodePng } from "../../../machine/src/cli/png.ts";
import { candidateFiles, readConfig } from "../../library.ts";
import { drawWide } from "../../../wideview/render.ts";

export const ROOT = resolve(import.meta.dirname, "../../../..");
export const DEV = resolve(ROOT, "local/runtime/dev");

/** This game's position file name. A name that already starts with `sf2_` is left as it is. */
export function positionName(name: string): string {
  return name.startsWith("sf2_") ? name : `sf2_${name}`;
}

/** The verified dump (module.ts VERIFIED). Tools never boot romPath: that file may be another game. */
const VERIFIED_SHA1 = "22DEFC2E8E6C1DBB20421B906796538725B3D893";

/** The verified dump's path, from --rom or the library (romFolders and genesis-roms), or null. */
export function romFile(): string | null {
  const flag = process.argv.indexOf("--rom");
  const cfg = readConfig(ROOT);
  const files = flag >= 0 ? [process.argv[flag + 1]] : candidateFiles({ romFolders: cfg.romFolders }, ROOT);
  for (const file of files) {
    if (!file || !existsSync(file)) continue;
    const bytes = readFileSync(file);
    if (createHash("sha1").update(bytes).digest("hex").toUpperCase() === VERIFIED_SHA1) return file;
  }
  return null;
}

export function loadRom(): Uint8Array {
  const file = romFile();
  if (!file) throw new Error("the verified Shining Force II dump is not in the library (pass --rom)");
  return new Uint8Array(readFileSync(file));
}

export function writeOut(path: string, data: Uint8Array | string): string {
  const full = resolve(ROOT, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, data);
  return full;
}

export const positionExists = (name: string) => existsSync(resolve(DEV, `${positionName(name)}.state`));

/** A machine being driven, with a record of every button it was given since power-on. */
export class Session {
  readonly machine: Genesis;
  events: ScriptEvent[] = [];
  private readonly left = new Float32Array(4096);
  private readonly right = new Float32Array(4096);
  /** Called after every frame (tools hang their watchers here). */
  afterFrame: ((machine: Genesis) => void) | null = null;

  constructor(rom: Uint8Array, render = true) {
    this.machine = new Genesis(rom, { render: render && drawWide, battery: true, sound: true });
  }

  /** Starts from a saved position (and the presses that led to it). */
  load(name: string): void {
    const file = positionName(name);
    this.machine.restore(decodeState(new Uint8Array(readFileSync(resolve(DEV, `${file}.state`)))) as MachineState);
    const script = JSON.parse(readFileSync(resolve(DEV, `${file}.script.json`), "utf8")) as InputScript;
    this.events = script.events.slice();
  }

  save(name: string): void {
    const file = positionName(name);
    if (!/^[a-z0-9_]+$/.test(file)) throw new Error(`position names are lower case letters, digits and _: "${name}"`);
    writeOut(`local/runtime/dev/${file}.state`, encodeState(this.machine.snapshot()));
    writeOut(`local/runtime/dev/${file}.script.json`, JSON.stringify(this.script()));
  }

  script(): InputScript {
    return { frames: this.machine.frame, events: this.events };
  }

  /** Runs frames with these buttons held ("" for none), recording the press. */
  run(frames: number, buttons = ""): void {
    const m = this.machine;
    const mask = buttons ? buttonMask(buttons) : 0;
    if (mask && frames > 0) this.events.push({ at: m.frame, hold: frames, buttons });
    for (let f = 0; f < frames; f++) {
      m.setButtons(0, mask);
      m.runFrame();
      if (m.sound) m.sound.drain(this.left, this.right);
      if (this.afterFrame) this.afterFrame(m);
    }
    m.setButtons(0, 0);
  }

  /** One frame with these buttons held, not recorded: the caller records the whole press with `note`. */
  runRaw(buttons: string): void {
    const m = this.machine;
    m.setButtons(0, buttons ? buttonMask(buttons) : 0);
    m.runFrame();
    if (m.sound) m.sound.drain(this.left, this.right);
    if (this.afterFrame) this.afterFrame(m);
    m.setButtons(0, 0);
  }

  /** Records a press made with `runRaw`. */
  note(at: number, hold: number, buttons: string): void {
    if (hold > 0 && buttons) this.events.push({ at, hold, buttons });
  }

  /** Runs a whole button script from the machine's current frame to the script's end. */
  play(script: InputScript, stopAt = script.frames, each?: (frame: number) => void): void {
    const m = this.machine;
    const masks = new Uint16Array(script.frames);
    for (const e of script.events) {
      const mask = buttonMask(e.buttons);
      for (let f = e.at; f < e.at + e.hold && f < script.frames; f++) masks[f] |= mask;
    }
    this.events = script.events.filter((e) => e.at < stopAt);
    while (m.frame < stopAt) {
      m.setButtons(0, masks[m.frame]);
      m.runFrame();
      if (m.sound) m.sound.drain(this.left, this.right);
      if (this.afterFrame) this.afterFrame(m);
      if (each) each(m.frame);
    }
    m.setButtons(0, 0);
  }

  shot(name: string): string {
    const r = this.machine.renderer!;
    return writeOut(
      `local/shots/${name}.png`,
      encodePng({
        width: r.outWidth,
        height: r.outHeight,
        rgba: new Uint8Array(r.pixels.buffer, r.pixels.byteOffset, r.pixels.byteLength).slice(),
      }),
    );
  }
}

// Reading the machine's memory, big-endian, by 68000 address.
export const u8 = (m: Genesis, a: number) => m.ram[a & 0xffff];
export const u16 = (m: Genesis, a: number) => (m.ram[a & 0xffff] << 8) | m.ram[(a + 1) & 0xffff];
export const s16 = (m: Genesis, a: number) => (u16(m, a) << 16) >> 16;
export const u32 = (m: Genesis, a: number) => ((u16(m, a) << 16) | u16(m, a + 2)) >>> 0;
export const hex = (v: number, digits = 4) => (v >>> 0).toString(16).toUpperCase().padStart(digits, "0");
