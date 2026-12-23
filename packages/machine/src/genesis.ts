// A minimal Sega Genesis around the 68000 simulator. Pure: no Node or browser APIs.
//
// Present: cartridge ROM, 64 KB work RAM, the I/O chip (version register and controller ports),
// the Z80 bus-request and reset registers, the Z80's 8 KB of RAM as plain storage, and the
// video chip. With `sound: true` the Z80 and both sound chips run too (sound.ts); without it
// the Z80 is not run and writes to the sound chips are dropped.
// Hardware behaviour follows public Sega Mega Drive / Genesis hardware documentation: vdp.ts and
// timing.ts name the documents.

import { M68k } from "./m68k.ts";
import type { Bus, CpuState } from "./m68k.ts";
import { ACTIVE_LINES, MCLK_PER_LINE, Vdp } from "./vdp.ts";
import {
  INT_ACK_BASE_68K,
  POWER_ON_MCLK,
  interruptAckClocks,
  interruptDelayAfterEnable,
  readZ80BusReqByte,
  readZ80BusReqWord,
  refreshStall,
  statusReadOffset,
  z80BusGranted,
} from "./timing.ts";
import type { Z80BusState } from "./timing.ts";
import type { VdpHost, VdpState } from "./vdp.ts";
import { Renderer } from "./render.ts";
import { readCartridge, saveMemorySize } from "./cartridge.ts";
import type { Cartridge } from "./cartridge.ts";
import { SerialEeprom } from "./eeprom.ts";
import type { EepromState } from "./eeprom.ts";
import { PAL_MASTER_CLOCK, SoundBoard } from "./sound.ts";
import { patchCovers, patchFits, patchValid, patchesOverlap, writePatch } from "./patch.ts";
import { ControlPad, IoChip, isSaveMemorySwitch } from "./iochip.ts";
import type { PatchResult, RomPatch } from "./patch.ts";
import type { SoundOptions, SoundState } from "./sound.ts";

/** Master clocks per 68000 clock cycle. */
export const MCLK_PER_CPU_CYCLE = 7;
/**
 * Where the CPU starts at power-on, on this machine's frame clock (0 = the first line of the
 * picture): timing.ts measures POWER_ON_MCLK from the first blanking line. No public
 * source gives the exact phase; timing.ts's default is used as written.
 */
export const BOOT_OFFSET_MCLK = ACTIVE_LINES * MCLK_PER_LINE + POWER_ON_MCLK;

export const BUTTONS = ["Up", "Down", "Left", "Right", "B", "C", "A", "Start", "Z", "Y", "X", "Mode"] as const;
export type Button = (typeof BUTTONS)[number];

/** Turns "A+Start" or ["A", "Start"] into the pad bit mask. */
export function buttonMask(buttons: string | readonly string[]): number {
  const names = typeof buttons === "string" ? buttons.split(/[+ ,]+/).filter(Boolean) : buttons;
  let mask = 0;
  for (const name of names) {
    const bit = (BUTTONS as readonly string[]).indexOf(name);
    if (bit < 0) throw new Error(`unknown button "${name}"`);
    mask |= 1 << bit;
  }
  return mask;
}

export interface GenesisOptions {
  /**
   * Version register value. $A0 = overseas, 60 Hz; $20 = Japan, 60 Hz; $E0 = Europe, 50 Hz.
   * Bit 6 selects the PAL timing (313 lines and the PAL sound clock). Left unset, the machine
   * is the overseas 60 Hz console.
   */
  version?: number;
  sixButton?: boolean;
  /** Master clocks the CPU has already used when the first frame starts. */
  bootOffsetMclk?: number;
  /** Memory-refresh pauses (timing.ts §4). Default true. */
  refresh?: boolean;
  /**
   * Draw the picture into `renderer.pixels` as each frame runs. Default false (headless). True draws
   * the console's own picture; a function builds the renderer instead (a wider view, outside the machine).
   */
  render?: boolean | ((vdp: Vdp) => Renderer);
  /**
   * What is on the cartridge besides the ROM (cartridge.ts). Default: what the ROM's header
   * says. A game module passes its own when the header is wrong or silent.
   */
  cartridge?: Cartridge;
  /**
   * The cartridge's save memory. Pass earlier contents to continue from them; pass false to
   * leave it unconnected even though the cartridge has it. Default: connected when the
   * cartridge has it, every byte $FF at power-on.
   */
  battery?: boolean | Uint8Array;
  /**
   * Run the Z80, the FM chip and the tone chip, and make samples (see `Genesis.sound`).
   * Default false: the Z80 is not run, so its bus accesses cost the 68000 no time.
   */
  sound?: boolean | SoundOptions;
}

/** A whole machine at one moment, as returned by `Genesis.snapshot()`. */
export interface MachineState {
  cpu: CpuState;
  vdp: VdpState;
  ram: Uint8Array;
  zram: Uint8Array;
  io: Uint8Array;
  battery: Uint8Array | null;
  pads: number[][];
  /** The Z80's bus request and reset lines as the 68000 drives them. Older states have `zstate` instead. */
  z80?: { requested: boolean; reset: boolean };
  /** Legacy field: bit 0 Z80 reset released, bit 1 bus requested. Read from old states only. */
  zstate?: number;
  clockAdjust: number;
  frameStartMclk: number;
  busNow: number;
  /** Legacy field only; ignored (the refresh stall follows the clock alone). */
  refreshAt?: number;
  frame: number;
  /** The save-memory switch's two bits, for a cartridge that has the switch. A state without it has the ROM in place. */
  saveSwitch?: number;
  /** Present when the machine ran with sound. A state without it restarts the Z80's program. */
  sound?: SoundState;
  /** The serial EEPROM's wires, when the cartridge has one. The bytes are in `battery`. */
  eeprom?: EepromState;
}

/** How many bytes above each stack pointer `insidePatch` looks at for return addresses. */
const PATCH_STACK_LOOK = 128;

export class Genesis implements Bus, VdpHost {
  /**
   * The ROM the machine runs. It is the array given to the constructor until a patch is put on
   * (`applyPatch`); from then on it is the machine's own copy, so the caller's array (a
   * local game file as read) is never changed. Not to be replaced from outside.
   */
  rom: Uint8Array;
  readonly ram = new Uint8Array(0x10000);
  readonly zram = new Uint8Array(0x2000);
  readonly cpu: M68k;
  readonly vdp: Vdp;
  readonly pads: ControlPad[];
  /** Present when the machine was created with `render: true`. */
  readonly renderer: Renderer | null;
  /** The cartridge as described by its header or by the game module (cartridge.ts). */
  readonly cartridge: Cartridge;
  /** The cartridge's save memory, when it has any and it is connected (see GenesisOptions.battery). */
  readonly battery: Uint8Array | null;
  /** Set when the cartridge has a serial EEPROM. Its bytes are `battery`. */
  private eeprom: SerialEeprom | null = null;
  /** Present when the machine was created with `sound: true`: Z80, sound chips and samples. */
  readonly sound: SoundBoard | null;
  /** Set whenever the game writes to save memory; the caller clears it after saving. */
  batteryDirty = false;
  /** Bytes of save memory read and written so far. */
  batteryReads = 0;
  batteryWrites = 0;
  // Save memory as the cartridge declares it: first and last address, and which bytes answer
  // (0 every byte, 1 odd only, 2 even only). With none connected the range is empty.
  private readonly saveStart: number = 0x7fffffff;
  private readonly saveEnd: number = -1;
  private readonly saveLane: number = 0;
  // The part of the bus that save memory answers on at this moment (empty when it is switched
  // out). Without a switch it is the declared range, always. With one it is the 64 KB pages
  // that hold the declared range; bytes of those pages outside the declared range read $FF.
  private winStart: number = 0x7fffffff;
  private winEnd: number = -1;
  /**
   * True when the cartridge's ROM covers the addresses of its save memory. Such a cartridge has
   * a switch (a write to $A130F1): bit 0 puts save memory in place of the ROM there, bit 1
   * protects it from writes. At power-on the ROM is in place.
   */
  readonly saveSwitch: boolean = false;
  /** The switch's two bits as last written (see `saveSwitch`). Part of saved states. */
  saveSwitchBits = 0;
  frame = 0;
  /**
   * How fast the 68000 runs against the rest of the console: 1 is the real console, 2 gives it
   * twice the instructions per frame (the player's "Processor speed" option, which lets a busy
   * game finish its work in fewer frames). Only the time instructions take is shortened; waits
   * the video chip imposes stay as long as they are, so the CPU never runs ahead of a DMA.
   * Left at 1 the machine runs at the console's own clock rate.
   * Not part of saved state: it is a setting of the player, not of the console.
   */
  cpuSpeed = 1;
  /** Fraction of a CPU cycle not yet taken off because of `cpuSpeed`. */
  private speedCarry = 0;
  /** CPU cycles of waiting imposed during the current instruction (not shortened by `cpuSpeed`). */
  private waited = 0;
  /** How often each hardware feature or unhandled access was used. */
  readonly counts = new Map<string, number>();

  /** Lowest and highest cartridge-area address the game tried to write (save RAM probing). */
  cartWriteLow = 0xffffff;
  cartWriteHigh = 0;

  private readonly romMask: number;
  private readonly io: IoChip;
  /** The Z80 bus lines (timing.ts). Granted as soon as asked, the Z80 not in reset: the grant latency is not modelled. */
  private readonly z80Bus: Z80BusState = { requested: false, reset: true, granted: false };
  // The machine's clock is in master clocks: cpu.cycles * 7 + clockAdjust. The adjustment is
  // needed because video-chip waits can leave the CPU a fraction of a CPU cycle off the grid.
  private clockAdjust = 0;
  /** Clock value at which the current frame started. */
  private frameStartMclk = 0;
  /** Frame-relative clock at the start of the current instruction, plus waits imposed during it. */
  private busNow = 0;
  private refresh = true;
  /** Set by a VDP port write during the instruction now running: no refresh stall for it. */
  private vdpWritten = false;

  constructor(rom: Uint8Array, options: GenesisOptions = {}) {
    this.rom = rom;
    this.cartridge = options.cartridge ?? readCartridge(rom);
    const save = options.battery === false ? null : this.cartridge.save;
    if (save) {
      this.battery = new Uint8Array(saveMemorySize(save)).fill(0xff);
      if (options.battery instanceof Uint8Array) this.battery.set(options.battery.subarray(0, this.battery.length));
      this.saveStart = save.start;
      this.saveEnd = save.end;
      this.saveLane = save.lane === "odd" ? 1 : save.lane === "even" ? 2 : 0;
      // A cartridge whose ROM covers the save memory's addresses swaps the two with a switch
      // register; the ROM is there until the game asks for the save memory.
      this.saveSwitch = rom.length > save.start;
      if (!this.saveSwitch) {
        this.winStart = save.start;
        this.winEnd = save.end;
      }
    } else {
      this.battery = null;
    }
    if (!this.battery && options.battery !== false && this.cartridge.eeprom) {
      this.eeprom = new SerialEeprom(this.cartridge.eeprom.lines);
      this.battery = this.eeprom.bytes;
      if (options.battery instanceof Uint8Array) this.battery.set(options.battery.subarray(0, this.battery.length));
    }
    this.romMask = (rom.length & (rom.length - 1)) === 0 ? rom.length - 1 : -1;
    this.cpu = new M68k(this);
    this.cpu.tasWriteback = false;
    const version = options.version ?? 0xa0;
    const pal = (version & 0x40) !== 0;
    this.vdp = new Vdp(this, pal);
    this.renderer = options.render === true ? new Renderer(this.vdp) : options.render ? options.render(this.vdp) : null;
    if (this.renderer) {
      const renderer = this.renderer;
      this.vdp.onLine = (line) => renderer.renderLine(line);
    }
    const now = () => this.clock();
    const pads: [ControlPad, ControlPad] = [
      new ControlPad(options.sixButton ?? false, now),
      new ControlPad(options.sixButton ?? false, now),
    ];
    this.pads = pads;
    this.io = new IoChip(version, pads);
    const soundOptions = options.sound === true ? {} : options.sound;
    this.sound = soundOptions
      ? new SoundBoard(this.zram, rom, pal ? { ...soundOptions, masterClock: PAL_MASTER_CLOCK } : soundOptions, 0, this.vdp.raster)
      : null;
    if (this.sound) {
      // The sound board asks, at each use of the 68000's bus by the Z80, whether the video chip
      // is copying from that bus (times are turned from frame-relative to the machine's clock).
      this.sound.workRam = this.ram;
      // The Z80 reads the cartridge through its bank window, and sees what the 68000 sees there:
      // save memory where the switch has put it in place of the ROM.
      if (this.saveSwitch) this.sound.cartOverlay = (a) => (a >= this.winStart && a <= this.winEnd ? this.saveRead(a) : -1);
      const vdp = this.vdp;
      const info = { end: 0, remaining: 0 };
      this.sound.busDma = () => {
        const dma = vdp.busDma();
        if (!dma) return null;
        info.end = this.frameStartMclk + dma.end;
        info.remaining = dma.remaining;
        return info;
      };
    }
    this.cpu.onIrqAck = () => {
      this.vdp.irqAck();
      // Accepted inside an instruction that lowered the mask: timed from that instruction's start.
      // The E clock's phase is the CPU's own clock count (timing.ts §1); the CPU adds the base 44 itself.
      const at = this.cpu.midInstruction ? this.busNow + this.frameStartMclk : this.clock();
      this.cpu.cycles += interruptAckClocks(Math.floor(at / MCLK_PER_CPU_CYCLE)) / MCLK_PER_CPU_CYCLE - INT_ACK_BASE_68K;
    };
    this.cpu.reset();
    const boot = options.bootOffsetMclk ?? BOOT_OFFSET_MCLK;
    this.frameStartMclk = -boot;
    if (this.sound) {
      this.sound.frameStart = -boot;
      this.sound.setSampleGrid(-boot);
    }
    this.refresh = options.refresh ?? true;
  }

  private execFlags: Uint8Array | null = null;
  private readonly execHooks = new Map<number, (machine: Genesis) => void>();

  /**
   * Calls `fn` each time the CPU is about to execute the instruction at ROM address `pc`
   * (registers and memory are as that instruction will see them). The callback must only look.
   */
  onExec(pc: number, fn: (machine: Genesis) => void): void {
    if (!this.execFlags) this.execFlags = new Uint8Array(this.rom.length >> 1);
    this.execFlags[pc >> 1] = 1;
    this.execHooks.set(pc, fn);
  }

  private readonly patches = new Map<string, RomPatch>();
  private romCopied = false;

  hasPatch(id: string): boolean {
    return this.patches.has(id);
  }

  /** The ids of the patches that are on. Patches are not part of saved states: a state loads into the ROM as it is. */
  patchIds(): string[] {
    return [...this.patches.keys()];
  }

  /**
   * Puts a patch on the machine's copy of the ROM (the first patch makes the copy). Only if every
   * place holds the bytes the patch expects, no patch that is on changes the same bytes, and the
   * processor is not inside the bytes or about to return into them (then "busy": call again
   * after the next frame). Call between frames.
   */
  applyPatch(patch: RomPatch): PatchResult {
    if (!patchValid(patch, this.rom.length)) return "invalid";
    if (this.patches.has(patch.id)) return "already";
    for (const other of this.patches.values()) if (patchesOverlap(patch, other)) return "overlap";
    if (!patchFits(this.rom, patch)) return "mismatch";
    if (this.insidePatch(patch)) return "busy";
    if (!this.romCopied) {
      this.rom = this.rom.slice();
      this.romCopied = true;
      if (this.sound) this.sound.useRom(this.rom);
    }
    writePatch(this.rom, patch, true);
    this.patches.set(patch.id, patch);
    return "done";
  }

  /** Takes a patch off: its places get back exactly the bytes they held before. "busy" as for `applyPatch`. */
  removePatch(id: string): PatchResult {
    const patch = this.patches.get(id);
    if (!patch) return "already";
    if (this.insidePatch(patch)) return "busy";
    writePatch(this.rom, patch, false);
    this.patches.delete(id);
    return "done";
  }

  /**
   * True when changing the patch's bytes now could tear an instruction: the next instruction is
   * in them, or a long word near the top of either stack points into them (a return address of
   * a subroutine or an interrupt that is still running). A word that only looks like such an
   * address makes it wait one more frame, never more harm.
   */
  private insidePatch(patch: RomPatch): boolean {
    if (patchCovers(patch, this.cpu.pc & 0xffffff)) return true;
    for (const sp of [this.cpu.r[15], this.cpu.otherSp]) {
      const top = sp & 0xffffff;
      if (top < 0xe00000) continue;
      for (let i = 0; i < PATCH_STACK_LOOK; i += 2) {
        const a = top + i;
        const at = (n: number) => this.ram[(a + n) & 0xffff];
        const long = ((at(0) << 24) | (at(1) << 16) | (at(2) << 8) | at(3)) & 0xffffff;
        if (patchCovers(patch, long)) return true;
      }
    }
    return false;
  }

  /** Copies everything needed to continue from this exact point later. Take it between frames. */
  snapshot(): MachineState {
    const state: MachineState = {
      cpu: this.cpu.snapshot(),
      vdp: this.vdp.snapshot(),
      ram: this.ram.slice(),
      zram: this.zram.slice(),
      io: this.io.snapshot(),
      battery: this.battery ? this.battery.slice() : null,
      pads: this.pads.map((p) => p.snapshot()),
      z80: { requested: this.z80Bus.requested, reset: this.z80Bus.reset },
      clockAdjust: this.clockAdjust,
      frameStartMclk: this.frameStartMclk,
      busNow: this.busNow,
      frame: this.frame,
    };
    if (this.saveSwitch) state.saveSwitch = this.saveSwitchBits;
    if (this.sound) state.sound = this.sound.snapshot();
    if (this.eeprom) state.eeprom = this.eeprom.snapshot();
    return state;
  }

  /** Puts the machine back to a snapshot taken from the same ROM. */
  restore(state: MachineState): void {
    this.cpu.restore(state.cpu);
    this.vdp.restore(state.vdp);
    this.ram.set(state.ram);
    this.zram.set(state.zram);
    this.io.restore(state.io);
    if (this.battery && state.battery && state.battery.length === this.battery.length) this.battery.set(state.battery);
    state.pads.forEach((p, i) => {
      this.pads[i].restore(p);
    });
    const z = state.z80 ?? { requested: ((state.zstate ?? 0) & 2) !== 0, reset: ((state.zstate ?? 0) & 1) === 0 };
    this.setZ80Bus(z.requested, z.reset);
    this.clockAdjust = state.clockAdjust;
    this.frameStartMclk = state.frameStartMclk;
    this.busNow = state.busNow;
    this.frame = state.frame;
    if (this.saveSwitch) this.setSaveSwitch((state.saveSwitch ?? 0) & 3);
    if (this.eeprom && state.eeprom) this.eeprom.restore(state.eeprom);
    if (this.sound) {
      if (state.sound) this.sound.restore(state.sound);
      else this.sound.powerOn(this.clock(), !this.z80Bus.reset, this.z80Bus.requested);
    }
  }

  /** Sets the buttons held on a port (0 or 1) from now on. */
  setButtons(port: number, mask: number): void {
    this.pads[port].buttons = mask;
  }

  /**
   * Runs one video frame: 262 scanlines on NTSC, 313 on PAL, with the vertical interrupt
   * raised on the first blanking line (224, or 240 when a PAL game has asked for it).
   * `onStep`, if given, is called before every instruction (for tracing).
   */
  runFrame(onStep?: (cpu: M68k) => void): void {
    const sound = this.sound;
    if (sound) sound.frameStart = this.frameStartMclk;
    // A frame starts where the picture ends (the vertical interrupt), then the rest of vertical
    // blanking, then the picture lines.
    const active = this.vdp.beginFrame();
    const lines = this.vdp.linesPerFrame;
    for (let slot = 0; slot < lines; slot++) {
      const line = (slot + active) % lines;
      this.vdp.startLine(line, slot * MCLK_PER_LINE);
      const lineStart = this.frameStartMclk + slot * MCLK_PER_LINE;
      if (line === active) {
        this.runTo(lineStart + this.vdp.vintOffset(), onStep);
        this.vdp.raiseVint();
        // The video chip interrupts the Z80 at the same moment, until the end of this scanline.
        if (sound) {
          sound.syncTo(lineStart + this.vdp.vintOffset());
          this.chargeStolen(false);
          sound.setInterrupt(true);
        }
      }
      this.runTo(lineStart + MCLK_PER_LINE, onStep);
      // The Z80 runs each scanline after the 68000 has run it.
      if (sound) {
        sound.syncTo(lineStart + MCLK_PER_LINE);
        this.chargeStolen(false);
        if (line === active) sound.setInterrupt(false);
      }
    }
    this.frameStartMclk += lines * MCLK_PER_LINE;
    this.frame++;
  }

  private clock(): number {
    return this.cpu.cycles * MCLK_PER_CPU_CYCLE + this.clockAdjust;
  }

  /**
   * Takes off the 68000 the time the Z80's bus accesses cost it since the last call (sound.ts).
   * `inInstruction`: the Z80 was brought up to date by a register write of the instruction now
   * executing, whose own time is still to be added on top.
   */
  private chargeStolen(inInstruction: boolean): void {
    const sound = this.sound!;
    const stolen = sound.stolenMclk;
    if (stolen === 0) return;
    sound.stolenMclk = 0;
    const cycles = stolen / MCLK_PER_CPU_CYCLE;
    this.cpu.cycles += cycles;
    if (inInstruction) {
      this.waited += cycles;
      this.busNow += stolen;
    }
  }

  private runTo(mclk: number, onStep?: (cpu: M68k) => void): void {
    const cpu = this.cpu;
    if (cpu.fastDecode && !onStep && this.cpuSpeed === 1) {
      this.runToDecoded(mclk);
      return;
    }
    while (this.clock() < mclk && !cpu.halted) {
      if (cpu.stopped && cpu.irqLevel <= cpu.imask) {
        cpu.cycles = Math.ceil((mclk - this.clockAdjust) / MCLK_PER_CPU_CYCLE);
        break;
      }
      cpu.checkInterrupt();
      if (cpu.stopped) continue;
      this.busNow = this.clock() - this.frameStartMclk;
      if (onStep) onStep(cpu);
      if (this.execFlags !== null) {
        const at = cpu.pc >>> 1;
        if (at < this.execFlags.length && this.execFlags[at] !== 0) {
          const hook = this.execHooks.get(cpu.pc);
          if (hook) hook(this);
        }
      }
      const from = this.clock();
      this.vdpWritten = false;
      if (this.cpuSpeed === 1) cpu.step();
      else this.fastStep();
      // The refresh stall over the instruction's time (timing.ts §4). A VDP port write takes none.
      // The whole instruction counts as bus time or none, internal cycles included: a choice, with no public source either way.
      if (this.refresh) cpu.cycles += refreshStall(from, this.clock(), !this.vdpWritten) / MCLK_PER_CPU_CYCLE;
    }
  }

  /** Optimized normal-speed dispatch. No instructions are batched across timings:
   * refresh, IRQ, bus waits and execution hooks remain at their usual boundaries.
   * Tracing and CPU-overclock settings always use the general path. */
  private runToDecoded(mclk: number): void {
    const cpu = this.cpu;
    for (;;) {
      let from = cpu.cycles * MCLK_PER_CPU_CYCLE + this.clockAdjust;
      if (!(from < mclk) || cpu.halted) return;
      if (cpu.stopped && cpu.irqLevel <= cpu.imask) {
        cpu.cycles = Math.ceil((mclk - this.clockAdjust) / MCLK_PER_CPU_CYCLE);
        return;
      }
      if (cpu.irqLevel > cpu.imask && !cpu.irqInhibit) {
        cpu.checkInterrupt();
        from = cpu.cycles * MCLK_PER_CPU_CYCLE + this.clockAdjust;
      }
      if (cpu.stopped) continue;
      this.busNow = from - this.frameStartMclk;
      if (this.execFlags !== null) {
        const at = cpu.pc >>> 1;
        if (at < this.execFlags.length && this.execFlags[at] !== 0) {
          const hook = this.execHooks.get(cpu.pc);
          if (hook) {
            hook(this);
            from = cpu.cycles * MCLK_PER_CPU_CYCLE + this.clockAdjust;
          }
        }
      }
      this.vdpWritten = false;
      cpu.step();
      if (this.refresh) {
        const to = cpu.cycles * MCLK_PER_CPU_CYCLE + this.clockAdjust;
        cpu.cycles += refreshStall(from, to, !this.vdpWritten) / MCLK_PER_CPU_CYCLE;
      }
    }
  }

  /** One instruction with its own time divided by `cpuSpeed` (see there). */
  private fastStep(): void {
    const cpu = this.cpu;
    const before = cpu.cycles;
    this.waited = 0;
    cpu.step();
    const own = cpu.cycles - before - this.waited;
    if (own <= 0) return;
    const saved = own * (1 - 1 / this.cpuSpeed) + this.speedCarry;
    const whole = Math.floor(saved);
    this.speedCarry = saved - whole;
    cpu.cycles -= whole;
  }

  dmaRead16(addr: number): number {
    return this.read16(addr & 0xffffff);
  }
  cpuMclk(): number {
    return this.busNow;
  }
  setCpuMclk(mclk: number): void {
    // Between instructions (a DMA continuing at the start of a scanline) the CPU's clock is
    // simply set; inside one, the instruction's own time is still to be added on top.
    if (!this.cpu.midInstruction) this.busNow = this.clock() - this.frameStartMclk;
    const delta = mclk - this.busNow;
    const whole = Math.floor(delta / MCLK_PER_CPU_CYCLE);
    this.cpu.cycles += whole;
    this.waited += whole;
    this.clockAdjust += delta - whole * MCLK_PER_CPU_CYCLE;
    this.busNow = mclk;
  }
  setIrq(level: number, delayed: boolean): void {
    // A level enabled by a VDP register write lets one more instruction run first (timing.ts §2).
    if (delayed && level > this.cpu.irqLevel && interruptDelayAfterEnable("vdp-register") > 0) this.cpu.irqInhibit = true;
    this.cpu.irqLevel = level;
  }
  busDmaChunk(end: number, finished: boolean): void {
    if (this.sound) this.sound.dmaProgress(this.frameStartMclk + end, finished);
  }

  /**
   * Cycle cost of the instruction now executing, found by running it once on a scratch CPU
   * that sees the ROM and work RAM (words) and zero elsewhere, and remembered per opcode. Only
   * used for instructions that read the video status word, whose cost does not depend on data.
   * MOVEM's cost also depends on its register mask, which the opcode lacks, so for MOVEM it is approximate.
   */
  private instructionCost(): number {
    const opcode = this.cpu.opcode;
    let cost = this.costCache.get(opcode);
    if (cost === undefined) {
      const ram = this.ram;
      const probe = new M68k({
        read8: () => 0,
        // The instruction's own words come from the ROM or from work RAM (code copied there).
        read16: (a) => (a >= 0xe00000 ? (ram[a & 0xffff] << 8) | ram[(a + 1) & 0xffff] : a < 0x400000 ? this.romWord(a) : 0),
        write8: () => {},
        write16: () => {},
      });
      probe.r.set(this.cpu.r);
      probe.pc = this.cpu.opcodePc;
      probe.step();
      cost = probe.cycles;
      this.costCache.set(opcode, cost);
    }
    return cost;
  }
  private readonly costCache = new Map<number, number>();

  /** One extra CPU cycle for an access to the Z80's side of the bus. */
  private zLatency(): void {
    this.cpu.cycles += 1;
    this.waited += 1;
    this.busNow += MCLK_PER_CPU_CYCLE;
  }
  openBus(): number {
    return this.romWord(this.cpu.pc & 0xffffff);
  }
  count(key: string): void {
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
  }

  private romWord(a: number): number {
    if (this.romMask >= 0) a &= this.romMask;
    else if (a >= this.rom.length) return 0xffff;
    return (this.rom[a] << 8) | this.rom[a + 1];
  }

  read16(a: number): number {
    if (a < 0x400000) {
      if (this.eeprom && a >= 0x200000) return this.eeprom.output();
      if (a + 1 >= this.winStart && a <= this.winEnd) return (this.saveRead(a) << 8) | this.saveRead(a + 1);
      return this.romWord(a);
    }
    if (a >= 0xe00000) {
      a &= 0xffff;
      return (this.ram[a] << 8) | this.ram[(a + 1) & 0xffff];
    }
    const page = a >> 16;
    if (page >= 0xc0 && page <= 0xdf) return this.vdpRead16(a);
    if (page === 0xa0) return (this.zRead(a) << 8) | this.zRead(a);
    if (page === 0xa1) {
      if ((a & 0xffe0) === 0) {
        const v = this.ioRead((a >> 1) & 15);
        return (v << 8) | v;
      }
      if ((a & 0xff00) === 0x1100) {
        this.count("z80: bus-grant bit polled");
        return readZ80BusReqWord(this.z80Bus, this.openBus());
      }
    }
    this.count(`unmapped read16 $${a.toString(16)}`);
    return this.openBus();
  }

  read8(a: number): number {
    if (a < 0x400000) {
      // The half of the word read16 gives (the cartridge has no A0 line).
      if (this.eeprom && a >= 0x200000) return a & 1 ? this.eeprom.output() & 0xff : this.eeprom.output() >> 8;
      // The cartridge has no A0 line: a byte read selects the same word as read16 does.
      if ((a | 1) >= this.winStart && (a & ~1) <= this.winEnd) return this.saveRead(a);
      if (this.romMask >= 0) return this.rom[a & this.romMask];
      return a < this.rom.length ? this.rom[a] : 0xff;
    }
    if (a >= 0xe00000) return this.ram[a & 0xffff];
    const page = a >> 16;
    if (page >= 0xc0 && page <= 0xdf) {
      const w = this.vdpRead16(a & ~1);
      return a & 1 ? w & 0xff : w >> 8;
    }
    if (page === 0xa0) return this.zRead(a);
    if (page === 0xa1) {
      if ((a & 0xffe0) === 0) return this.ioRead((a >> 1) & 15);
      if ((a & 0xff01) === 0x1100) {
        this.count("z80: bus-grant bit polled");
        return readZ80BusReqByte(this.z80Bus, this.openBus() >> 8);
      }
    }
    this.count(`unmapped read8 $${a.toString(16)}`);
    const w = this.openBus();
    return a & 1 ? w & 0xff : w >> 8;
  }

  write16(a: number, v: number): void {
    if (a >= 0xe00000) {
      a &= 0xffff;
      this.ram[a] = v >> 8;
      this.ram[(a + 1) & 0xffff] = v & 0xff;
      return;
    }
    const page = a >> 16;
    if (page >= 0xc0 && page <= 0xdf) {
      this.vdpWrite16(a, v);
      return;
    }
    if (page === 0xa0) {
      this.zWrite(a, v >> 8);
      return;
    }
    if (page === 0xa1) {
      if ((a & 0xffe0) === 0) {
        this.io.write((a >> 1) & 15, v & 0xff);
        return;
      }
      if ((a & 0xff00) === 0x1100) {
        this.zBusReq((v >> 8) & 1);
        return;
      }
      if ((a & 0xff00) === 0x1200) {
        this.zReset((v >> 8) & 1);
        return;
      }
      if ((a & 0xff00) === 0x4000) {
        this.count("licence register written");
        return;
      }
      if (this.saveSwitch && (a & 0xff00) === 0x3000 && this.cartRegisterWrite(a | 1, v & 0xff)) return;
    }
    if (a < 0x400000) {
      if (this.eeprom && a >= 0x200000) {
        if (this.eeprom.shift(v & 0xff)) this.batteryDirty = true;
        return;
      }
      if (a + 1 >= this.winStart && a <= this.winEnd) {
        this.saveWrite(a, v >> 8);
        this.saveWrite(a + 1, v & 0xff);
      } else this.noteCartWrite(a);
      return;
    }
    this.count(`unmapped write16 $${a.toString(16)}`);
  }

  write8(a: number, v: number): void {
    if (a >= 0xe00000) {
      this.ram[a & 0xffff] = v;
      return;
    }
    const page = a >> 16;
    if (page >= 0xc0 && page <= 0xdf) {
      if ((a & 0x1f) >= 0x10) {
        this.psgWrite(v);
        return;
      }
      this.vdpWrite16(a & ~1, (v << 8) | v);
      return;
    }
    if (page === 0xa0) {
      this.zWrite(a, v);
      return;
    }
    if (page === 0xa1) {
      if ((a & 0xffe0) === 0) {
        if (a & 1) this.io.write((a >> 1) & 15, v);
        return;
      }
      if ((a & 0xff01) === 0x1100) {
        this.zBusReq(v & 1);
        return;
      }
      if ((a & 0xff01) === 0x1200) {
        this.zReset(v & 1);
        return;
      }
      if ((a & 0xff00) === 0x4000) {
        this.count("licence register written");
        return;
      }
      if (this.saveSwitch && (a & 0xff00) === 0x3000 && this.cartRegisterWrite(a, v)) return;
    }
    if (a < 0x400000) {
      if (this.eeprom && a >= 0x200000) {
        if (a & 1 && this.eeprom.shift(v)) this.batteryDirty = true;
        return;
      }
      if ((a | 1) >= this.winStart && (a & ~1) <= this.winEnd) this.saveWrite(a, v);
      else this.noteCartWrite(a);
      return;
    }
    this.count(`unmapped write8 $${a.toString(16)}`);
  }

  /**
   * One byte of the save memory's address range. A byte the chip is not wired to (the even
   * bytes of an odd-lane chip, or the other way round) reads $FF.
   */
  private saveRead(a: number): number {
    if (a < this.saveStart || a > this.saveEnd) return 0xff;
    if (this.saveLane !== 0 && (a & 1) !== (this.saveLane & 1)) return 0xff;
    this.batteryReads++;
    return this.battery![this.saveLane === 0 ? a - this.saveStart : (a - this.saveStart) >> 1];
  }

  private saveWrite(a: number, v: number): void {
    if (a < this.saveStart || a > this.saveEnd) return;
    if (this.saveLane !== 0 && (a & 1) !== (this.saveLane & 1)) return;
    if (this.saveSwitchBits & 2) {
      this.count("save memory: write while protected by the switch (dropped)");
      return;
    }
    this.batteryWrites++;
    this.battery![this.saveLane === 0 ? a - this.saveStart : (a - this.saveStart) >> 1] = v;
    this.batteryDirty = true;
  }

  /**
   * A write to the cartridge's own registers at $A130xx, on a cartridge with the save-memory
   * switch (iochip.ts decides which address that is; a word write reaches its odd byte). Sets
   * the switch from the low two bits of the byte. Returns false for any other address, which the
   * caller then counts as unmodelled.
   */
  private cartRegisterWrite(a: number, v: number): boolean {
    if (!isSaveMemorySwitch(a)) return false;
    this.count("cartridge: save-memory switch written");
    this.setSaveSwitch(v & 3);
    return true;
  }

  /** Sets the switch's two bits: bit 0 save memory in place of the ROM, bit 1 write protection. */
  private setSaveSwitch(bits: number): void {
    this.saveSwitchBits = bits;
    if (bits & 1) {
      this.winStart = this.saveStart & ~0xffff;
      this.winEnd = this.saveEnd | 0xffff;
    } else {
      this.winStart = 0x7fffffff;
      this.winEnd = -1;
    }
  }

  private noteCartWrite(a: number): void {
    this.count("cartridge area written (no save memory there, ignored)");
    if (this.cartWriteLow > a) this.cartWriteLow = a;
    if (this.cartWriteHigh < a) this.cartWriteHigh = a;
  }

  private vdpRead16(a: number): number {
    switch (a & 0x1c) {
      case 0x00:
        return this.vdp.readData();
      case 0x04:
        this.count("vdp: status word read");
        // The read latches the status just before the instruction's last prefetch (timing.ts §7).
        this.vdp.statusReadDelay = statusReadOffset(this.instructionCost() * MCLK_PER_CPU_CYCLE);
        return this.vdp.readStatus();
      case 0x08:
      case 0x0c:
        this.count("vdp: beam position (HV counter) read");
        return this.vdp.readHV();
      default:
        this.count(`unmapped vdp read $${a.toString(16)}`);
        return this.openBus();
    }
  }

  private vdpWrite16(a: number, v: number): void {
    this.vdpWritten = true;
    switch (a & 0x1c) {
      case 0x00:
        this.vdp.writeData(v);
        return;
      case 0x04:
        this.vdp.writeControl(v);
        return;
      case 0x10:
      case 0x14:
        this.psgWrite(v & 0xff);
        return;
      default:
        this.count(`unmapped vdp write $${a.toString(16)}`);
    }
  }

  private ioRead(offset: number): number {
    if (offset >= 1 && offset <= 3) this.count(`pad: data port ${offset} read`);
    else if (offset === 0) this.count("version register read");
    return this.io.read(offset);
  }

  // ---------------------------------------------------------------- Z80 side
  // Without `sound` this is storage only. With it, each access first brings the sound board up
  // to the 68000's time, so the Z80 sees the two control lines and its RAM change in order.

  /** The 68000's time on the machine's clock, for the sound board. */
  private soundTime(): number {
    return this.frameStartMclk + this.busNow;
  }

  private psgWrite(v: number): void {
    this.vdpWritten = true; // the PSG port is one of the VDP's
    if (this.sound) {
      this.count("sound: PSG write");
      this.sound.psgWrite(this.soundTime(), v);
    } else {
      this.count("sound: PSG write (ignored)");
    }
  }

  private zBusReq(on: number): void {
    this.count("z80: bus request written");
    if (this.sound) {
      this.sound.setBusRequest(this.soundTime(), on !== 0);
      this.chargeStolen(true);
    }
    this.setZ80Bus(on !== 0, this.z80Bus.reset);
  }

  private setZ80Bus(requested: boolean, reset: boolean): void {
    this.z80Bus.requested = requested;
    this.z80Bus.reset = reset;
    this.z80Bus.granted = requested && !reset;
  }

  private zReset(released: number): void {
    this.count("z80: reset line written");
    if (this.sound) {
      this.sound.setReset(this.soundTime(), released !== 0);
      this.chargeStolen(true);
    }
    this.setZ80Bus(this.z80Bus.requested, released === 0);
  }

  private zRead(a: number): number {
    if (!z80BusGranted(this.z80Bus)) {
      this.count("z80: area read without owning the bus");
      return this.openBus() >> 8;
    }
    this.zLatency();
    const z = a & 0x7fff;
    if (z < 0x4000) {
      this.count("z80: RAM read back by the 68000");
      return this.zram[z & 0x1fff];
    }
    if (this.sound) {
      this.count(z < 0x6000 ? "sound: FM chip status read" : `z80: other read $${a.toString(16)}`);
      return this.sound.busRead(this.soundTime(), z);
    }
    if (z < 0x6000) {
      this.count("sound: FM chip status read (stub answers 0)");
      return 0;
    }
    this.count(`z80: other read $${a.toString(16)}`);
    return 0xff;
  }

  private zWrite(a: number, v: number): void {
    if (!z80BusGranted(this.z80Bus)) {
      this.count("z80: area written without owning the bus (dropped)");
      return;
    }
    this.zLatency();
    const z = a & 0x7fff;
    if (z < 0x4000) {
      this.count("z80: RAM written by the 68000");
      this.zram[z & 0x1fff] = v;
    } else if (this.sound) {
      this.count(z < 0x6000 ? "sound: FM chip write" : "z80: bank or other register write");
      this.sound.busWrite(this.soundTime(), z, v);
    } else if (z < 0x6000) {
      this.count("sound: FM chip write (ignored)");
    } else {
      this.count("z80: bank or other register write (ignored)");
    }
  }
}
