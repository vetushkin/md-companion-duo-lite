// The Genesis sound side: the Z80, its memory map, the FM chip and the tone chip, and the
// mixing of both chips into stereo samples at a rate the caller chooses. Pure.
//
// Z80 memory map:
//   $0000-$1FFF  8 KB of RAM, repeated up to $3FFF (the machine's own `zram` array)
//   $4000-$5FFF  FM chip, four ports repeated
//   $6000-$60FF  bank register: nine writes of bit 0, lowest bit first, choose which 32 KB of
//                the 68000's address space appears at $8000-$FFFF
//   $7F11        tone chip (also $7F13, $7F15, $7F17)
//   $8000-$FFFF  the chosen 32 KB: cartridge ROM is readable and everything else reads $FF;
//                writes reach the 68000's work RAM and nothing else (the Z80 can write that RAM
//                but not read it)
//
// Time is counted in master clocks, on the same clock as the machine. The Z80 runs at master
// clock / 15, the FM chip makes a sample every 1008 master clocks, the tone chip steps every
// 240. The board is told to catch up to a time (`syncTo`); the 68000 side does that before it
// touches anything here, so both processors see events in the right order.
//
// The two processors share the cartridge's bus. When the Z80 reaches through its bank window
// (or the video chip's window at $7F00) the 68000 is held off the bus for a moment and the Z80
// itself waits: 10 or 11 of the 68000's cycles are charged per access (depending on the Z80's
// clock phase), 3 Z80 cycles are added, and the Z80 waits while the video chip is copying from
// the 68000's memory (a bus DMA). A game whose sound program reads samples from the cartridge
// therefore slows the 68000 by an amount that depends on the music. The time lost is kept in
// `stolenMclk` for the machine to take off the 68000.
//
// FM chip timing:
// - the chip makes a sample (and steps its timers) every 1008 master clocks, counted from the
//   start of the first video frame; a sample counts as made once the chip is used at a time
//   past the sample's start (a status read on port 0, a write of a register's value, a reset);
// - choosing a register, and reads of the other three ports (which answer 0), do not use it;
// - video frames never restart the FM clock, even when a Z80 instruction runs past a frame end;
// - the busy flag after a write ends 32 of the chip's ticks of 42 master clocks after its next
//   tick, the ticks counted from the frame's start.
//
// Mixing: each output sample is the average of the chips' output over its span of time (a box
// filter, which is also what brings the chips' own rates down to the output rate), followed by
// a filter that removes the constant offset and the console's own output low-pass (below). The
// relative loudness of the two chips is a judgement, not a measurement: a tone channel at full
// level is half of an FM channel.
//
// Output low-pass: the first console's audio stage is a first-order low-pass (the MIDIbox wiki's
// "mbhp_genesis" rebuilds its "Mega Drive Model 1" filter as an inverting summing amplifier with
// a first-order low-pass), and recordings of Model 1 consoles VA1, VA3 and VA4 show the same
// 6 dB-per-octave roll-off (James-F's measurements, libretro forum thread "Genesis Plus GX, where
// is the audio lowpass filter?", posts 38 and 48). Without it the FM chip's harsh upper partials
// reach the output whole. No public source found gives the corner in Hz from the console's parts
// or a measurement, so 5 kHz is fitted to the spectrum of the reference emulator (Genesis Plus GX). It matched
// from 2 to 16 kHz within 1 dB in Desert Strike, Phantasy Star IV and Sonic 2.

import { Psg, PSG_MCLK_PER_TICK } from "./psg.ts";
import type { PsgState } from "./psg.ts";
import { Ym2612, YM_MCLK_PER_SAMPLE } from "./ym2612.ts";
import type { YmState } from "./ym2612.ts";
import { Z80 } from "./z80.ts";
import type { Z80Bus, Z80State } from "./z80.ts";

/** NTSC master clock, Hz. */
export const MASTER_CLOCK = 53693175;
/** PAL master clock, Hz. Sound-chip rates are counted in master clocks, so this sets the pitch. */
export const PAL_MASTER_CLOCK = 53203424;
/** Master clocks per Z80 clock. */
export const MCLK_PER_Z80_CYCLE = 15;
/** Master clocks the Z80 waits for each access to the 68000's bus (3 of its cycles). */
const BUS_WAIT_MCLK = 3 * MCLK_PER_Z80_CYCLE;
/** The FM chip's own clock: one tick per 42 master clocks. Its busy flag lasts 32 ticks from the next tick. */
const YM_TICK_MCLK = 42;
const YM_BUSY_TICKS = 32;
/** Master clocks per 68000 cycle: time lost by the 68000 is counted in whole cycles. */
const MCLK_PER_68K_CYCLE = 7;
const FM_GAIN = 1 / (6 * 8192);
const PSG_GAIN = 1 / 12;
/** Corner of the console's output low-pass, in Hz (see the top of this file). */
export const OUTPUT_LOW_PASS_HZ = 5000;
/** Samples kept for the caller when it does not drain (a power of two). */
const BUFFER = 1 << 15;

export interface SoundOptions {
  /** Output samples per second. Default 48000. */
  sampleRate?: number;
  /**
   * Master clocks per second of the console this board is in. Default: the NTSC clock.
   * A European console uses the PAL clock, so the same register values play at PAL pitch.
   */
  masterClock?: number;
  /**
   * Corner frequency of the gentle (6 dB per octave) low-pass on the output, in Hz: the filter
   * in the console's own output stage (see the top of this file). Default 5000; 0: none.
   */
  lowPassHz?: number;
  /**
   * Whether the Z80's use of the 68000's bus costs the 68000 time (see the top of this file).
   * Default true, as on the console. False makes the 68000 side run exactly as it does with no
   * sound at all.
   */
  busStealing?: boolean;
}

/** What the sound board needs to know of the video chip: a copy from the 68000's bus in progress. */
export interface BusDmaInfo {
  /** When the part of the copy done so far ends, on the machine's clock. */
  end: number;
  /** Units still to be copied after that. */
  remaining: number;
}

export interface SoundStats {
  /** Times the Z80's reset line was pulled (each one restarts its program from address 0). */
  z80Resets: number;
  /** Writes to the bank register, and bytes read through the bank window from the cartridge. */
  bankWrites: number;
  romReads: number;
  /** Bytes read through the bank window from anywhere that is not cartridge ROM. */
  otherBankReads: number;
  /** Instructions started with the program counter outside RAM: a sign the program ran away. */
  pcOutsideRam: number;
  /** Times the Z80 executed HALT, and T-states it spent halted. */
  halts: number;
  haltedCycles: number;
  /** Stereo samples produced so far. */
  samples: number;
  /** Times the Z80 reached onto the 68000's bus, and master clocks the 68000 lost to it. */
  busAccesses: number;
  busStolenMclk: number;
}

export interface SoundState {
  z80: Z80State;
  ym: YmState;
  psg: PsgState;
  bank: number;
  resetReleased: boolean;
  busRequested: boolean;
  /** now, zClock, nextYm, nextPsg, nextOut, (unused), accL, accR, dcInL, dcInR, dcOutL, dcOutR, lpL, lpR */
  timing: number[];
  /** True while the Z80 stands still until a copy from the 68000's bus is over. */
  dmaWait?: boolean;
}

import type { Raster } from "./raster.ts";

export class SoundBoard implements Z80Bus {
  readonly z80: Z80;
  readonly ym: Ym2612;
  readonly psg = new Psg();
  readonly sampleRate: number;
  readonly stats: SoundStats = {
    z80Resets: 0,
    bankWrites: 0,
    romReads: 0,
    otherBankReads: 0,
    pcOutsideRam: 0,
    halts: 0,
    haltedCycles: 0,
    samples: 0,
    busAccesses: 0,
    busStolenMclk: 0,
  };
  /**
   * The machine's clock at the start of the video frame now running; the machine sets it. The
   * Z80's bus-access phase and FM busy ticks are counted from there.
   */
  frameStart = 0;
  /** Master clocks the 68000 has lost to the Z80's bus accesses and not yet been charged; the machine takes it. */
  stolenMclk = 0;
  /** The 68000's 64 KB of work RAM, which the Z80 can write through its bank window. The machine sets it. */
  workRam: Uint8Array | null = null;
  /** Asked at each bus access: is the video chip copying from the 68000's bus? The machine sets it. */
  busDma: (() => BusDmaInfo | null) | null = null;
  /** Loudness of each chip in the mix (1 = the default balance). */
  fmLevel = 1;
  psgLevel = 1;

  private readonly zram: Uint8Array;
  /**
   * For a cartridge that can put something else in place of part of its ROM (save memory behind
   * a switch): asked for each byte the Z80 reads from the cartridge; -1 means "the ROM". The
   * machine sets it.
   */
  cartOverlay: ((address: number) => number) | null = null;
  private rom: Uint8Array;
  private readonly romMask: number;
  /** The nine bits of the bank register. */
  private bank = 0;
  private resetReleased = false;
  private busRequested = false;
  private readonly busStealing: boolean;
  /** The Z80 stands still until the video chip's copy from the 68000's bus is over. */
  private dmaWait = false;
  // The instruction now executing: where the Z80's clock stood when it began, the address it
  // began at, and, once it has touched anything outside RAM, its bus-access clock (-1 until then)
  // and base cycles counted before its body runs.
  private stepStart = 0;
  private stepPc = 0;
  private stepClock = -1;
  private stepBase = 0;
  /** Cycles each instruction has before its body runs, found by trying it once (see baseCycles). */
  private readonly baseCache = new Map<number, number>();
  private scratch: Z80 | null = null;
  private readonly scratchBytes = new Uint8Array(4);

  /** The chips have been advanced to this time. */
  private now = 0;
  /** The Z80 has executed up to this time (it overshoots by part of an instruction). */
  private zClock = 0;
  private nextYm = 0;
  private gridOrigin = 0;
  private nextPsg = 0;
  private nextOut = 0;
  private readonly period: number;
  private accL = 0;
  private accR = 0;
  private dcInL = 0;
  private dcInR = 0;
  private dcOutL = 0;
  private dcOutR = 0;
  /** Low-pass: how far each sample moves towards the input (1 = no filter), and its memory. */
  private lpMix = 1;
  private lpL = 0;
  private lpR = 0;

  private readonly bufL = new Float32Array(BUFFER);
  private readonly bufR = new Float32Array(BUFFER);
  private bufRead = 0;
  private bufCount = 0;

  /**
   * `zram` is the Z80's 8 KB of RAM (shared with the machine, which lets the 68000 write it);
   * `rom` is the cartridge, for the bank window. `startMclk` is the machine's clock now.
   */
  constructor(zram: Uint8Array, rom: Uint8Array, options: SoundOptions = {}, startMclk = 0, raster: Raster | null = null) {
    this.ym = new Ym2612(raster);
    this.zram = zram;
    this.rom = rom;
    this.romMask = (rom.length & (rom.length - 1)) === 0 ? rom.length - 1 : -1;
    this.sampleRate = options.sampleRate ?? 48000;
    this.period = (options.masterClock ?? MASTER_CLOCK) / this.sampleRate;
    this.setLowPass(options.lowPassHz ?? OUTPUT_LOW_PASS_HZ);
    this.busStealing = options.busStealing ?? true;
    this.z80 = new Z80(this);
    this.powerOn(startMclk, false, false);
  }

  /** The machine has made its own copy of the ROM (a patch, genesis.ts `applyPatch`): read that one from now on. Same size. */
  useRom(rom: Uint8Array): void {
    this.rom = rom;
  }

  /**
   * Everything back to its power-on state, with the clock set to `mclk` and the two control
   * lines as given. Also used when a saved state without sound data is loaded: the Z80 then
   * restarts its program, which is in RAM, from address 0.
   */
  powerOn(mclk: number, resetReleased: boolean, busRequested: boolean): void {
    this.z80.reset();
    this.z80.irqLine = false;
    this.z80.cycles = 0;
    this.ym.reset();
    this.psg.reset();
    this.bank = 0;
    this.resetReleased = resetReleased;
    this.busRequested = busRequested;
    this.now = mclk;
    this.zClock = mclk;
    this.nextYm = mclk + YM_MCLK_PER_SAMPLE;
    this.setSampleGrid(this.gridOrigin);
    this.nextPsg = mclk + PSG_MCLK_PER_TICK;
    this.nextOut = mclk + this.period;
    this.dmaWait = false;
    this.stolenMclk = 0;
    this.stepClock = -1;
    this.accL = this.accR = 0;
    this.dcInL = this.dcInR = this.dcOutL = this.dcOutR = 0;
    this.lpL = this.lpR = 0;
    this.bufRead = this.bufCount = 0;
  }

  /**
   * Places the FM chip's samples in time: one sample every 1008 master clocks counted from
   * `origin` (the start of the first video frame). When anything touches the chip, the sample
   * already under way counts as made one master clock after it began.
   */
  setSampleGrid(origin: number): void {
    this.gridOrigin = origin;
    const first = origin + 1;
    this.nextYm = first + Math.max(0, Math.ceil((this.now - first) / YM_MCLK_PER_SAMPLE)) * YM_MCLK_PER_SAMPLE;
    if (this.nextYm <= this.now) this.nextYm += YM_MCLK_PER_SAMPLE;
  }

  /** Sets the output low-pass's corner frequency in Hz; 0 switches it off. */
  setLowPass(hz: number): void {
    this.lpMix = hz > 0 ? 1 - Math.exp((-2 * Math.PI * hz) / this.sampleRate) : 1;
  }

  /** The Z80's own clock on the machine's clock: it has executed up to here (for tools and tests). */
  get z80Time(): number {
    return this.zClock;
  }

  /** True while the Z80 is executing: out of reset, not stopped by a bus request, not waiting for a bus DMA. */
  get running(): boolean {
    return this.resetReleased && !this.busRequested && !this.dmaWait;
  }

  /** The Z80's clock is kept on its own grid of 15 master clocks, counted from the frame's start. */
  private alignClock(mclk: number): void {
    const rel = mclk - this.frameStart;
    this.zClock = this.frameStart + Math.ceil(rel / MCLK_PER_Z80_CYCLE) * MCLK_PER_Z80_CYCLE;
  }

  /**
   * The video chip's interrupt line to the Z80. The machine raises it at the vertical interrupt
   * and lowers it at the end of that scanline, each time after bringing the board up to date.
   */
  setInterrupt(on: boolean): void {
    this.z80.irqLine = on;
  }

  /**
   * The video chip has done another part of a copy from the 68000's bus, ending at `end`; a Z80
   * that was waiting for the bus is moved to that time, and goes on once the copy is `finished`.
   */
  dmaProgress(end: number, finished: boolean): void {
    if (!this.dmaWait) return;
    this.zClock = end;
    if (finished) this.dmaWait = false;
  }

  /** The 68000's reset register: while not released the Z80 and the FM chip are held in reset. */
  setReset(mclk: number, released: boolean): void {
    // Bring the Z80 up to date only when it was running and is now stopped.
    if (!released && this.resetReleased && !this.busRequested) this.syncTo(mclk);
    else this.chipsTo(mclk);
    if (!released) {
      // Into reset (or held there): the FM chip is reset at once; the Z80's registers are cleared on the way out.
      if (this.resetReleased) this.stats.z80Resets++;
      this.chipsTo(mclk);
      this.ym.reset();
    } else if (!this.resetReleased) {
      // Out of reset: the program starts from address 0, at the 68000's time if nothing else holds it.
      this.z80.reset();
      this.chipsTo(mclk);
      this.ym.reset();
      if (!this.busRequested) this.alignClock(mclk);
    }
    this.resetReleased = released;
  }

  /** The 68000's bus-request register: the Z80 stands still while the bus is requested. */
  setBusRequest(mclk: number, requested: boolean): void {
    if (requested && !this.busRequested && this.resetReleased) this.syncTo(mclk);
    else this.chipsTo(mclk);
    // Let go of: the Z80 carries on from the 68000's time.
    if (!requested && this.busRequested && this.resetReleased) this.alignClock(mclk);
    this.busRequested = requested;
  }

  /** A 68000 read of $A04000-$A0FFFF (the caller keeps RAM for itself): `addr` is the Z80 address. */
  busRead(mclk: number, addr: number): number {
    return this.mapRead(addr & 0xffff, mclk);
  }

  /** A 68000 write to $A04000-$A0FFFF. */
  busWrite(mclk: number, addr: number, value: number): void {
    this.mapWrite(addr & 0xffff, value & 0xff, mclk);
  }

  /** A 68000 write to the tone chip's own port, $C00011. (The chips are brought up to date; the Z80 is not run for it.) */
  psgWrite(mclk: number, value: number): void {
    this.chipsTo(mclk);
    this.psg.write(value & 0xff);
  }

  /** Samples waiting to be drained. */
  get available(): number {
    return this.bufCount;
  }

  /**
   * Moves waiting samples (-1 to 1) into `left` and `right`, oldest first, and returns how
   * many. If nobody drains, the oldest samples beyond about two thirds of a second are lost.
   */
  drain(left: Float32Array, right: Float32Array): number {
    const n = Math.min(this.bufCount, left.length, right.length);
    let at = this.bufRead;
    for (let i = 0; i < n; i++) {
      left[i] = this.bufL[at];
      right[i] = this.bufR[at];
      at = (at + 1) & (BUFFER - 1);
    }
    this.bufRead = at;
    this.bufCount -= n;
    return n;
  }

  read(addr: number): number {
    if (addr < 0x4000) return this.zram[addr & 0x1fff];
    return this.mapRead(addr, this.accessClock(addr));
  }

  write(addr: number, value: number): void {
    if (addr < 0x4000) this.zram[addr & 0x1fff] = value;
    else this.mapWrite(addr, value, this.accessClock(addr));
  }

  /**
   * The Z80's clock at an access outside its RAM: the instruction's start plus the cycles the
   * instruction has before its body runs. An access to the 68000's bus ($7F00 and up) also costs
   * both processors time (see the top of this file).
   */
  private accessClock(addr: number): number {
    if (this.stepClock < 0) {
      this.stepBase = this.baseCycles(this.stepPc);
      this.stepClock = this.stepStart + this.stepBase * MCLK_PER_Z80_CYCLE;
    }
    if (addr >= 0x7f00) {
      const dma = this.busDma ? this.busDma() : null;
      if (dma && this.stepClock < dma.end) {
        this.stepClock = dma.end;
        if (dma.remaining) this.dmaWait = true;
      }
      this.stats.busAccesses++;
      if (this.busStealing) {
        const phase = (this.stepClock - this.frameStart) % MCLK_PER_68K_CYCLE;
        const lost = Math.floor((phase + 72) / MCLK_PER_68K_CYCLE) * MCLK_PER_68K_CYCLE;
        this.stolenMclk += lost;
        this.stats.busStolenMclk += lost;
      }
      const at = this.stepClock;
      this.stepClock += BUS_WAIT_MCLK;
      return at;
    }
    return this.stepClock;
  }

  /**
   * The cycles the instruction at `pc` counts before its body runs: all of them, except the
   * extra ones of a block instruction that repeats. Found by executing the same bytes once on a
   * spare Z80 set up so that nothing repeats, and remembered.
   */
  private baseCycles(pc: number): number {
    const b = this.scratchBytes;
    for (let i = 0; i < 4; i++) b[i] = this.zram[(pc + i) & 0x1fff];
    const key = ((b[0] << 24) | (b[1] << 16) | (b[3] << 8) | 1) >>> 0;
    let base = this.baseCache.get(key);
    if (base === undefined) {
      if (!this.scratch) {
        const bytes = b;
        this.scratch = new Z80({ read: (a) => (a < 4 ? bytes[a] : 0), write: () => {}, portIn: () => 0xff, portOut: () => {} });
      }
      const z = this.scratch;
      z.reset();
      z.b = 0;
      z.c = 1; // a block instruction then ends after one step
      base = z.step();
      this.baseCache.set(key, base);
    }
    return base;
  }

  /** The Genesis has nothing on the Z80's ports. */
  portIn(_port: number): number {
    return 0xff;
  }
  portOut(_port: number, _value: number): void {}

  private mapRead(addr: number, time: number): number {
    if (addr < 0x4000) return this.zram[addr & 0x1fff];
    if (addr < 0x6000) {
      // Only the first of the chip's four ports answers with the status (discrete YM2612); the
      // others read 0 and nothing is brought up to date for them.
      if ((addr & 3) !== 0) return 0;
      this.chipsTo(time);
      return this.ym.read(0, time);
    }
    if (addr >= 0x8000) {
      let a = (this.bank << 15) | (addr & 0x7fff);
      if (a < 0x400000) {
        this.stats.romReads++;
        if (this.cartOverlay !== null) {
          const over = this.cartOverlay(a);
          if (over >= 0) return over;
        }
        if (this.romMask >= 0) a &= this.romMask;
        return a < this.rom.length ? this.rom[a] : 0xff;
      }
      this.stats.otherBankReads++;
    }
    return 0xff;
  }

  private mapWrite(addr: number, value: number, time: number): void {
    if (addr < 0x4000) {
      this.zram[addr & 0x1fff] = value;
    } else if (addr < 0x6000) {
      // Choosing a register (even ports) does not bring the chip up to date; giving it a value does.
      if (addr & 1) this.chipsTo(time);
      this.ym.write(addr & 3, value, time);
      if (addr & 1)
        this.ym.setBusyEnd(this.frameStart + (Math.ceil((time - this.frameStart) / YM_TICK_MCLK) + YM_BUSY_TICKS) * YM_TICK_MCLK);
    } else if (addr < 0x6100) {
      this.bank = ((this.bank >> 1) | ((value & 1) << 8)) & 0x1ff;
      this.stats.bankWrites++;
    } else if (addr >= 0x7f10 && addr <= 0x7f17) {
      this.chipsTo(time);
      this.psg.write(value);
    } else if (addr >= 0x8000) {
      const a = (this.bank << 15) | (addr & 0x7fff);
      if (a >= 0xe00000 && this.workRam) this.workRam[a & 0xffff] = value;
    }
  }

  /** The 68000 address that Z80 address $8000 currently shows. */
  get bankBase(): number {
    return this.bank << 15;
  }

  /** Runs the Z80 and both chips up to time `t`. Times in the past are ignored. */
  syncTo(t: number): void {
    if (this.resetReleased && !this.busRequested && !this.dmaWait) {
      const z = this.z80;
      const stats = this.stats;
      while (this.zClock < t && !this.dmaWait) {
        const wasHalted = z.halted;
        if (wasHalted) {
          if (!(z.irqLine && z.iff1)) {
            // Nothing can wake it before `t`: skip the wait in one go.
            const n = Math.ceil((t - this.zClock) / (4 * MCLK_PER_Z80_CYCLE));
            z.cycles += 4 * n;
            z.r = (z.r + n) & 0x7f;
            stats.haltedCycles += 4 * n;
            this.zClock += 4 * n * MCLK_PER_Z80_CYCLE;
            break;
          }
        } else if (z.pc >= 0x4000) {
          stats.pcOutsideRam++;
        }
        // One instruction, or the taking of an interrupt. An interrupt is checked before every
        // instruction, and the slice ends after taking one if that used up the time.
        this.stepInstruction();
        if (z.halted && !wasHalted) stats.halts++;
      }
    } else if (this.zClock < t && !this.dmaWait) {
      this.zClock = t;
    }
    this.chipsTo(t);
  }

  /** One Z80 instruction (or the taking of an interrupt), and the time it took. */
  private stepInstruction(): void {
    const z = this.z80;
    this.stepStart = this.zClock;
    this.stepPc = z.pc;
    this.stepClock = -1;
    const cycles = z.step();
    // With nothing touched outside RAM the time is the instruction's own. Otherwise it is the
    // clock as it stood after the last such access, plus the cycles counted after the body (the
    // extra ones of a block instruction that repeats).
    if (this.stepClock < 0) this.zClock += cycles * MCLK_PER_Z80_CYCLE;
    else this.zClock = this.stepClock + (cycles - this.stepBase) * MCLK_PER_Z80_CYCLE;
    this.stepClock = -1;
  }

  /** Advances both chips to time `t`, adding their output into the samples that span it. */
  private chipsTo(t: number): void {
    let now = this.now;
    const ym = this.ym;
    if (t <= now) return;
    const psg = this.psg;
    const fm = FM_GAIN * this.fmLevel;
    const tone = PSG_GAIN * this.psgLevel;
    const period = this.period;
    let nextYm = this.nextYm;
    // A silent tone chip is not stepped: its output is 0 and its counters cannot be heard.
    const psgOn = psg.audible;
    let nextPsg = psgOn ? this.nextPsg : Infinity;
    let nextOut = this.nextOut;
    let accL = this.accL;
    let accR = this.accR;
    let curL = ym.outL * fm + psg.out * tone;
    let curR = ym.outR * fm + psg.out * tone;
    while (now < t) {
      let next = nextYm < nextPsg ? nextYm : nextPsg;
      if (nextOut < next) next = nextOut;
      if (t < next) next = t;
      const span = next - now;
      accL += curL * span;
      accR += curR * span;
      now = next;
      let changed = false;
      if (now >= nextYm) {
        ym.clock();
        nextYm += YM_MCLK_PER_SAMPLE;
        changed = true;
      }
      if (now >= nextPsg) {
        psg.tick();
        nextPsg += PSG_MCLK_PER_TICK;
        changed = true;
      }
      if (changed) {
        const p = psg.out * tone;
        curL = ym.outL * fm + p;
        curR = ym.outR * fm + p;
      }
      if (now >= nextOut) {
        this.emit(accL / period, accR / period);
        accL = 0;
        accR = 0;
        nextOut += period;
      }
    }
    this.now = now;
    this.nextYm = nextYm;
    if (psgOn) this.nextPsg = nextPsg;
    else if (this.nextPsg <= now) this.nextPsg += Math.ceil((now - this.nextPsg + 1) / PSG_MCLK_PER_TICK) * PSG_MCLK_PER_TICK;
    this.nextOut = nextOut;
    this.accL = accL;
    this.accR = accR;
  }

  private emit(l: number, r: number): void {
    // Remove the constant offset (the tone chip's output is one-sided): a 4 Hz high-pass.
    let outL = l - this.dcInL + 0.9995 * this.dcOutL;
    let outR = r - this.dcInR + 0.9995 * this.dcOutR;
    this.dcInL = l;
    this.dcInR = r;
    this.dcOutL = outL;
    this.dcOutR = outR;
    if (this.lpMix < 1) {
      outL = this.lpL += (outL - this.lpL) * this.lpMix;
      outR = this.lpR += (outR - this.lpR) * this.lpMix;
    }
    if (this.bufCount === BUFFER) {
      this.bufRead = (this.bufRead + 1) & (BUFFER - 1);
      this.bufCount--;
    }
    const at = (this.bufRead + this.bufCount) & (BUFFER - 1);
    this.bufL[at] = outL > 1 ? 1 : outL < -1 ? -1 : outL;
    this.bufR[at] = outR > 1 ? 1 : outR < -1 ? -1 : outR;
    this.bufCount++;
    this.stats.samples++;
  }

  /** Everything but the samples still waiting to be drained. */
  snapshot(): SoundState {
    return {
      z80: this.z80.snapshot(),
      ym: this.ym.snapshot(),
      psg: this.psg.snapshot(),
      bank: this.bank,
      resetReleased: this.resetReleased,
      busRequested: this.busRequested,
      timing: [
        this.now,
        this.zClock,
        this.nextYm,
        this.nextPsg,
        this.nextOut,
        0,
        this.accL,
        this.accR,
        this.dcInL,
        this.dcInR,
        this.dcOutL,
        this.dcOutR,
        this.lpL,
        this.lpR,
      ],
      dmaWait: this.dmaWait,
    };
  }

  restore(s: SoundState): void {
    this.z80.restore(s.z80);
    this.ym.restore(s.ym);
    this.psg.restore(s.psg);
    this.bank = s.bank;
    this.resetReleased = s.resetReleased;
    this.busRequested = s.busRequested;
    [
      this.now,
      this.zClock,
      this.nextYm,
      this.nextPsg,
      this.nextOut,
      ,
      this.accL,
      this.accR,
      this.dcInL,
      this.dcInR,
      this.dcOutL,
      this.dcOutR,
    ] = s.timing;
    // Recover the FM sample grid from the saved time. Older states can point back
    // into time already mixed, so resume at the first unprocessed sample on that grid.
    this.setSampleGrid((this.nextYm - 1) % YM_MCLK_PER_SAMPLE);
    this.dmaWait = s.dmaWait ?? false;
    this.stolenMclk = 0;
    this.stepClock = -1;
    this.lpL = s.timing[12] ?? 0;
    this.lpR = s.timing[13] ?? 0;
    this.bufRead = this.bufCount = 0;
  }
}
