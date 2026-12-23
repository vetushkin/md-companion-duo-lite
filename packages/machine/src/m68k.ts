// Motorola 68000 simulator. Pure: no Node or browser APIs. All hardware is behind `Bus`.
//
// Scope: the complete 68000 user and supervisor instruction set, the status register,
// exceptions through the vector table, and auto-vectored interrupts. Cycle counts follow the
// Motorola M68000 User's Manual tables, with data-dependent multiply and divide times
// (divtiming.ts, from Yacht.txt and the M68000 manual) and register timings measured on the
// reference emulator (Genesis Plus GX) for ANDI.L
// to a data register, ADDQ.W/SUBQ.W to an address register, and bit operations on a data register.
// NBCD, ABCD and SBCD follow Musashi (MIT licence, Karl Stenerud; see docs/THIRD_PARTY.md).
//
// Address errors are modelled (Motorola M68000 User's Manual, sections 6.3.9.1, 6.3.10 and
// table 8-14). Deliberately not modelled: bus errors, the trace bit's exception, and the
// two-word prefetch queue.

export interface Bus {
  /** Addresses are 24 bits. Values are unsigned. */
  read8(addr: number): number;
  read16(addr: number): number;
  write8(addr: number, value: number): void;
  write16(addr: number, value: number): void;
}

export interface CpuState {
  r: Int32Array;
  pc: number;
  sr: number;
  otherSp: number;
  cycles: number;
  instructions: number;
  irqLevel: number;
  stopped: boolean;
  irqInhibit: boolean;
  opcode: number;
  opcodePc: number;
}

const ADDRESS_ERROR = Symbol("address-error");
const MASK = [0, 0xff, 0xffff, 0, 0xffffffff];
const MSB = [0, 0x80, 0x8000, 0, 0x80000000];

// Time to fetch an operand, indexed by addressing mode:
// Dn, An, (An), (An)+, -(An), d16(An), d8(An,Xn), abs.W, abs.L, d16(PC), d8(PC,Xn), #imm
const FETCH_BW = [0, 0, 4, 4, 6, 8, 10, 8, 12, 8, 10, 4];
const FETCH_L = [0, 0, 8, 8, 10, 12, 14, 12, 16, 12, 14, 8];
const MOVE_DST_BW = [0, 0, 4, 4, 4, 8, 10, 8, 12];
const MOVE_DST_L = [0, 0, 8, 8, 8, 12, 14, 12, 16];
const LEA_CYC = [0, 0, 4, 0, 0, 8, 12, 8, 12, 8, 12];
const PEA_CYC = [0, 0, 12, 0, 0, 16, 20, 16, 20, 16, 20];
const JMP_CYC = [0, 0, 8, 0, 0, 10, 14, 10, 12, 10, 14];
const JSR_CYC = [0, 0, 16, 0, 0, 18, 22, 18, 20, 18, 22];
const MOVEM_RM = [0, 0, 8, 0, 8, 12, 14, 12, 16];
const MOVEM_MR = [0, 0, 12, 12, 0, 16, 18, 16, 20, 16, 18];

function sext8(v: number): number {
  return (v << 24) >> 24;
}
function sext16(v: number): number {
  return (v << 16) >> 16;
}

export { divsCycles, divuCycles } from "./divtiming.ts";
import { divsCycles, divuCycles } from "./divtiming.ts";

function popcount16(v: number): number {
  let n = 0;
  for (v &= 0xffff; v; v &= v - 1) n++;
  return n;
}

export class M68k {
  /** D0-D7 then A0-A7. A7 is the active stack pointer. */
  readonly r = new Int32Array(16);
  pc = 0;
  // Condition codes, each 0 or 1.
  n = 0;
  z = 0;
  v = 0;
  c = 0;
  x = 0;
  /** Supervisor bit, trace bit, interrupt mask. */
  s = 1;
  t = 0;
  imask = 7;
  /** The stack pointer not in use (the user one while in supervisor mode, and the reverse). */
  otherSp = 0;
  /** Running total of CPU clock cycles. */
  cycles = 0;
  /** Count of instructions executed. */
  instructions = 0;
  /** Interrupt level currently requested by hardware (0 = none). */
  irqLevel = 0;
  stopped = false;
  /** Set when execution cannot continue (for example an exception whose vector is unusable). */
  halted = false;
  haltReason = "";
  /** Address of the instruction being executed, and its first word. */
  opcodePc = 0;
  opcode = 0;
  /** When set, the next instruction runs before a pending interrupt is accepted (then clears). */
  irqInhibit = false;
  /** True while an instruction is executing (an interrupt accepted now is the result of that instruction lowering the mask). */
  midInstruction = false;
  /** False reproduces the Genesis, where TAS on memory does not write its result back. */
  tasWriteback = true;
  /** Experimental specialized dispatch for frequently executed polling instructions.
   * Every opcode, operand and branch still passes through the original Bus and
   * instruction boundary; this is not a cache of mutable ROM or RAM contents.
   * Not serialized: either path restores the same CPU state. */
  fastDecode = false;
  /** Called when an interrupt is accepted, before its handler starts. */
  onIrqAck: ((level: number) => void) | null = null;
  onReset: (() => void) | null = null;

  private readonly bus: Bus;
  private eaA = 0;
  // Active exception group (-1 = normal instruction, 0 = reset/bus/address error,
  // 1 = trace/interrupt/illegal/privilege, 2 = TRAP/TRAPV/CHK/zero-divide;
  // Motorola M68000 User's Manual, table 6-3).
  private exceptionGroup = -1;
  private faultAddr = 0;
  private faultRead = false;
  private faultProgram = false;
  private faultPc = 0;

  constructor(bus: Bus) {
    this.bus = bus;
  }

  /** Everything needed to continue from this exact point later. */
  snapshot(): CpuState {
    return {
      r: this.r.slice(),
      pc: this.pc,
      sr: this.getSR(),
      otherSp: this.otherSp,
      cycles: this.cycles,
      instructions: this.instructions,
      irqLevel: this.irqLevel,
      stopped: this.stopped,
      irqInhibit: this.irqInhibit,
      opcode: this.opcode,
      opcodePc: this.opcodePc,
    };
  }

  restore(state: CpuState): void {
    this.r.set(state.r);
    this.pc = state.pc;
    // Set the status bits directly: the two stack pointers are already in their places.
    this.setCCR(state.sr);
    this.t = (state.sr >> 15) & 1;
    this.s = (state.sr >> 13) & 1;
    this.imask = (state.sr >> 8) & 7;
    this.otherSp = state.otherSp;
    this.cycles = state.cycles;
    this.instructions = state.instructions;
    this.irqLevel = state.irqLevel;
    this.stopped = state.stopped;
    this.irqInhibit = state.irqInhibit;
    this.opcode = state.opcode;
    this.opcodePc = state.opcodePc;
    this.halted = false;
    this.haltReason = "";
    this.midInstruction = false;
    this.exceptionGroup = -1;
  }

  /** Power-on or reset: loads the stack pointer and program counter from vectors 0 and 1. */
  reset(): void {
    this.s = 1;
    this.t = 0;
    this.imask = 7;
    this.stopped = false;
    this.halted = false;
    this.haltReason = "";
    this.irqLevel = 0;
    this.r[15] = this.rd32(0);
    const initialPc = this.rd32(4) | 0;
    this.pc = initialPc;
    if (initialPc & 1) {
      this.halted = true;
      this.haltReason = `double bus fault: reset vector 1 points to odd address $${(initialPc >>> 0).toString(16)}`;
    }
    this.exceptionGroup = -1;
  }

  getSR(): number {
    return (this.t << 15) | (this.s << 13) | (this.imask << 8) | this.getCCR();
  }

  getCCR(): number {
    return (this.x << 4) | (this.n << 3) | (this.z << 2) | (this.v << 1) | this.c;
  }

  setCCR(v: number): void {
    this.x = (v >> 4) & 1;
    this.n = (v >> 3) & 1;
    this.z = (v >> 2) & 1;
    this.v = (v >> 1) & 1;
    this.c = v & 1;
  }

  setSR(v: number): void {
    this.setCCR(v);
    this.t = (v >> 15) & 1;
    this.imask = (v >> 8) & 7;
    this.setS((v >> 13) & 1);
  }

  private setS(s: number): void {
    if (s !== this.s) {
      const sp = this.r[15];
      this.r[15] = this.otherSp;
      this.otherSp = sp;
      this.s = s;
    }
  }

  /** Runs until the cycle counter reaches `until` (the last instruction may overshoot). */
  run(until: number): void {
    while (this.cycles < until && !this.halted) {
      if (this.stopped && this.irqLevel <= this.imask) {
        this.cycles = until;
        return;
      }
      try {
        this.runLoop(until);
      } catch (e) {
        this.onFault(e);
      }
    }
  }

  private runLoop(until: number): void {
    while (this.cycles < until && !this.halted) {
      if (this.stopped && this.irqLevel <= this.imask) {
        this.cycles = until;
        return;
      }
      this.stepOne();
    }
  }

  /** Accepts the pending interrupt, if there is one above the mask. Returns true if it did. */
  checkInterrupt(): boolean {
    if (this.irqLevel > this.imask && !this.irqInhibit) {
      try {
        this.interrupt(this.irqLevel);
      } catch (e) {
        this.onFault(e);
      }
      return true;
    }
    return false;
  }

  /** Executes one instruction, or accepts a pending interrupt and then one instruction. */
  step(): void {
    try {
      this.stepOne();
    } catch (e) {
      this.onFault(e);
    }
  }

  private onFault(e: unknown): void {
    this.midInstruction = false;
    if (e === ADDRESS_ERROR) this.takeAddressError();
    else throw e;
  }

  private stepOne(): void {
    if (this.irqLevel > this.imask && !this.irqInhibit) this.interrupt(this.irqLevel);
    this.irqInhibit = false;
    if (this.stopped) {
      this.cycles += 4;
      return;
    }
    if (this.pc & 1) this.faultProgRead(this.pc);
    this.opcodePc = this.pc;
    const op = this.fetch16();
    this.opcode = op;
    this.instructions++;
    this.midInstruction = true;
    this.execute(op);
    this.midInstruction = false;
  }

  /**
   * A pending interrupt is accepted as soon as an instruction lowers the mask far enough, before
   * that instruction's own time is added to `cycles`.
   */
  private afterSrChange(): void {
    if (this.irqLevel > this.imask && !this.irqInhibit) this.interrupt(this.irqLevel);
  }

  private execute(op: number): void {
    switch (op >> 12) {
      case 0x0:
        // CMPI.W #imm,(abs). Retain extension-fetch ordering and fault timing.
        if (this.fastDecode && (op === 0x0c78 || op === 0x0c79)) {
          const imm = this.fetch16();
          const a = op & 1 ? this.fetch32() | 0 : sext16(this.fetch16());
          this.eaA = a;
          const dst = this.rd16(a);
          this.cycles += op & 1 ? 12 : 8;
          const res = this.subOp(imm, dst, 0, 2);
          this.z = res === 0 ? 1 : 0;
          this.cycles += 8;
          break;
        }
        this.group0(op);
        break;
      case 0x1:
        this.move(op, 1);
        break;
      case 0x2:
        this.move(op, 4);
        break;
      case 0x3:
        this.move(op, 2);
        break;
      case 0x4:
        // TST.B/W (abs). Polling RAM / I/O at these forms accounts for a large
        // fraction of executed instructions in several Mega Drive titles.
        if (this.fastDecode && (op & 0xffbe) === 0x4a38) {
          const a = op & 1 ? this.fetch32() | 0 : sext16(this.fetch16());
          this.eaA = a;
          const word = (op & 0x40) !== 0;
          const value = word ? this.rd16(a) : this.rd8(a);
          this.cycles += op & 1 ? 12 : 8;
          this.n = value & (word ? 0x8000 : 0x80) ? 1 : 0;
          this.z = value === 0 ? 1 : 0;
          this.v = this.c = 0;
          this.cycles += 4;
          break;
        }
        this.group4(op);
        break;
      case 0x5:
        // DBF Dn,disp: the false condition guarantees the decrement. This
        // form drives common busy / copy loops and still reads its displacement.
        if (this.fastDecode && (op & 0xfff8) === 0x51c8) {
          const base = this.pc;
          const disp = sext16(this.fetch16());
          const reg = op & 7;
          const count = (this.r[reg] - 1) & 0xffff;
          this.setD(reg, 2, count);
          if (count !== 0xffff) {
            this.jumpTo((base + disp) | 0);
            this.cycles += 10;
          } else this.cycles += 14;
          break;
        }
        this.group5(op);
        break;
      case 0x6:
        // Common short BNE/BEQ feedback branches. Long displacements, all
        // other conditions, and extension-word reads remain in group6.
        if (this.fastDecode && (op & 0xfe00) === 0x6600 && (op & 0xff) !== 0) {
          if ((this.z !== 0) === ((op & 0x100) !== 0)) {
            this.jumpTo((this.pc + sext8(op & 0xff)) | 0);
            this.cycles += 10;
          } else this.cycles += 8;
          break;
        }
        this.group6(op);
        break;
      case 0x7:
        if (op & 0x100) {
          this.illegal();
        } else {
          const v = sext8(op & 0xff);
          this.r[(op >> 9) & 7] = v;
          this.logic(v >>> 0, 4);
          this.cycles += 4;
        }
        break;
      case 0x8:
        this.group8C(op, false);
        break;
      case 0x9:
        this.group9D(op, false);
        break;
      case 0xa:
        this.exception(10, 34, this.opcodePc);
        break;
      case 0xb:
        this.groupB(op);
        break;
      case 0xc:
        this.group8C(op, true);
        break;
      case 0xd:
        this.group9D(op, true);
        break;
      case 0xe:
        this.groupE(op);
        break;
      default:
        this.exception(11, 34, this.opcodePc);
        break;
    }
  }

  private fault(addr: number, isRead: boolean, isProgram: boolean): never {
    this.faultAddr = addr;
    this.faultRead = isRead;
    this.faultProgram = isProgram;
    this.faultPc = this.pc;
    throw ADDRESS_ERROR;
  }
  private faultDataRead(a: number): never {
    this.fault(a, true, false);
  }
  private faultDataWrite(a: number): never {
    this.fault(a, false, false);
  }
  private faultProgRead(a: number): never {
    this.fault(a, true, true);
  }
  private faultVector(addr: number, vector: number): never {
    this.faultAddr = addr;
    this.faultRead = true;
    this.faultProgram = true;
    this.faultPc = vector * 4;
    throw ADDRESS_ERROR;
  }

  private rd8(a: number): number {
    return this.bus.read8(a & 0xffffff);
  }
  private rd16(a: number): number {
    if (a & 1) this.faultDataRead(a);
    return this.bus.read16(a & 0xffffff);
  }
  private rd32(a: number): number {
    if (a & 1) this.faultDataRead(a);
    const hi = this.bus.read16(a & 0xffffff);
    return ((hi << 16) | this.bus.read16((a + 2) & 0xffffff)) >>> 0;
  }
  private rd16Prog(a: number): number {
    if (a & 1) this.faultProgRead(a);
    return this.bus.read16(a & 0xffffff);
  }
  private rd32Prog(a: number): number {
    if (a & 1) this.faultProgRead(a);
    const hi = this.bus.read16(a & 0xffffff);
    return ((hi << 16) | this.bus.read16((a + 2) & 0xffffff)) >>> 0;
  }
  private wr8(a: number, v: number): void {
    this.bus.write8(a & 0xffffff, v & 0xff);
  }
  private wr16(a: number, v: number): void {
    if (a & 1) this.faultDataWrite(a);
    this.bus.write16(a & 0xffffff, v & 0xffff);
  }
  private wr32(a: number, v: number): void {
    if (a & 1) this.faultDataWrite(a);
    this.bus.write16(a & 0xffffff, (v >>> 16) & 0xffff);
    this.bus.write16((a + 2) & 0xffffff, v & 0xffff);
  }
  private rd(a: number, size: number): number {
    return size === 1 ? this.rd8(a) : size === 2 ? this.rd16(a) : this.rd32(a);
  }
  private rdProg(a: number, size: number): number {
    return size === 1 ? this.rd8(a) : size === 2 ? this.rd16Prog(a) : this.rd32Prog(a);
  }
  private wr(a: number, size: number, v: number): void {
    if (size === 1) this.wr8(a, v);
    else if (size === 2) this.wr16(a, v);
    else this.wr32(a, v);
  }

  private fetch16(): number {
    const v = this.bus.read16(this.pc & 0xffffff);
    this.pc = (this.pc + 2) | 0;
    return v;
  }
  private fetch32(): number {
    const hi = this.fetch16();
    return ((hi << 16) | this.fetch16()) >>> 0;
  }
  private fetchImm(size: number): number {
    return size === 1 ? this.fetch16() & 0xff : size === 2 ? this.fetch16() : this.fetch32();
  }
  private jumpTo(target: number): void {
    if (target & 1) this.faultProgRead(target);
    this.pc = target | 0;
  }

  private push16(v: number): void {
    const a = (this.r[15] - 2) | 0;
    this.wr16(a, v);
    this.r[15] = a;
  }
  private push32(v: number): void {
    const a = (this.r[15] - 4) | 0;
    this.wr32(a, v);
    this.r[15] = a;
  }
  private pop16(): number {
    const v = this.rd16(this.r[15]);
    this.r[15] += 2;
    return v;
  }
  private pop32(): number {
    const v = this.rd32(this.r[15]);
    this.r[15] += 4;
    return v;
  }

  private getD(reg: number, size: number): number {
    const v = this.r[reg];
    return size === 1 ? v & 0xff : size === 2 ? v & 0xffff : v >>> 0;
  }
  private setD(reg: number, size: number, v: number): void {
    if (size === 1) this.r[reg] = (this.r[reg] & ~0xff) | (v & 0xff);
    else if (size === 2) this.r[reg] = (this.r[reg] & ~0xffff) | (v & 0xffff);
    else this.r[reg] = v;
  }

  /** Brief extension word: base + index register + 8-bit displacement. */
  private indexed(base: number): number {
    const ext = this.fetch16();
    let xn = this.r[ext >> 12];
    if ((ext & 0x800) === 0) xn = sext16(xn);
    return (base + xn + sext8(ext & 0xff)) | 0;
  }

  /** Address of a memory operand. Applies (An)+ and -(An). Adds no cycles. */
  private eaAddr(mode: number, reg: number, size: number): number {
    switch (mode) {
      case 2:
        return this.r[8 + reg];
      case 3: {
        const a = this.r[8 + reg];
        // Choice (manual silent): leave An unchanged when a word/long access will fault, matching MOVEM.
        if ((a & 1) === 0 || size === 1) this.r[8 + reg] = a + (size === 1 && reg === 7 ? 2 : size);
        return a;
      }
      case 4: {
        const a = (this.r[8 + reg] - (size === 1 && reg === 7 ? 2 : size)) | 0;
        if ((a & 1) === 0 || size === 1) this.r[8 + reg] = a;
        return a;
      }
      case 5:
        return (this.r[8 + reg] + sext16(this.fetch16())) | 0;
      case 6:
        return this.indexed(this.r[8 + reg]);
      case 7:
        switch (reg) {
          case 0:
            return sext16(this.fetch16());
          case 1:
            return this.fetch32() | 0;
          case 2: {
            const base = this.pc;
            return (base + sext16(this.fetch16())) | 0;
          }
          case 3:
            return this.indexed(this.pc);
        }
    }
    this.illegal();
    return 0;
  }

  /** Reads an operand of any mode and adds its fetch time. Remembers a memory address for writeOp. */
  private readOp(mode: number, reg: number, size: number): number {
    if (mode === 0) return this.getD(reg, size);
    if (mode === 1) return size === 2 ? this.r[8 + reg] & 0xffff : this.r[8 + reg] >>> 0;
    if (mode === 7 && reg === 4) {
      this.cycles += size === 4 ? 8 : 4;
      return this.fetchImm(size);
    }
    const a = this.eaAddr(mode, reg, size);
    this.eaA = a;
    // Read before adding operand fetch cycles so a faulting read aborts without counting them.
    const v = mode < 7 || reg < 2 ? this.rd(a, size) : this.rdProg(a, size);
    this.cycles += (size === 4 ? FETCH_L : FETCH_BW)[mode < 7 ? mode : 7 + reg];
    return v;
  }

  /** Writes back to the operand last read with readOp. */
  private writeOp(mode: number, reg: number, size: number, v: number): void {
    if (mode === 0) this.setD(reg, size, v);
    else this.wr(this.eaA, size, v);
  }

  private logic(res: number, size: number): void {
    this.n = res & MSB[size] ? 1 : 0;
    this.z = res === 0 ? 1 : 0;
    this.v = 0;
    this.c = 0;
  }

  /** d + s + x. Sets N, V, C. Operands are unsigned and already masked to `size`. */
  private addOp(s: number, d: number, x: number, size: number): number {
    const sum = s + d + x;
    let r: number;
    if (size === 4) {
      r = sum >>> 0;
      this.c = sum > 0xffffffff ? 1 : 0;
      this.v = ((s ^ r) & (d ^ r)) < 0 ? 1 : 0;
      this.n = r > 0x7fffffff ? 1 : 0;
    } else {
      const mask = MASK[size];
      const msb = MSB[size];
      r = sum & mask;
      this.c = sum > mask ? 1 : 0;
      this.v = (s ^ r) & (d ^ r) & msb ? 1 : 0;
      this.n = r & msb ? 1 : 0;
    }
    return r;
  }

  /** d - s - x. Sets N, V, C. */
  private subOp(s: number, d: number, x: number, size: number): number {
    const diff = d - s - x;
    let r: number;
    if (size === 4) {
      r = diff >>> 0;
      this.v = ((s ^ d) & (r ^ d)) < 0 ? 1 : 0;
      this.n = r > 0x7fffffff ? 1 : 0;
    } else {
      const msb = MSB[size];
      r = diff & MASK[size];
      this.v = (s ^ d) & (r ^ d) & msb ? 1 : 0;
      this.n = r & msb ? 1 : 0;
    }
    this.c = diff < 0 ? 1 : 0;
    return r;
  }

  /** Data alterable: not An, PC-relative or immediate. Any other mode where one is needed is illegal. */
  private static alterable(mode: number, reg: number): boolean {
    return mode !== 1 && (mode !== 7 || reg < 2);
  }

  private cond(cc: number): boolean {
    switch (cc) {
      case 0:
        return true;
      case 1:
        return false;
      case 2:
        return (this.c | this.z) === 0;
      case 3:
        return (this.c | this.z) !== 0;
      case 4:
        return this.c === 0;
      case 5:
        return this.c !== 0;
      case 6:
        return this.z === 0;
      case 7:
        return this.z !== 0;
      case 8:
        return this.v === 0;
      case 9:
        return this.v !== 0;
      case 10:
        return this.n === 0;
      case 11:
        return this.n !== 0;
      case 12:
        return this.n === this.v;
      case 13:
        return this.n !== this.v;
      case 14:
        return this.z === 0 && this.n === this.v;
      default:
        return this.z !== 0 || this.n !== this.v;
    }
  }

  private enterSupervisor(): number {
    const sr = this.getSR();
    this.setS(1);
    this.t = 0;
    return sr;
  }

  private static exceptionGroupOf(vector: number): number {
    if (vector <= 3) return 0;
    if (vector === 4 || (vector >= 8 && vector <= 11) || (vector >= 24 && vector <= 31)) return 1;
    return 2;
  }

  private vectorTo(vector: number): void {
    const target = this.rd32(vector * 4);
    if (target & 1) {
      // Motorola M68000 User's Manual, section 6.3.9.1: a fault while fetching the handler
      // instruction from an exception vector saves the address of the exception vector as PC.
      this.faultVector(target, vector);
    }
    this.pc = target | 0;
  }

  private dispatchException(vector: number, cyc: number, returnPc: number): void {
    this.exceptionGroup = M68k.exceptionGroupOf(vector);
    const sr = this.enterSupervisor();
    this.push32(returnPc);
    this.push16(sr);
    this.cycles += cyc;
    this.vectorTo(vector);
    this.exceptionGroup = -1;
  }

  /** Takes exception `vector`, saving `returnPc` (defaults to the next instruction). */
  exception(vector: number, cyc: number, returnPc: number = this.pc): void {
    if (this.midInstruction) {
      this.dispatchException(vector, cyc, returnPc);
      return;
    }
    try {
      this.dispatchException(vector, cyc, returnPc);
    } catch (e) {
      this.onFault(e);
    }
  }

  private illegal(): void {
    this.exception(4, 34, this.opcodePc);
  }

  private privilege(): void {
    this.exception(8, 34, this.opcodePc);
  }

  private interrupt(level: number): void {
    this.exceptionGroup = 1;
    const sr = this.enterSupervisor();
    this.imask = level;
    this.stopped = false;
    if (this.onIrqAck) this.onIrqAck(level);
    this.push32(this.pc);
    this.push16(sr);
    this.opcodePc = this.pc;
    this.cycles += 44;
    this.vectorTo(24 + level);
    this.exceptionGroup = -1;
  }

  /**
   * Takes the address error exception (vector 3) with the 7-word group 0 stack frame
   * (Motorola M68000 User's Manual, sections 6.3.9.1, 6.3.10, figure 6-7, table 8-14).
   *
   * Saved PC rule: without a prefetch queue, instruction faults save `pc` as advanced past
   * the instruction words already fetched (2 to 10 bytes past the first word, within the
   * manual's section 6.3.9.1 range); odd exception vectors save the vector address (`vector * 4`).
   * Timing rule: completed steps before the fault (such as a source operand read or an earlier
   * exception's stacking) keep their cycles, plus 50 cycles for the address error itself
   * (sections 6.2.3 and 8.12, table 8-14).
   * An address error while taking a group 0 exception halts the CPU (double bus fault, section 6.3.10).
   */
  private takeAddressError(): void {
    const addr = this.faultAddr;
    const isRead = this.faultRead;
    const isProgram = this.faultProgram;
    const savedPc = this.faultPc;
    const group = this.exceptionGroup;
    if (group === 0) {
      this.halted = true;
      this.haltReason = `double bus fault: address error at $${(addr >>> 0).toString(16)} during group 0 exception`;
      this.exceptionGroup = -1;
      return;
    }
    // Section 6.3.9.1: I/N = 0 while processing an instruction or group 2 exception; I/N = 1 for group 0/1.
    const notInstruction = group === 1;
    // Table 3-3: FC2 = S, FC1:FC0 = 10 (program) or 01 (data).
    const fc = (this.s ? 4 : 0) | (isProgram ? 2 : 1);
    const statusWord = (isRead ? 0x10 : 0) | (notInstruction ? 0x08 : 0) | fc;
    const sr = this.enterSupervisor();
    this.exceptionGroup = 0;
    if (this.r[15] & 1) {
      this.halted = true;
      this.haltReason = `double bus fault: odd supervisor stack pointer $${(this.r[15] >>> 0).toString(16)} during address error`;
      this.exceptionGroup = -1;
      return;
    }
    this.push32(savedPc);
    this.push16(sr);
    this.push16(this.opcode);
    this.push32(addr);
    this.push16(statusWord);
    const target = this.rd32(3 * 4);
    if (target & 1) {
      this.halted = true;
      this.haltReason = `double bus fault: address error vector 3 points to odd address $${(target >>> 0).toString(16)}`;
      this.exceptionGroup = -1;
      return;
    }
    this.pc = target | 0;
    // Table 8-14: Address Error = 50(4/7) clock periods.
    this.cycles += 50;
    this.exceptionGroup = -1;
  }

  // ---------------------------------------------------------------- group 0: bit, immediate, MOVEP

  private group0(op: number): void {
    const mode = (op >> 3) & 7;
    const reg = op & 7;
    if (op & 0x100) {
      if (mode === 1) this.movep(op);
      else this.bitOp((op >> 6) & 3, this.r[(op >> 9) & 7], mode, reg, false);
      return;
    }
    const kind = (op >> 9) & 7;
    if (kind === 4) {
      const bit = this.fetch16() & 0xff;
      this.bitOp((op >> 6) & 3, bit, mode, reg, true);
      return;
    }
    const sz = (op >> 6) & 3;
    if (kind === 7 || sz === 3) {
      this.illegal();
      return;
    }
    const size = 1 << sz;
    if (mode === 7 && reg === 4) {
      // ORI, ANDI, EORI to CCR (byte) or SR (word)
      if ((kind !== 0 && kind !== 1 && kind !== 5) || size === 4) {
        this.illegal();
        return;
      }
      if (size === 2 && !this.s) {
        this.privilege();
        return;
      }
      const imm = this.fetch16();
      const old = size === 1 ? this.getCCR() : this.getSR();
      const res = kind === 0 ? old | imm : kind === 1 ? old & imm : old ^ imm;
      if (size === 1) {
        this.setCCR(res);
      } else {
        this.setSR(res);
        this.afterSrChange();
      }
      this.cycles += 20;
      return;
    }
    if (!M68k.alterable(mode, reg)) {
      this.illegal();
      return;
    }
    const imm = this.fetchImm(size);
    const dst = this.readOp(mode, reg, size);
    let res: number;
    switch (kind) {
      case 0:
        res = (dst | imm) >>> 0;
        this.logic(res, size);
        break;
      case 1:
        res = (dst & imm) >>> 0;
        this.logic(res, size);
        break;
      case 2:
        res = this.subOp(imm, dst, 0, size);
        this.z = res === 0 ? 1 : 0;
        this.x = this.c;
        break;
      case 3:
        res = this.addOp(imm, dst, 0, size);
        this.z = res === 0 ? 1 : 0;
        this.x = this.c;
        break;
      case 5:
        res = (dst ^ imm) >>> 0;
        this.logic(res, size);
        break;
      default:
        // CMPI
        res = this.subOp(imm, dst, 0, size);
        this.z = res === 0 ? 1 : 0;
        this.cycles += mode === 0 ? (size === 4 ? 14 : 8) : size === 4 ? 12 : 8;
        return;
    }
    this.writeOp(mode, reg, size, res);
    if (mode === 0) this.cycles += size === 4 ? 16 : 8;
    else this.cycles += size === 4 ? 20 : 12;
  }

  private bitOp(kind: number, bit: number, mode: number, reg: number, isStatic: boolean): void {
    if (mode === 0) {
      const m = 1 << (bit & 31);
      const v = this.r[reg];
      this.z = v & m ? 0 : 1;
      // BCHG, BCLR and BSET take two cycles longer when the bit is in the upper word.
      const high = kind !== 0 && (bit & 31) > 15 ? 2 : 0;
      const extra = (isStatic ? 4 : 0) + high;
      switch (kind) {
        case 0:
          this.cycles += 6 + extra;
          break;
        case 1:
          this.r[reg] = v ^ m;
          this.cycles += 6 + extra;
          break;
        case 2:
          this.r[reg] = v & ~m;
          this.cycles += 8 + extra;
          break;
        default:
          this.r[reg] = v | m;
          this.cycles += 6 + extra;
          break;
      }
      return;
    }
    if (mode === 1 || (kind !== 0 && !M68k.alterable(mode, reg))) {
      this.illegal();
      return;
    }
    const v = this.readOp(mode, reg, 1);
    const m = 1 << (bit & 7);
    this.z = v & m ? 0 : 1;
    const extra = isStatic ? 4 : 0;
    if (kind === 0) {
      this.cycles += 4 + extra;
      return;
    }
    this.writeOp(mode, reg, 1, kind === 1 ? v ^ m : kind === 2 ? v & ~m : v | m);
    this.cycles += 8 + extra;
  }

  private movep(op: number): void {
    const dreg = (op >> 9) & 7;
    const a = (this.r[8 + (op & 7)] + sext16(this.fetch16())) | 0;
    switch ((op >> 6) & 3) {
      case 0:
        this.setD(dreg, 2, (this.rd8(a) << 8) | this.rd8(a + 2));
        this.cycles += 16;
        break;
      case 1:
        this.r[dreg] = (this.rd8(a) << 24) | (this.rd8(a + 2) << 16) | (this.rd8(a + 4) << 8) | this.rd8(a + 6);
        this.cycles += 24;
        break;
      case 2: {
        const v = this.r[dreg];
        this.wr8(a, v >> 8);
        this.wr8(a + 2, v);
        this.cycles += 16;
        break;
      }
      default: {
        const v = this.r[dreg];
        this.wr8(a, v >> 24);
        this.wr8(a + 2, v >> 16);
        this.wr8(a + 4, v >> 8);
        this.wr8(a + 6, v);
        this.cycles += 24;
        break;
      }
    }
  }

  // ---------------------------------------------------------------- groups 1-3: MOVE

  private move(op: number, size: number): void {
    if (size === 1 && ((op >> 3) & 7) === 1) {
      this.illegal();
      return;
    }
    const src = this.readOp((op >> 3) & 7, op & 7, size);
    const dmode = (op >> 6) & 7;
    const dreg = (op >> 9) & 7;
    if (dmode === 1) {
      if (size === 1) {
        this.illegal();
        return;
      }
      this.r[8 + dreg] = size === 2 ? sext16(src) : src;
      this.cycles += 4;
      return;
    }
    if (dmode === 0) {
      this.logic(src, size);
      this.setD(dreg, size, src);
      this.cycles += 4;
      return;
    }
    if (dmode === 7 && dreg > 1) {
      this.illegal();
      return;
    }
    const a = this.eaAddr(dmode, dreg, size);
    this.wr(a, size, src);
    this.logic(src, size);
    this.cycles += 4 + (size === 4 ? MOVE_DST_L : MOVE_DST_BW)[dmode < 7 ? dmode : 7 + dreg];
  }

  // ---------------------------------------------------------------- group 4: miscellaneous

  private group4(op: number): void {
    const mode = (op >> 3) & 7;
    const reg = op & 7;
    const idx = mode < 7 ? mode : 7 + reg;
    if (op & 0x100) {
      const sub = (op >> 6) & 3;
      if (sub === 3 && LEA_CYC[idx]) {
        this.r[8 + ((op >> 9) & 7)] = this.eaAddr(mode, reg, 4);
        this.cycles += LEA_CYC[idx];
      } else if (sub === 2 && mode !== 1) {
        // CHK
        const bound = sext16(this.readOp(mode, reg, 2));
        const d = sext16(this.r[(op >> 9) & 7]);
        this.cycles += 10;
        if (d < 0) {
          this.n = 1;
          this.exception(6, 30);
        } else if (d > bound) {
          this.n = 0;
          this.exception(6, 30);
        }
      } else {
        this.illegal();
      }
      return;
    }
    const sz = (op >> 6) & 3;
    const size = 1 << sz;
    const kind = (op >> 9) & 7;
    // MOVE to CCR and SR read any data operand; NEGX, CLR, NEG, NOT, TAS, TST and MOVE from SR need a data alterable one.
    const readsOnly = sz === 3 && (kind === 2 || kind === 3);
    if ((kind < 4 || kind === 5) && !(readsOnly ? mode !== 1 : M68k.alterable(mode, reg))) {
      this.illegal();
      return;
    }
    switch (kind) {
      case 0:
        if (sz === 3) {
          // MOVE SR,<ea>
          if (mode === 0) {
            this.setD(reg, 2, this.getSR());
            this.cycles += 6;
          } else {
            this.readOp(mode, reg, 2);
            this.writeOp(mode, reg, 2, this.getSR());
            this.cycles += 8;
          }
        } else {
          // NEGX
          const dst = this.readOp(mode, reg, size);
          const res = this.subOp(dst, 0, this.x, size);
          if (res !== 0) this.z = 0;
          this.x = this.c;
          this.writeOp(mode, reg, size, res);
          this.cycles += mode === 0 ? (size === 4 ? 6 : 4) : size === 4 ? 12 : 8;
        }
        return;
      case 1:
        if (sz === 3) {
          this.illegal();
          return;
        }
        // CLR (the 68000 reads the operand before writing it: timing.ts readsBeforeWrite)
        this.readOp(mode, reg, size);
        this.writeOp(mode, reg, size, 0);
        this.logic(0, size);
        this.cycles += mode === 0 ? (size === 4 ? 6 : 4) : size === 4 ? 12 : 8;
        return;
      case 2:
        if (sz === 3) {
          // MOVE <ea>,CCR
          this.setCCR(this.readOp(mode, reg, 2) & 0xff);
          this.cycles += 12;
        } else {
          // NEG
          const dst = this.readOp(mode, reg, size);
          const res = this.subOp(dst, 0, 0, size);
          this.z = res === 0 ? 1 : 0;
          this.x = this.c;
          this.writeOp(mode, reg, size, res);
          this.cycles += mode === 0 ? (size === 4 ? 6 : 4) : size === 4 ? 12 : 8;
        }
        return;
      case 3:
        if (sz === 3) {
          // MOVE <ea>,SR
          if (!this.s) {
            this.privilege();
            return;
          }
          this.setSR(this.readOp(mode, reg, 2));
          this.afterSrChange();
          this.cycles += 12;
        } else {
          // NOT
          const res = (~this.readOp(mode, reg, size) & MASK[size]) >>> 0;
          this.logic(res, size);
          this.writeOp(mode, reg, size, res);
          this.cycles += mode === 0 ? (size === 4 ? 6 : 4) : size === 4 ? 12 : 8;
        }
        return;
      case 4:
        this.group48(op, mode, reg, sz, idx);
        return;
      case 5:
        if (sz === 3) {
          // TAS (ILLEGAL, $4AFC, is TAS #imm and was refused above)
          const v = this.readOp(mode, reg, 1);
          this.logic(v, 1);
          if (mode === 0) {
            this.setD(reg, 1, v | 0x80);
            this.cycles += 4;
          } else {
            if (this.tasWriteback) this.writeOp(mode, reg, 1, v | 0x80);
            this.cycles += 10;
          }
        } else {
          // TST
          this.logic(this.readOp(mode, reg, size), size);
          this.cycles += 4;
        }
        return;
      case 6:
        if (sz >= 2 && MOVEM_MR[idx]) this.movemToRegs(mode, reg, sz === 2 ? 2 : 4, idx);
        else this.illegal();
        return;
      default:
        this.group4E(op, mode, reg, idx);
        return;
    }
  }

  private group48(_op: number, mode: number, reg: number, sz: number, idx: number): void {
    switch (sz) {
      case 0: {
        // NBCD (BCD arithmetic and flag handling follow Musashi, MIT licence; docs/THIRD_PARTY.md)
        if (!M68k.alterable(mode, reg)) {
          this.illegal();
          return;
        }
        const dst = this.readOp(mode, reg, 1);
        let res = (0x9a - dst - this.x) & 0xff;
        if (res !== 0x9a) {
          let v = ~res;
          if ((res & 0x0f) === 0x0a) res = (res & 0xf0) + 0x10;
          res &= 0xff;
          v &= res;
          this.v = (v >> 7) & 1;
          this.writeOp(mode, reg, 1, res);
          if (res !== 0) this.z = 0;
          this.c = 1;
          this.x = 1;
        } else {
          this.v = 0;
          this.c = 0;
          this.x = 0;
        }
        this.n = (res >> 7) & 1;
        this.cycles += mode === 0 ? 6 : 8;
        return;
      }
      case 1:
        if (mode === 0) {
          // SWAP
          const v = this.r[reg];
          const res = ((v << 16) | (v >>> 16)) >>> 0;
          this.r[reg] = res;
          this.logic(res, 4);
          this.cycles += 4;
        } else if (PEA_CYC[idx]) {
          this.push32(this.eaAddr(mode, reg, 4));
          this.cycles += PEA_CYC[idx];
        } else {
          this.illegal();
        }
        return;
      default: {
        const size = sz === 2 ? 2 : 4;
        if (mode === 0) {
          // EXT
          if (size === 2) {
            const res = sext8(this.r[reg]) & 0xffff;
            this.setD(reg, 2, res);
            this.logic(res, 2);
          } else {
            const res = sext16(this.r[reg]);
            this.r[reg] = res;
            this.logic(res >>> 0, 4);
          }
          this.cycles += 4;
          return;
        }
        if (!MOVEM_RM[idx]) {
          this.illegal();
          return;
        }
        // MOVEM registers to memory
        const list = this.fetch16();
        let count = 0;
        if (mode === 4) {
          let a = this.r[8 + reg];
          for (let i = 0; i < 16; i++) {
            if (list & (1 << i)) {
              a = (a - size) | 0;
              this.wr(a, size, this.r[15 - i]);
              count++;
            }
          }
          this.r[8 + reg] = a;
        } else {
          let a = this.eaAddr(mode, reg, size);
          for (let i = 0; i < 16; i++) {
            if (list & (1 << i)) {
              this.wr(a, size, this.r[i]);
              a = (a + size) | 0;
              count++;
            }
          }
        }
        this.cycles += MOVEM_RM[idx] + count * (size === 4 ? 8 : 4);
        return;
      }
    }
  }

  private movemToRegs(mode: number, reg: number, size: number, idx: number): void {
    const list = this.fetch16();
    const prog = mode === 7 && (reg === 2 || reg === 3);
    let a = mode === 3 ? this.r[8 + reg] : this.eaAddr(mode, reg, size);
    let count = 0;
    for (let i = 0; i < 16; i++) {
      if (list & (1 << i)) {
        const v = prog ? (size === 2 ? this.rd16Prog(a) : this.rd32Prog(a)) : size === 2 ? this.rd16(a) : this.rd32(a);
        this.r[i] = size === 2 ? sext16(v) : v;
        a = (a + size) | 0;
        count++;
      }
    }
    if (mode === 3) this.r[8 + reg] = a;
    this.cycles += MOVEM_MR[idx] + count * (size === 4 ? 8 : 4);
  }

  private group4E(op: number, mode: number, reg: number, idx: number): void {
    switch ((op >> 6) & 3) {
      case 2:
        if (!JSR_CYC[idx]) break;
        {
          const a = this.eaAddr(mode, reg, 4);
          if (a & 1) this.faultProgRead(a);
          this.push32(this.pc);
          this.pc = a | 0;
          this.cycles += JSR_CYC[idx];
        }
        return;
      case 3:
        if (!JMP_CYC[idx]) break;
        this.jumpTo(this.eaAddr(mode, reg, 4));
        this.cycles += JMP_CYC[idx];
        return;
      case 1:
        switch (mode) {
          case 0:
          case 1:
            this.exception(32 + (op & 15), 34);
            return;
          case 2: {
            // LINK
            this.push32(this.r[8 + reg]);
            this.r[8 + reg] = this.r[15];
            this.r[15] += sext16(this.fetch16());
            this.cycles += 16;
            return;
          }
          case 3:
            // UNLK
            this.r[15] = this.r[8 + reg];
            this.r[8 + reg] = this.pop32();
            this.cycles += 12;
            return;
          case 4:
            if (!this.s) {
              this.privilege();
              return;
            }
            this.otherSp = this.r[8 + reg];
            this.cycles += 4;
            return;
          case 5:
            if (!this.s) {
              this.privilege();
              return;
            }
            this.r[8 + reg] = this.otherSp;
            this.cycles += 4;
            return;
          case 6:
            switch (reg) {
              case 0:
                if (!this.s) {
                  this.privilege();
                  return;
                }
                if (this.onReset) this.onReset();
                this.cycles += 132;
                return;
              case 1:
                this.cycles += 4;
                return;
              case 2:
                if (!this.s) {
                  this.privilege();
                  return;
                }
                this.setSR(this.fetch16());
                this.stopped = true;
                this.cycles += 4;
                return;
              case 3: {
                if (!this.s) {
                  this.privilege();
                  return;
                }
                const sr = this.pop16();
                const target = this.pop32() | 0;
                this.setSR(sr);
                this.jumpTo(target);
                this.afterSrChange();
                this.cycles += 20;
                return;
              }
              case 5:
                this.jumpTo(this.pop32() | 0);
                this.cycles += 16;
                return;
              case 6:
                if (this.v) this.exception(7, 34);
                else this.cycles += 4;
                return;
              case 7: {
                const ccr = this.pop16();
                const target = this.pop32() | 0;
                this.setCCR(ccr);
                this.jumpTo(target);
                this.cycles += 20;
                return;
              }
            }
        }
        break;
    }
    this.illegal();
  }

  // ---------------------------------------------------------------- group 5: ADDQ, SUBQ, Scc, DBcc

  private group5(op: number): void {
    const mode = (op >> 3) & 7;
    const reg = op & 7;
    const sz = (op >> 6) & 3;
    if (sz === 3) {
      const cc = (op >> 8) & 15;
      if (mode === 1) {
        // DBcc
        const base = this.pc;
        const disp = sext16(this.fetch16());
        // Fixed cost 10 (the looping case); the two exits take longer.
        if (this.cond(cc)) {
          this.cycles += 12;
        } else {
          const count = (this.r[reg] - 1) & 0xffff;
          this.setD(reg, 2, count);
          if (count !== 0xffff) {
            this.jumpTo((base + disp) | 0);
            this.cycles += 10;
          } else {
            this.cycles += 14;
          }
        }
        return;
      }
      // Scc
      if (!M68k.alterable(mode, reg)) {
        this.illegal();
        return;
      }
      const take = this.cond(cc);
      if (mode === 0) {
        this.setD(reg, 1, take ? 0xff : 0);
        this.cycles += take ? 6 : 4;
      } else {
        this.readOp(mode, reg, 1);
        this.writeOp(mode, reg, 1, take ? 0xff : 0);
        this.cycles += 8;
      }
      return;
    }
    const size = 1 << sz;
    const data = (op >> 9) & 7 || 8;
    const isSub = (op & 0x100) !== 0;
    if ((mode === 1 && size === 1) || (mode === 7 && reg > 1)) {
      this.illegal();
      return;
    }
    if (mode === 1) {
      this.r[8 + reg] += isSub ? -data : data;
      this.cycles += 8;
      return;
    }
    const dst = this.readOp(mode, reg, size);
    const res = isSub ? this.subOp(data, dst, 0, size) : this.addOp(data, dst, 0, size);
    this.z = res === 0 ? 1 : 0;
    this.x = this.c;
    this.writeOp(mode, reg, size, res);
    this.cycles += mode === 0 ? (size === 4 ? 8 : 4) : size === 4 ? 12 : 8;
  }

  // ---------------------------------------------------------------- group 6: branches

  private group6(op: number): void {
    const cc = (op >> 8) & 15;
    const base = this.pc;
    let disp = sext8(op & 0xff);
    const wide = disp === 0;
    if (wide) disp = sext16(this.fetch16());
    if (cc === 1) {
      const target = (base + disp) | 0;
      if (target & 1) this.faultProgRead(target);
      this.push32(this.pc);
      this.pc = target;
      this.cycles += 18;
    } else if (this.cond(cc)) {
      this.jumpTo((base + disp) | 0);
      this.cycles += 10;
    } else {
      this.cycles += wide ? 12 : 8;
    }
  }

  // ---------------------------------------------------------------- groups 8 and C: OR, AND, DIV, MUL, BCD, EXG

  private group8C(op: number, isAnd: boolean): void {
    const mode = (op >> 3) & 7;
    const reg = op & 7;
    const dreg = (op >> 9) & 7;
    const opmode = (op >> 6) & 7;
    if (opmode === 3 || opmode === 7) {
      if (mode === 1) {
        this.illegal();
        return;
      }
      if (isAnd) this.mul(opmode === 7, mode, reg, dreg);
      else this.div(opmode === 7, mode, reg, dreg);
      return;
    }
    if (opmode >= 4 && mode <= 1) {
      if (opmode === 4) {
        this.bcd(isAnd, mode === 1, reg, dreg);
        return;
      }
      if (isAnd) {
        // EXG
        let a = -1;
        let b = -1;
        if (opmode === 5 && mode === 0) {
          a = dreg;
          b = reg;
        } else if (opmode === 5 && mode === 1) {
          a = 8 + dreg;
          b = 8 + reg;
        } else if (opmode === 6 && mode === 1) {
          a = dreg;
          b = 8 + reg;
        }
        if (a >= 0) {
          const t = this.r[a];
          this.r[a] = this.r[b];
          this.r[b] = t;
          this.cycles += 6;
          return;
        }
      }
      this.illegal();
      return;
    }
    const size = 1 << (opmode & 3);
    if (opmode < 4 ? mode === 1 : !M68k.alterable(mode, reg)) {
      this.illegal();
      return;
    }
    if (opmode < 4) {
      const src = this.readOp(mode, reg, size);
      const d = this.getD(dreg, size);
      const res = (isAnd ? d & src : d | src) >>> 0;
      this.logic(res, size);
      this.setD(dreg, size, res);
      this.cycles += size === 4 ? (mode <= 1 || (mode === 7 && reg === 4) ? 8 : 6) : 4;
    } else {
      const dst = this.readOp(mode, reg, size);
      const s = this.getD(dreg, size);
      const res = (isAnd ? dst & s : dst | s) >>> 0;
      this.logic(res, size);
      this.writeOp(mode, reg, size, res);
      this.cycles += size === 4 ? 12 : 8;
    }
  }

  private mul(signed: boolean, mode: number, reg: number, dreg: number): void {
    const src = this.readOp(mode, reg, 2);
    let res: number;
    let internal: number;
    if (signed) {
      res = (sext16(src) * sext16(this.r[dreg])) >>> 0;
      internal = 38 + 2 * popcount16((src << 1) ^ src);
    } else {
      res = (src * (this.r[dreg] & 0xffff)) >>> 0;
      internal = 38 + 2 * popcount16(src);
    }
    this.cycles += internal;
    this.r[dreg] = res;
    this.logic(res, 4);
  }

  private div(signed: boolean, mode: number, reg: number, dreg: number): void {
    const src = this.readOp(mode, reg, 2);
    if (src === 0) {
      this.exception(5, 38);
      return;
    }
    this.c = 0;
    if (signed) {
      const divisor = sext16(src);
      const dividend = this.r[dreg];
      const cyc = divsCycles(dividend, divisor);
      this.cycles += cyc;
      const q = Math.trunc(dividend / divisor);
      if (q > 32767 || q < -32768) {
        this.v = 1;
        this.n = 1;
        return;
      }
      const rem = dividend % divisor;
      this.r[dreg] = ((rem & 0xffff) << 16) | (q & 0xffff);
      this.n = q < 0 ? 1 : 0;
      this.z = q === 0 ? 1 : 0;
      this.v = 0;
    } else {
      const dividend = this.r[dreg] >>> 0;
      const cyc = divuCycles(dividend, src);
      this.cycles += cyc;
      const q = Math.floor(dividend / src);
      if (q > 0xffff) {
        this.v = 1;
        this.n = 1;
        return;
      }
      const rem = dividend % src;
      this.r[dreg] = (rem << 16) | q;
      this.n = (q >> 15) & 1;
      this.z = q === 0 ? 1 : 0;
      this.v = 0;
    }
  }

  /** ABCD (add) or SBCD, register or -(Ay),-(Ax) form. */
  private bcd(isAdd: boolean, memory: boolean, ry: number, rx: number): void {
    let src: number;
    let dst: number;
    let da = 0;
    if (memory) {
      src = this.rd8(this.eaAddr(4, ry, 1));
      da = this.eaAddr(4, rx, 1);
      dst = this.rd8(da);
    } else {
      src = this.r[ry] & 0xff;
      dst = this.r[rx] & 0xff;
    }
    // ABCD / SBCD (BCD arithmetic and flag handling follow Musashi, MIT licence; docs/THIRD_PARTY.md)
    let res: number;
    let v: number;
    if (isAdd) {
      res = (src & 0x0f) + (dst & 0x0f) + this.x;
      v = ~res;
      if (res > 9) res += 6;
      res += (src & 0xf0) + (dst & 0xf0);
      this.c = res > 0x99 ? 1 : 0;
      if (this.c) res -= 0xa0;
    } else {
      res = ((dst & 0x0f) - (src & 0x0f) - this.x) >>> 0;
      v = ~res;
      if (res > 9) res = (res - 6) >>> 0;
      res = (res + (dst & 0xf0) - (src & 0xf0)) >>> 0;
      this.c = res > 0x99 ? 1 : 0;
      if (this.c) res = (res + 0xa0) >>> 0;
    }
    this.x = this.c;
    res &= 0xff;
    this.v = ((v & res) >> 7) & 1;
    this.n = (res >> 7) & 1;
    if (res !== 0) this.z = 0;
    if (memory) {
      this.wr8(da, res);
      this.cycles += 18;
    } else {
      this.setD(rx, 1, res);
      this.cycles += 6;
    }
  }

  // ---------------------------------------------------------------- groups 9 and D: SUB, ADD

  private group9D(op: number, isAdd: boolean): void {
    const mode = (op >> 3) & 7;
    const reg = op & 7;
    const dreg = (op >> 9) & 7;
    const opmode = (op >> 6) & 7;
    if (opmode === 3 || opmode === 7) {
      // ADDA, SUBA
      const size = opmode === 3 ? 2 : 4;
      let src = this.readOp(mode, reg, size);
      if (size === 2) src = sext16(src);
      this.r[8 + dreg] = isAdd ? this.r[8 + dreg] + src : this.r[8 + dreg] - src;
      this.cycles += size === 2 || mode <= 1 || (mode === 7 && reg === 4) ? 8 : 6;
      return;
    }
    const size = 1 << (opmode & 3);
    if (opmode >= 4 && mode <= 1) {
      // ADDX, SUBX
      let src: number;
      let dst: number;
      let da = 0;
      if (mode === 1) {
        src = this.rd(this.eaAddr(4, reg, size), size);
        da = this.eaAddr(4, dreg, size);
        dst = this.rd(da, size);
      } else {
        src = this.getD(reg, size);
        dst = this.getD(dreg, size);
      }
      const res = isAdd ? this.addOp(src, dst, this.x, size) : this.subOp(src, dst, this.x, size);
      if (res !== 0) this.z = 0;
      this.x = this.c;
      if (mode === 1) {
        this.wr(da, size, res);
        this.cycles += size === 4 ? 30 : 18;
      } else {
        this.setD(dreg, size, res);
        this.cycles += size === 4 ? 8 : 4;
      }
      return;
    }
    if (opmode < 4 ? mode === 1 && size === 1 : !M68k.alterable(mode, reg)) {
      this.illegal();
      return;
    }
    if (opmode < 4) {
      const src = this.readOp(mode, reg, size);
      const d = this.getD(dreg, size);
      const res = isAdd ? this.addOp(src, d, 0, size) : this.subOp(src, d, 0, size);
      this.z = res === 0 ? 1 : 0;
      this.x = this.c;
      this.setD(dreg, size, res);
      this.cycles += size === 4 ? (mode <= 1 || (mode === 7 && reg === 4) ? 8 : 6) : 4;
    } else {
      const dst = this.readOp(mode, reg, size);
      const s = this.getD(dreg, size);
      const res = isAdd ? this.addOp(s, dst, 0, size) : this.subOp(s, dst, 0, size);
      this.z = res === 0 ? 1 : 0;
      this.x = this.c;
      this.writeOp(mode, reg, size, res);
      this.cycles += size === 4 ? 12 : 8;
    }
  }

  // ---------------------------------------------------------------- group B: CMP, CMPA, CMPM, EOR

  private groupB(op: number): void {
    const mode = (op >> 3) & 7;
    const reg = op & 7;
    const dreg = (op >> 9) & 7;
    const opmode = (op >> 6) & 7;
    if (opmode === 3 || opmode === 7) {
      // CMPA
      const size = opmode === 3 ? 2 : 4;
      let src = this.readOp(mode, reg, size);
      if (size === 2) src = sext16(src) >>> 0;
      const res = this.subOp(src, this.r[8 + dreg] >>> 0, 0, 4);
      this.z = res === 0 ? 1 : 0;
      this.cycles += 6;
      return;
    }
    const size = 1 << (opmode & 3);
    // CMP.B An and EOR to a PC-relative or immediate operand (mode 1 here is CMPM).
    if (opmode < 4 ? mode === 1 && size === 1 : mode === 7 && reg > 1) {
      this.illegal();
      return;
    }
    if (opmode < 4) {
      const src = this.readOp(mode, reg, size);
      const res = this.subOp(src, this.getD(dreg, size), 0, size);
      this.z = res === 0 ? 1 : 0;
      this.cycles += size === 4 ? 6 : 4;
      return;
    }
    if (mode === 1) {
      // CMPM
      const src = this.rd(this.eaAddr(3, reg, size), size);
      const dst = this.rd(this.eaAddr(3, dreg, size), size);
      const res = this.subOp(src, dst, 0, size);
      this.z = res === 0 ? 1 : 0;
      this.cycles += size === 4 ? 20 : 12;
      return;
    }
    // EOR
    const dst = this.readOp(mode, reg, size);
    const res = (dst ^ this.getD(dreg, size)) >>> 0;
    this.logic(res, size);
    this.writeOp(mode, reg, size, res);
    this.cycles += mode === 0 ? (size === 4 ? 8 : 4) : size === 4 ? 12 : 8;
  }

  // ---------------------------------------------------------------- group E: shifts and rotates

  private groupE(op: number): void {
    const sz = (op >> 6) & 3;
    const left = (op & 0x100) !== 0;
    if (sz === 3) {
      // Memory form: one bit, word sized
      const mode = (op >> 3) & 7;
      const reg = op & 7;
      if (op & 0x800 || mode === 0 || !M68k.alterable(mode, reg)) {
        this.illegal();
        return;
      }
      const v = this.readOp(mode, reg, 2);
      this.writeOp(mode, reg, 2, this.shift((op >> 9) & 3, left, 1, v, 2));
      this.cycles += 8;
      return;
    }
    const size = 1 << sz;
    const reg = op & 7;
    const field = (op >> 9) & 7;
    const count = op & 0x20 ? this.r[field] & 63 : field || 8;
    this.setD(reg, size, this.shift((op >> 3) & 3, left, count, this.getD(reg, size), size));
    this.cycles += (size === 4 ? 8 : 6) + 2 * count;
  }

  /** type: 0 arithmetic, 1 logical, 2 rotate through X, 3 rotate. */
  private shift(type: number, left: boolean, count: number, v: number, size: number): number {
    const msb = MSB[size];
    const mask = MASK[size];
    let c = 0;
    let x = this.x;
    let ovf = 0;
    if (count === 0) {
      c = type === 2 ? x : 0;
    }
    for (let i = 0; i < count; i++) {
      if (left) {
        c = v & msb ? 1 : 0;
        v = ((v << 1) & mask) >>> 0;
        if (type === 2) v = (v | x) >>> 0;
        else if (type === 3) v = (v | c) >>> 0;
        else if (type === 0 && (v & msb ? 1 : 0) !== c) ovf = 1;
      } else {
        c = v & 1;
        const top = type === 0 ? v & msb : type === 1 ? 0 : type === 2 ? (x ? msb : 0) : c ? msb : 0;
        v = ((v >>> 1) | top) >>> 0;
      }
      if (type !== 3) x = c;
    }
    this.c = c;
    this.x = x;
    this.v = ovf;
    this.n = v & msb ? 1 : 0;
    this.z = v === 0 ? 1 : 0;
    return v;
  }
}
