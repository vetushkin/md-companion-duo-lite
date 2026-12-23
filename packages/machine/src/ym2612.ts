// Yamaha YM2612 FM sound chip. Pure. Written from the chip's published behaviour (the Yamaha
// OPN family application manual and the measurements of the real chip that have been published
// since). The detune table is the manual's; the other tables
// are computed by formula below.
//
// Present: six channels of four operators, the eight operator arrangements ("algorithms"),
// feedback on the first operator, the phase generator with multiple and detune (the manual's
// table), the envelope generator (attack, decay, sustain and release rates with key scaling,
// total level, sustain level) with the eight SSG-EG shapes, key on and off, left/right switches,
// channel 3's separate operator frequencies and its CSM mode (timer A keys its operators), the
// low-frequency oscillator (amplitude and pitch), the 8-bit sample register that replaces
// channel 6, both timers with their flags, the busy flag, and the four bus ports.
//
// Approximate or absent:
// - SSG-EG: the attack is the normal one (the manual asks for attack rate 31 with SSG-EG); a
//   shape that holds is held at full level or silence.
// - CSM: the key from timer A lasts one sample, then the key register's own bits apply again.
// - Pitch modulation by the low-frequency oscillator follows the documented depths with a
//   sine shape; the chip's own step table is not reproduced bit for bit.
// - Operators are computed in logical order within one sample; the chip's internal pipeline
//   delays some modulators by one sample in some algorithms.
// - Output is rounded to the chip's 9 bits per channel, without the converter's known
//   crossover distortion ("ladder effect").
// - Timers and the envelope clock advance once per output sample (144 input clocks), which is
//   also the resolution of the real timers; the busy flag lasts a fixed 32 internal cycles.
// - The status is read from port 0 only; the other three ports read 0 (the console's separate chip).

import { newFmMixer } from "./fm.ts";
import type { FmMixer } from "./fm.ts";
import type { Raster } from "./raster.ts";

/** Master clocks per chip input clock (the 68000's clock), and input clocks per sample. */
export const YM_MCLK_PER_SAMPLE = 7 * 144;
/** The busy flag stays up for 32 of the chip's internal cycles (6 input clocks each). */
export const YM_BUSY_MCLK = 32 * 6 * 7;

/** Attenuation of half a sine wave, in units of 1/256 of a factor of two. Index: 9 bits of phase. */
const SIN_ATT = new Uint16Array(512);
for (let i = 0; i < 256; i++) {
  const att = Math.round(-Math.log2(Math.sin(((2 * i + 1) * Math.PI) / 1024)) * 256);
  SIN_ATT[i] = att;
  SIN_ATT[511 - i] = att;
}

/** Linear output (0 to 8168) for an attenuation in the same units; 13 octaves down is silence. */
const POW = new Int16Array(8192);
for (let att = 0; att < 13 * 256; att++) {
  const mantissa = Math.round((2 ** ((255 - (att & 0xff)) / 256) - 1) * 1024) + 1024;
  POW[att] = (mantissa << 2) >> (att >> 8);
}

/**
 * Detune, in phase-increment units, by detune setting (0-3) and key code (0-31). From the YM2608
 * (OPNA) application manual, table 2-6, which gives the detune in Hz at an 8 MHz clock by block
 * and note; one phase-increment unit there is 8 MHz / 144 / 2^20 = 0.05298 Hz, so its values
 * 0.053, 0.106, 0.159 ... 1.164 Hz are 1, 2, 3 ... 22 units.
 */
export const DETUNE_TABLE: readonly (readonly number[])[] = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 6, 6, 7, 8, 8, 8, 8],
  [1, 1, 1, 1, 2, 2, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 6, 6, 7, 8, 8, 9, 10, 11, 12, 13, 14, 16, 16, 16, 16],
  [2, 2, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 5, 6, 6, 7, 8, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 20, 22, 22, 22, 22],
];
const DETUNE = Int32Array.from(DETUNE_TABLE.flat());

// Envelope steps. A rate of 0-63 updates the envelope every 2^shift envelope clocks, by an
// amount that follows an 8-step pattern chosen by the rate's low two bits.
const EG_SHIFT = new Int32Array(64);
const EG_STEP = new Int32Array(64 * 8);
{
  const slow = [
    [0, 1, 0, 1, 0, 1, 0, 1],
    [0, 1, 0, 1, 1, 1, 0, 1],
    [0, 1, 1, 1, 0, 1, 1, 1],
    [0, 1, 1, 1, 1, 1, 1, 1],
  ];
  const fast = [
    [1, 1, 1, 1, 1, 1, 1, 1],
    [1, 1, 1, 2, 1, 1, 1, 2],
    [1, 2, 1, 2, 1, 2, 1, 2],
    [1, 2, 2, 2, 1, 2, 2, 2],
  ];
  for (let rate = 0; rate < 64; rate++) {
    EG_SHIFT[rate] = rate < 48 ? 11 - (rate >> 2) : 0;
    for (let i = 0; i < 8; i++) {
      let step: number;
      if (rate < 2) step = 0;
      else if (rate < 8) step = slow[rate < 6 ? 0 : 2][i];
      else if (rate < 48) step = slow[rate & 3][i];
      else if (rate < 60) step = fast[rate & 3][i] << ((rate >> 2) - 12);
      else step = 8;
      EG_STEP[rate * 8 + i] = step;
    }
  }
}

/**
 * Samples per step of the low-frequency oscillator (128 steps per cycle), by its 3-bit setting.
 * Worked out from the manual's frequencies for an 8 MHz clock (in Hz, below), which gives 109, 78,
 * 72, 68, 63, 45, 9 and 6 samples.
 */
const LFO_PERIOD = [3.98, 5.56, 6.02, 6.37, 6.88, 9.63, 48.1, 72.2].map((hz) => Math.round(8e6 / 144 / 128 / hz));
/** Right shift of the oscillator's 0-126 amplitude wave, by a channel's 2-bit sensitivity. */
const AM_SHIFT = [8, 3, 1, 0];
/** Pitch deviation as a fraction of the frequency, by sensitivity (0-7) and step (0-31). */
const PM_SCALE = new Float64Array(8 * 32);
{
  const cents = [0, 3.4, 6.7, 10, 14, 20, 40, 80];
  for (let fms = 0; fms < 8; fms++) {
    const peak = 2 ** (cents[fms] / 1200) - 1;
    for (let step = 0; step < 32; step++) {
      const quarter = step & 8 ? 7 - (step & 7) : step & 7;
      const wave = Math.sin((quarter * Math.PI) / 16) / Math.sin((7 * Math.PI) / 16);
      PM_SCALE[fms * 32 + step] = (step & 16 ? -wave : wave) * peak;
    }
  }
}

const ATTACK = 0;
const DECAY = 1;
const SUSTAIN = 2;
const RELEASE = 3;
const ENV_MAX = 1023;
/** The attenuation at which an SSG-EG cycle ends: half the envelope's range (about 48 dB). */
const SSG_END = 0x200;
/** Register slot order within a channel is operators 1, 3, 2, 4. */
const SLOT_TO_OP = [0, 2, 1, 3];

export interface YmStats {
  /** Data-port writes by register: index = part * 256 + register. */
  writes: Uint32Array;
  /** Writes that switch on something this model treats specially or leaves out. */
  lfoEnables: number;
  ch3ModeWrites: number;
  csmWrites: number;
  ssgEnables: number;
  /** Writes to the key register that turn at least one operator on / that turn all off. */
  keyOns: number;
  keyOffs: number;
  /** Operators that actually went from off to on. */
  operatorKeyOns: number;
  dacWrites: number;
  timerAOverflows: number;
  timerBOverflows: number;
  statusReads: number;
  /** Status reads that found the busy flag set. */
  busyReads: number;
}

export interface YmState {
  op: Record<string, Int32Array>;
  ch: Record<string, Int32Array>;
  misc: number[];
  ssg: Uint8Array;
}

export class Ym2612 {
  /** Recorder mask, bits 0-5 for FM and bit 6 for DAC. Does not affect chip state. */
  outputMask = 0x7f;
  /** The current sample: sums of the channels switched to each side, each channel -8192..8191. */
  outL = 0;
  outR = 0;
  readonly stats: YmStats = {
    writes: new Uint32Array(512),
    lfoEnables: 0,
    ch3ModeWrites: 0,
    csmWrites: 0,
    ssgEnables: 0,
    keyOns: 0,
    keyOffs: 0,
    operatorKeyOns: 0,
    dacWrites: 0,
    timerAOverflows: 0,
    timerBOverflows: 0,
    statusReads: 0,
    busyReads: 0,
  };

  // Per operator: index = channel * 4 + operator (0-3 = operators 1-4).
  private readonly dt = new Int32Array(24);
  private readonly mul = new Int32Array(24);
  private readonly tl = new Int32Array(24); // already shifted to envelope units
  private readonly ks = new Int32Array(24);
  private readonly ar = new Int32Array(24);
  private readonly am = new Int32Array(24);
  private readonly dr = new Int32Array(24);
  private readonly sr = new Int32Array(24);
  private readonly sl = new Int32Array(24); // as an envelope level
  private readonly rr = new Int32Array(24); // already 2 * RR + 1
  private readonly phase = new Int32Array(24);
  private readonly inc = new Int32Array(24);
  private readonly env = new Int32Array(24).fill(ENV_MAX);
  private readonly state = new Int32Array(24).fill(RELEASE);
  /** Key state as the operator sees it: the key register's bit, or channel 3's CSM key. */
  private readonly keyed = new Int32Array(24);
  /** The operator's bit in the key register ($28). */
  private readonly keyReg = new Int32Array(24);
  /** SSG-EG: the output is the envelope mirrored about the cycle's end (1) or as it is (0). */
  private readonly ssgInv = new Int32Array(24);
  /** SSG-EG: a shape with hold has finished its one cycle and stays where it ended. */
  private readonly ssgHeld = new Int32Array(24);
  /** Key code shifted by the operator's key-scale setting: added to twice the rate. */
  private readonly ksv = new Int32Array(24);

  // Per channel.
  private readonly fnum = new Int32Array(6);
  private readonly block = new Int32Array(6);
  private readonly alg = new Int32Array(6);
  private readonly fb = new Int32Array(6);
  private readonly panL = new Int32Array(6).fill(1);
  private readonly panR = new Int32Array(6).fill(1);
  private readonly ams = new Int32Array(6);
  private readonly fms = new Int32Array(6);
  private readonly fb0 = new Int32Array(6);
  private readonly fb1 = new Int32Array(6);
  /** Channel 3's separate frequencies, indexed as registers $A8, $A9, $AA. */
  private readonly fnum3 = new Int32Array(3);
  private readonly block3 = new Int32Array(3);

  private readonly ssg = new Uint8Array(24);

  private addr = 0;
  private part = 0;
  private fnumLatch = 0;
  private fnum3Latch = 0;
  private ch3Mode = 0;
  /** Operators of channel 3 keyed by timer A in CSM mode (one bit each), for one sample. */
  private csmKey = 0;
  private dac = 0x80;
  private dacEnable = 0;
  private lfoEnable = 0;
  private lfoRate = 0;
  private lfoDivider = 0;
  private lfoCounter = 0;
  private lfoAm = 126;
  private egDivider = 0;
  private egCounter = 0;
  private timerALoad = 0;
  private timerACount = 0;
  private timerBLoad = 0;
  private timerBCount = 0;
  private timerBSub = 0;
  private timerCtl = 0;
  private status = 0;
  private busyUntil = 0;

  readonly fm: FmMixer | null;
  private readonly raster: Raster | null;
  constructor(raster: Raster | null = null) {
    this.raster = raster;
    this.fm = raster ? newFmMixer(SIN_ATT, POW) : null;
    if (this.fm) {
      [this.tl, this.am, this.phase, this.inc, this.env, this.ssgInv] = this.fm.ops;
      [this.alg, this.fb, this.panL, this.panR, this.ams, this.fb0, this.fb1] = this.fm.channels;
    }
    this.reset();
  }

  /** The chip's reset line (on the Genesis it is the Z80's): every register back to zero. */
  reset(): void {
    for (const a of Object.values(this.opArrays())) a.fill(0);
    for (const a of Object.values(this.chArrays())) a.fill(0);
    this.env.fill(ENV_MAX);
    this.state.fill(RELEASE);
    this.rr.fill(1);
    this.panL.fill(1);
    this.panR.fill(1);
    this.ssg.fill(0);
    this.addr = 0;
    this.part = 0;
    this.fnumLatch = 0;
    this.fnum3Latch = 0;
    this.ch3Mode = 0;
    this.csmKey = 0;
    this.dac = 0x80;
    this.dacEnable = 0;
    this.lfoEnable = 0;
    this.lfoRate = 0;
    this.lfoDivider = 0;
    this.lfoCounter = 0;
    this.lfoAm = 126;
    this.egDivider = 0;
    this.egCounter = 0;
    this.timerALoad = 0;
    this.timerACount = 0;
    this.timerBLoad = 0;
    this.timerBCount = 0;
    this.timerBSub = 0;
    this.timerCtl = 0;
    this.status = 0;
    this.busyUntil = 0;
    this.outL = 0;
    this.outR = 0;
  }

  /**
   * A write to one of the four ports: 0 and 2 select a register in part 1 or part 2, 1 and 3
   * give it a value. `now` is the time in master clocks, used only for the busy flag.
   */
  write(port: number, value: number, now = 0): void {
    switch (port & 3) {
      case 0:
        this.addr = value;
        this.part = 0;
        return;
      case 2:
        this.addr = value;
        this.part = 1;
        return;
      default:
        this.busyUntil = now + YM_BUSY_MCLK;
        this.writeReg(this.part, this.addr, value);
    }
  }

  /** Sets when the busy flag raised by the last data write ends (the sound board knows the chip's clock grid). */
  setBusyEnd(at: number): void {
    this.busyUntil = at;
  }

  /**
   * The status byte: bit 7 busy, bit 1 timer B overflowed, bit 0 timer A overflowed. Only port 0
   * answers; the other three read 0, as on the console's separate chip.
   */
  read(port: number, now = 0): number {
    if ((port & 3) !== 0) return 0;
    this.stats.statusReads++;
    if (now < this.busyUntil) {
      this.stats.busyReads++;
      return this.status | 0x80;
    }
    return this.status;
  }

  private writeReg(part: number, reg: number, v: number): void {
    this.stats.writes[part * 256 + reg]++;
    if (reg < 0x30) {
      if (part === 0) this.writeGlobal(reg, v);
      return;
    }
    const c = reg & 3;
    if (c === 3) return;
    const ch = c + part * 3;
    if (reg < 0xa0) {
      const op = ch * 4 + SLOT_TO_OP[(reg >> 2) & 3];
      switch (reg & 0xf0) {
        case 0x30:
          this.dt[op] = (v >> 4) & 7;
          this.mul[op] = v & 15;
          this.updateOp(op);
          return;
        case 0x40:
          this.tl[op] = (v & 0x7f) << 3;
          return;
        case 0x50:
          this.ks[op] = v >> 6;
          this.ar[op] = v & 31;
          this.updateOp(op);
          return;
        case 0x60:
          this.am[op] = v >> 7;
          this.dr[op] = v & 31;
          return;
        case 0x70:
          this.sr[op] = v & 31;
          return;
        case 0x80:
          this.sl[op] = (v >> 4 === 15 ? 31 : v >> 4) << 5;
          this.rr[op] = ((v & 15) << 1) | 1;
          return;
        default:
          this.ssg[op] = v & 15;
          if (v & 8) this.stats.ssgEnables++;
          else this.ssgInv[op] = 0;
          return;
      }
    }
    switch (reg & 0xfc) {
      case 0xa0:
        this.fnum[ch] = ((this.fnumLatch & 7) << 8) | v;
        this.block[ch] = (this.fnumLatch >> 3) & 7;
        this.updateChannel(ch);
        return;
      case 0xa4:
        this.fnumLatch = v & 0x3f;
        return;
      case 0xa8:
        if (part === 0) {
          this.fnum3[c] = ((this.fnum3Latch & 7) << 8) | v;
          this.block3[c] = (this.fnum3Latch >> 3) & 7;
          this.updateChannel(2);
        }
        return;
      case 0xac:
        this.fnum3Latch = v & 0x3f;
        return;
      case 0xb0:
        this.fb[ch] = (v >> 3) & 7;
        this.alg[ch] = v & 7;
        return;
      case 0xb4:
        this.panL[ch] = v >> 7;
        this.panR[ch] = (v >> 6) & 1;
        this.ams[ch] = (v >> 4) & 3;
        this.fms[ch] = v & 7;
        this.updateChannel(ch);
        return;
    }
  }

  private writeGlobal(reg: number, v: number): void {
    switch (reg) {
      case 0x22:
        this.lfoEnable = (v >> 3) & 1;
        this.lfoRate = v & 7;
        if (this.lfoEnable) this.stats.lfoEnables++;
        else {
          // Switched off, the oscillator is held at the start of its cycle.
          this.lfoCounter = 0;
          this.lfoDivider = 0;
          this.lfoAm = 126;
          for (let ch = 0; ch < 6; ch++) if (this.fms[ch]) this.updateChannel(ch);
        }
        return;
      case 0x24:
        this.timerALoad = (this.timerALoad & 3) | (v << 2);
        return;
      case 0x25:
        this.timerALoad = (this.timerALoad & 0x3fc) | (v & 3);
        return;
      case 0x26:
        this.timerBLoad = v;
        return;
      case 0x27: {
        // Bits 0-1 start the timers (a timer loads its count as it starts), bits 2-3 let an
        // overflow set its flag, bits 4-5 clear the flags, bits 6-7 are channel 3's mode.
        const started = v & ~this.timerCtl;
        if (started & 1) this.timerACount = this.timerALoad;
        if (started & 2) {
          this.timerBCount = this.timerBLoad;
          this.timerBSub = 0;
        }
        this.timerCtl = v & 0x0f;
        if (v & 0x10) this.status &= ~1;
        if (v & 0x20) this.status &= ~2;
        const mode = v >> 6;
        if (mode) this.stats.ch3ModeWrites++;
        if (mode === 2) this.stats.csmWrites++;
        if (mode !== this.ch3Mode) {
          this.ch3Mode = mode;
          this.updateChannel(2);
        }
        return;
      }
      case 0x28: {
        const c = v & 3;
        if (c === 3) return;
        const ch = c + (v & 4 ? 3 : 0);
        if (v & 0xf0) this.stats.keyOns++;
        else this.stats.keyOffs++;
        for (let op = 0; op < 4; op++) {
          const o = ch * 4 + op;
          this.keyReg[o] = (v >> (4 + op)) & 1;
          this.key(o, this.keyReg[o] | (ch === 2 ? (this.csmKey >> op) & 1 : 0));
        }
        return;
      }
      case 0x2a:
        this.dac = v;
        this.stats.dacWrites++;
        return;
      case 0x2b:
        this.dacEnable = v >> 7;
        return;
    }
  }

  private key(op: number, on: number): void {
    if (on === this.keyed[op]) return;
    this.keyed[op] = on;
    if (on) {
      this.stats.operatorKeyOns++;
      this.phase[op] = 0;
      // SSG-EG: the shapes with the invert bit start mirrored, rising from quiet.
      this.ssgHeld[op] = 0;
      this.ssgInv[op] = (this.ssg[op] & 12) === 12 ? 1 : 0;
      this.attack(op);
    } else {
      // The release starts from the level that was heard, mirrored or not.
      if (this.ssgInv[op] !== 0) this.env[op] = (SSG_END - this.env[op]) & 0x3ff;
      this.ssgInv[op] = 0;
      this.state[op] = RELEASE;
    }
  }

  /** Starts an attack (at a key-on, and at each repeat of an SSG-EG shape). */
  private attack(op: number): void {
    if (this.rate(this.ar[op], op) >= 62) {
      // The two fastest attacks are immediate.
      this.env[op] = 0;
      // SL=0 switches to the second decay at the peak. With DR=0 there
      // will be no first decay step to trigger the usual threshold check.
      // https://plutiedev.com/ym2612-registers ($60-$80)
      this.state[op] = this.sl[op] === 0 && this.dr[op] === 0 ? SUSTAIN : DECAY;
    } else {
      this.state[op] = ATTACK;
    }
  }

  /**
   * SSG-EG (register $90 + operator: bit 3 on, bit 2 invert, bit 1 alternate, bit 0 hold). The
   * YM2608 (OPNA) application manual gives the eight shapes as those of its SSG envelope register
   * ($0D): with the envelope set by DR, SR and SL while the key is on, and RR after key-off.
   * Hardware tests published in the SpritesMind forum's YM2612 reference thread add that a cycle
   * ends when the attenuation reaches half its range ($200), past which it does not move, that
   * the steps are four times as large while SSG-EG is on, that the invert bit mirrors the output
   * about that point, and that a release reaching $200 goes straight to silence. This is called
   * on an envelope clock when an operator's cycle has ended while its key is on.
   */
  private ssgCycleEnd(op: number): void {
    const mode = this.ssg[op];
    if (mode & 1) {
      // Hold: the first time, alternate flips the mirror once; then the output stays at full
      // level (mirrored) or silent.
      if (this.ssgHeld[op] === 0) {
        this.ssgHeld[op] = 1;
        if (mode & 2) this.ssgInv[op] ^= 1;
        this.env[op] = this.ssgInv[op] !== 0 ? SSG_END : ENV_MAX;
      }
      return;
    }
    // Repeat, flipping the mirror each time if alternate is set.
    if (mode & 2) this.ssgInv[op] ^= 1;
    this.attack(op);
  }

  /** Recomputes the phase increments and key-scale values of a channel's four operators. */
  private updateChannel(ch: number): void {
    for (let op = ch * 4; op < ch * 4 + 4; op++) this.updateOp(op);
  }

  private updateOp(op: number): void {
    const ch = op >> 2;
    let fnum = this.fnum[ch];
    let block = this.block[ch];
    if (ch === 2 && this.ch3Mode !== 0 && (op & 3) !== 3) {
      // Channel 3's special mode: operators 1, 2 and 3 take registers $A9, $AA and $A8.
      const index = [1, 2, 0][op & 3];
      fnum = this.fnum3[index];
      block = this.block3[index];
    }
    // Key code: the block and the top of the frequency number, rounded as the chip does.
    const f11 = fnum >> 10;
    const upper = (fnum >> 7) & 7;
    const kc = (block << 2) | (f11 << 1) | (f11 ? (upper !== 0 ? 1 : 0) : upper === 7 ? 1 : 0);
    this.ksv[op] = kc >> (3 - this.ks[op]);

    // The frequency number is kept one bit finer so that pitch modulation has room.
    let f = fnum << 1;
    if (this.lfoEnable && this.fms[ch]) f = (f + Math.trunc(f * PM_SCALE[this.fms[ch] * 32 + (this.lfoCounter >> 2)])) & 0xfff;
    let inc = (f << block) >> 2;
    const dt = this.dt[op];
    if (dt & 3) {
      const d = DETUNE[(dt & 3) * 32 + kc];
      inc = (dt & 4 ? inc - d : inc + d) & 0x1ffff;
    }
    const mul = this.mul[op];
    this.inc[op] = (mul ? inc * mul : inc >> 1) & 0xfffff;
  }

  /** Effective rate (0-63) of a 5-bit rate setting on an operator, with key scaling. */
  private rate(setting: number, op: number): number {
    if (setting === 0) return 0;
    const r = setting * 2 + this.ksv[op];
    return r > 63 ? 63 : r;
  }

  private envelopeClock(): void {
    // The counter runs 1 to 4095.
    this.egCounter = this.egCounter >= 4095 ? 1 : this.egCounter + 1;
    const counter = this.egCounter;
    const env = this.env;
    const state = this.state;
    for (let op = 0; op < 24; op++) {
      const st = state[op];
      let level = env[op];
      if (st === RELEASE && level >= ENV_MAX) continue;
      const rate = this.rate(st === ATTACK ? this.ar[op] : st === DECAY ? this.dr[op] : st === SUSTAIN ? this.sr[op] : this.rr[op], op);
      if (st === ATTACK && level === 0) {
        state[op] = this.sl[op] === 0 ? SUSTAIN : DECAY;
        continue;
      }
      const ssgOn = (this.ssg[op] & 8) !== 0;
      if (ssgOn && st !== ATTACK && level >= SSG_END) {
        if (st === RELEASE) env[op] = ENV_MAX;
        else this.ssgCycleEnd(op);
        continue;
      }
      const shift = EG_SHIFT[rate];
      if ((counter & ((1 << shift) - 1)) !== 0) continue;
      const step = EG_STEP[rate * 8 + ((counter >> shift) & 7)];
      if (step === 0) continue;
      if (st === ATTACK) {
        if (rate < 62) {
          level += (~level * step) >> 4;
          if (level < 0) level = 0;
        } else {
          level = 0;
        }
      } else if (ssgOn) {
        level += step << 2;
        if (level >= SSG_END) level = SSG_END;
        if (st === DECAY && level >= this.sl[op]) state[op] = SUSTAIN;
      } else {
        level += step;
        if (level >= ENV_MAX) level = ENV_MAX;
        if (st === DECAY && level >= this.sl[op]) state[op] = SUSTAIN;
      }
      env[op] = level;
    }
  }

  /**
   * The attenuation an operator's envelope gives now, SSG-EG mirror included: 0 is full level,
   * 1023 silence. `op` is channel * 4 + operator (0-3 for operators 1-4). For tests and tools.
   */
  envelope(op: number): number {
    const e = this.env[op];
    return this.ssgInv[op] !== 0 ? (SSG_END - e) & 0x3ff : e;
  }

  /** One operator: its output for this sample (-8168..8168), then its phase moves on. */
  private operate(op: number, modulation: number, am: number): number {
    const p = this.phase[op];
    this.phase[op] = (p + this.inc[op]) & 0xfffff;
    const e = this.env[op];
    let att = (this.ssgInv[op] !== 0 ? (SSG_END - e) & 0x3ff : e) + this.tl[op];
    if (this.am[op] !== 0) att += am;
    if (att >= 832) return 0;
    const ph = (p >> 10) + modulation;
    const v = POW[SIN_ATT[ph & 0x1ff] + (att << 2)];
    return ph & 0x200 ? -v : v;
  }

  private channel(ch: number): number {
    const o = ch << 2;
    const env = this.env;
    const inv = this.ssgInv;
    if ((env[o] & env[o + 1] & env[o + 2] & env[o + 3]) === ENV_MAX && (inv[o] | inv[o + 1] | inv[o + 2] | inv[o + 3]) === 0) {
      // All four operators fully attenuated: nothing to compute. (Their phases stand still
      // meanwhile, which cannot be heard: a key-on restarts the phase anyway.)
      this.fb0[ch] = 0;
      this.fb1[ch] = 0;
      return 0;
    }
    const am = this.lfoAm >> AM_SHIFT[this.ams[ch]];
    const fb = this.fb[ch];
    const s1 = this.operate(o, fb !== 0 ? (this.fb0[ch] + this.fb1[ch]) >> (10 - fb) : 0, am);
    this.fb1[ch] = this.fb0[ch];
    this.fb0[ch] = s1;
    let out: number;
    switch (this.alg[ch]) {
      case 0: {
        const s2 = this.operate(o + 1, s1 >> 1, am);
        const s3 = this.operate(o + 2, s2 >> 1, am);
        out = this.operate(o + 3, s3 >> 1, am);
        break;
      }
      case 1: {
        const s2 = this.operate(o + 1, 0, am);
        const s3 = this.operate(o + 2, (s1 + s2) >> 1, am);
        out = this.operate(o + 3, s3 >> 1, am);
        break;
      }
      case 2: {
        const s2 = this.operate(o + 1, 0, am);
        const s3 = this.operate(o + 2, s2 >> 1, am);
        out = this.operate(o + 3, (s1 + s3) >> 1, am);
        break;
      }
      case 3: {
        const s2 = this.operate(o + 1, s1 >> 1, am);
        const s3 = this.operate(o + 2, 0, am);
        out = this.operate(o + 3, (s2 + s3) >> 1, am);
        break;
      }
      case 4: {
        const s2 = this.operate(o + 1, s1 >> 1, am);
        const s3 = this.operate(o + 2, 0, am);
        out = s2 + this.operate(o + 3, s3 >> 1, am);
        break;
      }
      case 5: {
        const m = s1 >> 1;
        out = this.operate(o + 1, m, am) + this.operate(o + 2, m, am) + this.operate(o + 3, m, am);
        break;
      }
      case 6:
        out = this.operate(o + 1, s1 >> 1, am) + this.operate(o + 2, 0, am) + this.operate(o + 3, 0, am);
        break;
      default:
        out = s1 + this.operate(o + 1, 0, am) + this.operate(o + 2, 0, am) + this.operate(o + 3, 0, am);
    }
    return out > 8191 ? 8191 : out < -8192 ? -8192 : out;
  }

  /** Advances the chip by one sample (144 input clocks): sound, envelopes, oscillator, timers. */
  clock(): void {
    if (this.csmKey !== 0) {
      // The CSM key lasts one sample; the key register's own bits stay.
      this.csmKey = 0;
      for (let op = 8; op < 12; op++) this.key(op, this.keyReg[op]);
    }
    if (this.lfoEnable !== 0 && ++this.lfoDivider >= LFO_PERIOD[this.lfoRate]) {
      this.lfoDivider = 0;
      const c = (this.lfoCounter + 1) & 127;
      this.lfoCounter = c;
      // Amplitude wave: a triangle that starts at its deepest point.
      this.lfoAm = (c < 64 ? c ^ 63 : c & 63) << 1;
      if ((c & 3) === 0) for (let ch = 0; ch < 6; ch++) if (this.fms[ch] !== 0) this.updateChannel(ch);
    }
    if (++this.egDivider >= 3) {
      this.egDivider = 0;
      this.envelopeClock();
    }

    if (this.raster?.enabled && this.fm?.enabled) {
      this.fm.wasm.mix(this.lfoAm, this.dacEnable, this.dac, this.outputMask);
      this.outL = this.fm.output[0];
      this.outR = this.fm.output[1];
    } else {
      let left = 0;
      let right = 0;
      for (let ch = 0; ch < 6; ch++) {
        let out: number;
        const dac = ch === 5 && this.dacEnable !== 0;
        if (dac) out = (this.dac - 0x80) << 6;
        else out = this.channel(ch);
        if (!(this.outputMask & (1 << (dac ? 6 : ch)))) continue;
        // The chip's converter takes 9 bits per channel.
        out &= ~31;
        if (this.panL[ch] !== 0) left += out;
        if (this.panR[ch] !== 0) right += out;
      }
      this.outL = left;
      this.outR = right;
    }

    const ctl = this.timerCtl;
    if ((ctl & 1) !== 0 && ++this.timerACount >= 1024) {
      this.timerACount = this.timerALoad;
      this.stats.timerAOverflows++;
      if (ctl & 4) this.status |= 1;
      if (this.ch3Mode === 2) {
        // CSM: each overflow of timer A keys channel 3's four operators (YM2608 manual, $27).
        this.csmKey = 15;
        for (let op = 8; op < 12; op++) this.key(op, 1);
      }
    }
    if ((ctl & 2) !== 0 && ++this.timerBSub >= 16) {
      this.timerBSub = 0;
      if (++this.timerBCount >= 256) {
        this.timerBCount = this.timerBLoad;
        this.stats.timerBOverflows++;
        if (ctl & 8) this.status |= 2;
      }
    }
  }

  private opArrays(): Record<string, Int32Array> {
    return {
      dt: this.dt,
      mul: this.mul,
      tl: this.tl,
      ks: this.ks,
      ar: this.ar,
      am: this.am,
      dr: this.dr,
      sr: this.sr,
      sl: this.sl,
      rr: this.rr,
      phase: this.phase,
      inc: this.inc,
      env: this.env,
      state: this.state,
      keyed: this.keyed,
      ksv: this.ksv,
      keyReg: this.keyReg,
      ssgInv: this.ssgInv,
      ssgHeld: this.ssgHeld,
    };
  }

  private chArrays(): Record<string, Int32Array> {
    return {
      fnum: this.fnum,
      block: this.block,
      alg: this.alg,
      fb: this.fb,
      panL: this.panL,
      panR: this.panR,
      ams: this.ams,
      fms: this.fms,
      fb0: this.fb0,
      fb1: this.fb1,
      fnum3: this.fnum3,
      block3: this.block3,
    };
  }

  snapshot(): YmState {
    const copy = (arrays: Record<string, Int32Array>) => {
      const out: Record<string, Int32Array> = {};
      for (const [name, a] of Object.entries(arrays)) out[name] = a.slice();
      return out;
    };
    return {
      op: copy(this.opArrays()),
      ch: copy(this.chArrays()),
      ssg: this.ssg.slice(),
      misc: [
        this.addr,
        this.part,
        this.fnumLatch,
        this.fnum3Latch,
        this.ch3Mode,
        this.dac,
        this.dacEnable,
        this.lfoEnable,
        this.lfoRate,
        this.lfoDivider,
        this.lfoCounter,
        this.lfoAm,
        this.egDivider,
        this.egCounter,
        this.timerALoad,
        this.timerACount,
        this.timerBLoad,
        this.timerBCount,
        this.timerBSub,
        this.timerCtl,
        this.status,
        this.busyUntil,
        this.outL,
        this.outR,
        this.csmKey,
      ],
    };
  }

  restore(s: YmState): void {
    // States made before SSG-EG and CSM were modelled lack their arrays: the key register then
    // equals the key state, and nothing is mirrored or held.
    for (const [name, a] of Object.entries(this.opArrays())) {
      if (s.op[name]) a.set(s.op[name]);
      else if (name === "keyReg") a.set(s.op.keyed);
      else a.fill(0);
    }
    for (const [name, a] of Object.entries(this.chArrays())) a.set(s.ch[name]);
    this.ssg.set(s.ssg);
    [
      this.addr,
      this.part,
      this.fnumLatch,
      this.fnum3Latch,
      this.ch3Mode,
      this.dac,
      this.dacEnable,
      this.lfoEnable,
      this.lfoRate,
      this.lfoDivider,
      this.lfoCounter,
      this.lfoAm,
      this.egDivider,
      this.egCounter,
      this.timerALoad,
      this.timerACount,
      this.timerBLoad,
      this.timerBCount,
      this.timerBSub,
      this.timerCtl,
      this.status,
      this.busyUntil,
      this.outL,
      this.outR,
      this.csmKey = 0,
    ] = s.misc;
  }
}
