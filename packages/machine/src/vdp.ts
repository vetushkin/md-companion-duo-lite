// The Sega 315-5313 Video Display Processor (VDP),
// written from public documents: Charles MacDonald's Genesis VDP documentation, hardware notes and
// mode 5 HV counter notes; Kabuto's hardware notes (plutiedev.com/mirror/kabuto-hardware-notes);
// plutiedev.com's VDP pages; the Mega Drive wiki (md.railgun.works); and the measurements by Nemesis,
// Mask of Destiny, HardWareMan, Eke, TmEE and others in SpritesMind's forum (gendev.spritesmind.net).
// "No public source" below marks what these leave open, and says what this file does.

import { newRaster } from "./raster.ts";

export const MCLK_PER_LINE = 3420;
export const LINES_PER_FRAME = 262;
export const PAL_LINES_PER_FRAME = 313;
export const ACTIVE_LINES = 224;
export const TALL_LINES = 240;

// Derived from the measured pixel clock and HCounter (Nemesis, HardWareMan):
// VCounter increments at internal HCounter 0x149->0x14A (H40) / 0x109->0x10A (H32).
// V-Int / F flag sets at internal HCounter 0x000->0x001.
// H40: 91 pixels (0x14A..0x16C, 0x1C9..0x1FF, 0x000) * 8 MCLK + 60 MCLK EDCLK slow cycles = 788 MCLK.
// H32: 77 pixels (0x10A..0x127, 0x1D2..0x1FF, 0x000) * 10 MCLK = 770 MCLK.
export const VINT_OFFSET_H40 = 788;
export const VINT_OFFSET_H32 = 770;

// Status register bit masks
const STAT_PAL = 0x0001;
const STAT_DMA = 0x0002;
const STAT_HB = 0x0004;
const STAT_VB = 0x0008;
const STAT_ODD = 0x0010;
const STAT_SCOL = 0x0020;
const STAT_SOVR = 0x0040;
const STAT_VIP = 0x0080;
const STAT_FULL = 0x0100;
const STAT_EMPT = 0x0200;

// H40 EDCLK per-pixel duration table for internal HCounter 0x1CD..0x1ED (33 pixels, 324 MCLK total).
// Built from HardWareMan's and Nemesis's measurements (4 bursts of 15 EDCLK @ MCLK/5 separated by 3x 2 EDCLK @ MCLK/4).
// Each entry is the cumulative MCLK at the start of pixel offset i from 0x1CD (starting at lineMclk = 312).
const H40_HSYNC_MCLK: number[] = (() => {
  const edclkDivs: number[] = [];
  for (let b = 0; b < 4; b++) {
    for (let i = 0; i < 15; i++) edclkDivs.push(5);
    if (b < 3) {
      edclkDivs.push(4, 4);
    }
  }
  // 66 EDCLK ticks = 33 pixels (0x1CD..0x1ED)
  const starts: number[] = [0];
  let sum = 0;
  for (let px = 0; px < 33; px++) {
    sum += edclkDivs[px * 2] + edclkDivs[px * 2 + 1];
    starts.push(sum);
  }
  return starts; // length 34, starts[33] === 324
})();

export interface VdpHost {
  dmaRead16(addr: number): number;
  cpuMclk(): number;
  setCpuMclk(mclk: number): void;
  setIrq(level: number, delayed: boolean): void;
  openBus(): number;
  busDmaChunk?(end: number, finished: boolean): void;
  count(key: string): void;
}

export interface VdpState {
  cleanRoomVdp?: number;
  reg: Uint8Array;
  vram: Uint8Array;
  cram: Uint16Array;
  vsram: Uint16Array;
  sat?: Uint8Array;
  spriteLine?: Uint8Array;
  status: number;
  line: number;
  pictureLines: number;
  pal?: boolean;
  lineStartMclk?: number;
  pending?: boolean;
  code?: number;
  addr?: number;
  readBuffer?: number;
  hvLatched?: number;
  vintPending?: boolean;
  hintPending?: boolean;
  hintCounter?: number;
  fifoDrain?: number[];
  fifoRing?: number[];
  fifoIdx?: number;
  dmaFillArmed?: boolean;
  busDmaRemaining?: number;
  busDmaTarget?: number;
  busDmaHigh?: number;
  busDmaLow?: number;
  busDmaEnd?: number;
  busDmaActive?: boolean;
  internalDmaBytes?: number;
  internalDmaEndMclk?: number;
  internalDmaIsCopy?: boolean;
  prevLineLastXNonZero?: boolean;
}

export class Vdp {
  readonly reg = new Uint8Array(32);
  readonly raster = newRaster();
  readonly vram = this.raster?.vram ?? new Uint8Array(0x10000);
  readonly cram = new Uint16Array(64);
  readonly vsram = this.raster?.vsram ?? new Uint16Array(64);
  readonly sat = this.raster?.sat ?? new Uint8Array(1024);

  status: number;
  line = ACTIVE_LINES;
  pictureLines = ACTIVE_LINES;
  linesPerFrame: number;
  pal: boolean;
  statusReadDelay = 0;
  hvReadDelay = 0;
  onLine: ((line: number) => void) | null = null;

  private readonly host: VdpHost;
  private lineStartMclk = 0;

  // Control port command state
  private pending = false;
  private code = 0;
  private addr = 0;
  private readBuffer = 0;
  private hvLatched = 0;

  // Interrupts
  private vintPending = false;
  private hintPending = false;
  private hintCounter = 0xff;

  // 4-word Write FIFO timing & ring buffer
  private fifoDrain: number[] = [];
  private fifoRing: number[] = [0, 0, 0, 0];
  private fifoIdx = 0;

  // DMA state
  private dmaFillArmed = false;
  private busDmaRemaining = 0;
  private busDmaTarget = 0;
  private busDmaHigh = 0;
  private busDmaLow = 0;
  private busDmaEnd = 0;
  private busDmaActive = false;
  private readonly busDmaView = { end: 0, remaining: 0 };

  private internalDmaBytes = 0;
  private internalDmaEndMclk = 0;
  private internalDmaIsCopy = false;

  // 512-pixel persistent sprite line buffer for Phase 3/4 collision detection
  private readonly spriteLine = this.raster?.collision ?? new Uint8Array(512);
  private prevLineLastXNonZero = false;

  constructor(host: VdpHost, pal = false) {
    this.host = host;
    this.pal = pal;
    this.linesPerFrame = pal ? PAL_LINES_PER_FRAME : LINES_PER_FRAME;
    // No public source gives the power-on registers: 0 here for all except reg[10] = 0xFF.
    this.reg[10] = 0xff;
    this.hintCounter = 0xff;
    this.status = (pal ? STAT_PAL : 0) | STAT_VB;
  }

  snapshot(): VdpState {
    return {
      cleanRoomVdp: 1,
      reg: this.reg.slice(),
      vram: this.vram.slice(),
      cram: this.cram.slice(),
      vsram: this.vsram.slice(),
      sat: this.sat.slice(),
      spriteLine: this.spriteLine.slice(),
      status: this.status,
      line: this.line,
      pictureLines: this.pictureLines,
      pal: this.pal,
      lineStartMclk: this.lineStartMclk,
      pending: this.pending,
      code: this.code,
      addr: this.addr,
      readBuffer: this.readBuffer,
      hvLatched: this.hvLatched,
      vintPending: this.vintPending,
      hintPending: this.hintPending,
      hintCounter: this.hintCounter,
      fifoDrain: this.fifoDrain.slice(),
      fifoRing: this.fifoRing.slice(),
      fifoIdx: this.fifoIdx,
      dmaFillArmed: this.dmaFillArmed,
      busDmaRemaining: this.busDmaRemaining,
      busDmaTarget: this.busDmaTarget,
      busDmaHigh: this.busDmaHigh,
      busDmaLow: this.busDmaLow,
      busDmaEnd: this.busDmaEnd,
      busDmaActive: this.busDmaActive,
      internalDmaBytes: this.internalDmaBytes,
      internalDmaEndMclk: this.internalDmaEndMclk,
      internalDmaIsCopy: this.internalDmaIsCopy,
      prevLineLastXNonZero: this.prevLineLastXNonZero,
    };
  }

  restore(state: VdpState): void {
    this.reg.set(state.reg);
    this.vram.set(state.vram);
    this.cram.set(state.cram);
    this.vsram.set(state.vsram);
    this.status = state.status;
    this.line = state.line;
    this.pictureLines = state.pictureLines;

    if (state.sat) {
      this.sat.set(state.sat);
    } else {
      this.rebuildSatFromVram();
    }

    if (state.spriteLine) {
      this.spriteLine.set(state.spriteLine);
    } else {
      this.spriteLine.fill(0);
    }

    // `cleanRoomVdp` only marks the layout of a saved state. A state without it may hold fields of the same names that mean something
    // else: ignore them and put command, FIFO, DMA and interrupts idle.
    const s: Partial<VdpState> = typeof state.cleanRoomVdp === "number" ? state : {};
    if (s !== state) this.status &= ~STAT_DMA;
    if (s.pal !== undefined) {
      this.pal = s.pal;
      this.linesPerFrame = this.pal ? PAL_LINES_PER_FRAME : LINES_PER_FRAME;
    }
    this.lineStartMclk = s.lineStartMclk ?? 0;
    this.pending = s.pending ?? false;
    this.code = s.code ?? 0;
    this.addr = s.addr ?? 0;
    this.readBuffer = s.readBuffer ?? 0;
    this.hvLatched = s.hvLatched ?? 0;
    this.vintPending = s.vintPending ?? (this.status & STAT_VIP) !== 0;
    this.hintPending = s.hintPending ?? false;
    this.hintCounter = s.hintCounter ?? this.reg[10];
    this.fifoDrain = s.fifoDrain ? s.fifoDrain.slice() : [];
    this.fifoRing = s.fifoRing ? s.fifoRing.slice() : [0, 0, 0, 0];
    this.fifoIdx = s.fifoIdx ?? 0;
    this.dmaFillArmed = s.dmaFillArmed ?? false;
    this.busDmaRemaining = s.busDmaRemaining ?? 0;
    this.busDmaTarget = s.busDmaTarget ?? 0;
    this.busDmaHigh = s.busDmaHigh ?? 0;
    this.busDmaLow = s.busDmaLow ?? 0;
    this.busDmaEnd = s.busDmaEnd ?? 0;
    this.busDmaActive = s.busDmaActive ?? false;
    this.internalDmaBytes = s.internalDmaBytes ?? 0;
    this.internalDmaEndMclk = s.internalDmaEndMclk ?? 0;
    this.internalDmaIsCopy = s.internalDmaIsCopy ?? false;
    this.prevLineLastXNonZero = s.prevLineLastXNonZero ?? false;
  }

  private rebuildSatFromVram(): void {
    const h40 = (this.reg[12] & 1) !== 0;
    const base = h40 ? (this.reg[5] & 0x7e) << 9 : (this.reg[5] & 0x7f) << 9;
    // Active SAT window is 640 bytes in H40 / 512 bytes in H32.
    const len = h40 ? 640 : 512;
    this.sat.fill(0);
    for (let i = 0; i < len; i++) {
      this.sat[i] = this.vram[(base + i) & 0xffff];
    }
  }

  beginFrame(): number {
    // V30 (240 lines) only on PAL with Reg $01 bit 3 set.
    this.pictureLines = this.pal && (this.reg[1] & 0x08) !== 0 ? TALL_LINES : ACTIVE_LINES;
    this.line = this.pictureLines;
    this.lineStartMclk = 0;

    // Shift any pending FIFO timestamps from the prior frame into the new frame's clock origin.
    const frameMclk = this.linesPerFrame * MCLK_PER_LINE;
    let write = 0;
    for (let i = 0; i < this.fifoDrain.length; i++) {
      const shifted = this.fifoDrain[i] - frameMclk;
      if (shifted > 0) this.fifoDrain[write++] = shifted;
    }
    this.fifoDrain.length = write;

    if (this.internalDmaEndMclk > 0) {
      this.internalDmaEndMclk = Math.max(0, this.internalDmaEndMclk - frameMclk);
    }

    if (this.busDmaRemaining === 0) {
      this.busDmaActive = false;
    }

    return this.pictureLines;
  }

  vintOffset(): number {
    return (this.reg[12] & 1) !== 0 ? VINT_OFFSET_H40 : VINT_OFFSET_H32;
  }

  startLine(line: number, lineStartMclk: number): void {
    this.line = line;
    this.lineStartMclk = lineStartMclk;

    // Update VB flag: set on VBlank lines (pictureLines .. linesPerFrame - 2), cleared on pre-render line
    // (linesPerFrame - 1 = 0x1FF) and active lines when DISP = 1; forced 1 when DISP = 0.
    const dispOn = (this.reg[1] & 0x40) !== 0;
    const inVBlank = line >= this.pictureLines && line < this.linesPerFrame - 1;
    if (inVBlank || !dispOn) {
      this.status |= STAT_VB;
    } else {
      this.status &= ~STAT_VB;
    }

    // Reload the H-Int counter on blanking lines (line >= pictureLines), decrement it on active lines
    // (0 .. pictureLines - 1). No public source gives the exact boundary.
    if (line < this.pictureLines) {
      this.hintCounter--;
      if (this.hintCounter < 0) {
        this.hintCounter = this.reg[10];
        this.hintPending = true;
        if ((this.reg[0] & 0x10) !== 0) this.updateIrq(false);
      }
    } else {
      this.hintCounter = this.reg[10];
    }

    // Advance internal DMA (VRAM Fill / VRAM Copy) busy timer across lines.
    if (this.internalDmaBytes > 0) {
      const rate = this.internalDmaRatePerLine();
      if (this.internalDmaBytes <= rate) {
        this.internalDmaEndMclk = lineStartMclk + Math.ceil((this.internalDmaBytes * MCLK_PER_LINE) / rate);
        this.internalDmaBytes = 0;
      } else {
        this.internalDmaBytes -= rate;
        this.internalDmaEndMclk = lineStartMclk + MCLK_PER_LINE;
      }
    } else if (this.internalDmaEndMclk > 0 && lineStartMclk >= this.internalDmaEndMclk) {
      this.internalDmaEndMclk = 0;
      if (this.busDmaRemaining === 0 && !this.dmaFillArmed) {
        this.status &= ~STAT_DMA;
      }
    }

    // Continue an in-progress 68000-bus DMA across scanlines.
    if (this.busDmaRemaining > 0) {
      this.runBusDmaSlice(lineStartMclk, lineStartMclk + MCLK_PER_LINE);
    }

    if (line < this.pictureLines) {
      this.scanSpriteFlags(line);
      if (this.onLine !== null) {
        this.onLine(line);
      }
    }
  }

  raiseVint(): void {
    this.vintPending = true;
    this.status |= STAT_VIP;
    // Toggle ODD flag in interlace modes; clear when non-interlaced.
    if ((this.reg[12] & 0x02) !== 0) {
      this.status ^= STAT_ODD;
    } else {
      this.status &= ~STAT_ODD;
    }
    this.updateIrq(false);
  }

  irqAck(): void {
    // Clear the pending flag matching the currently asserted /IPL level.
    if (this.vintPending && (this.reg[1] & 0x20) !== 0) {
      this.vintPending = false;
      this.status &= ~STAT_VIP;
    } else if (this.hintPending && (this.reg[0] & 0x10) !== 0) {
      this.hintPending = false;
    }
    this.updateIrq(false);
  }

  private updateIrq(delayed: boolean): void {
    let level = 0;
    if (this.vintPending && (this.reg[1] & 0x20) !== 0) {
      level = 6;
    } else if (this.hintPending && (this.reg[0] & 0x10) !== 0) {
      level = 4;
    }
    this.host.setIrq(level, delayed);
  }

  busDma(): { end: number; remaining: number } | null {
    if (!this.busDmaActive) return null;
    this.busDmaView.end = this.busDmaEnd;
    this.busDmaView.remaining = this.busDmaRemaining;
    return this.busDmaView;
  }

  readStatus(): number {
    this.pending = false;
    const mclk = this.host.cpuMclk() + this.statusReadDelay;
    this.drainFifoTo(mclk);

    const h40 = (this.reg[12] & 1) !== 0;
    const lineMclk = this.lineOffsetMclk(mclk);
    // H-Blank active window relative to line start (VCounter increment):
    // H32: 0x126..0x009 => 280..860 MCLK; H40: 0x166.5..0x00B.5 => 228..872 MCLK.
    const hb = h40 ? lineMclk >= 228 && lineMclk < 872 : lineMclk >= 280 && lineMclk < 860;

    if (this.internalDmaBytes === 0 && this.internalDmaEndMclk > 0 && mclk >= this.internalDmaEndMclk) {
      this.internalDmaEndMclk = 0;
      if (this.busDmaRemaining === 0 && !this.dmaFillArmed) {
        this.status &= ~STAT_DMA;
      }
    }

    let out = this.status & ~(STAT_HB | STAT_FULL | STAT_EMPT);
    if (hb) out |= STAT_HB;
    if (this.fifoDrain.length === 0) out |= STAT_EMPT;
    else if (this.fifoDrain.length >= 4) out |= STAT_FULL;

    // Top 6 bits (15..10) reflect floating open bus.
    out = (out & 0x03ff) | (this.host.openBus() & 0xfc00);

    // SOVR and SCOL clear on Status Register read.
    this.status &= ~(STAT_SOVR | STAT_SCOL);
    return out;
  }

  readHV(): number {
    if ((this.reg[0] & 0x02) !== 0) {
      return this.hvLatched;
    }
    return this.liveHV(this.host.cpuMclk() + this.hvReadDelay);
  }

  private lineOffsetMclk(mclk: number): number {
    const r = mclk % MCLK_PER_LINE;
    return r < 0 ? r + MCLK_PER_LINE : r;
  }

  private liveHV(mclk: number): number {
    const frameMclk = this.linesPerFrame * MCLK_PER_LINE;
    let t = mclk % frameMclk;
    if (t < 0) t += frameMclk;

    const slot = Math.floor(t / MCLK_PER_LINE);
    const lineMclk = t - slot * MCLK_PER_LINE;

    // Internal 9-bit VCounter from slot index (slot 0 = first VBlank line).
    const v9 = this.slotToV9(slot);

    // Interlace V-counter bit remapping.
    const lsm = (this.reg[12] >> 1) & 3;
    let vExt: number;
    if (lsm === 1) {
      vExt = (v9 & 0xfe) | ((v9 >> 8) & 1);
    } else if (lsm === 3) {
      vExt = ((v9 << 1) & 0xfe) | ((v9 >> 7) & 1);
    } else {
      vExt = v9 & 0xff;
    }

    // Internal 9-bit HCounter from lineMclk.
    const h9 = (this.reg[12] & 1) !== 0 ? this.mclkToH9H40(lineMclk) : this.mclkToH9H32(lineMclk);
    const hExt = (h9 >> 1) & 0xff;

    return ((vExt & 0xff) << 8) | hExt;
  }

  private slotToV9(slot: number): number {
    if (!this.pal) {
      // NTSC V28: [0..10] -> 0x0E0..0x0EA, [11..37] -> 0x1E5..0x1FF, [38..261] -> 0x000..0x0DF
      if (slot <= 10) return 0x0e0 + slot;
      if (slot <= 37) return 0x1e5 + (slot - 11);
      return slot - 38;
    }
    if (this.pictureLines === TALL_LINES) {
      // PAL V30: [0..26] -> 0x0F0..0x10A, [27..72] -> 0x1D2..0x1FF, [73..312] -> 0x000..0x0EF
      if (slot <= 26) return 0x0f0 + slot;
      if (slot <= 72) return 0x1d2 + (slot - 27);
      return slot - 73;
    }
    // PAL V28: [0..34] -> 0x0E0..0x102, [35..88] -> 0x1CA..0x1FF, [89..312] -> 0x000..0x0DF
    if (slot <= 34) return 0x0e0 + slot;
    if (slot <= 88) return 0x1ca + (slot - 35);
    return slot - 89;
  }

  private mclkToH9H32(lineMclk: number): number {
    const px = Math.floor(lineMclk / 10);
    if (px < 30) return 0x10a + px;
    if (px < 76) return 0x1d2 + (px - 30);
    return px - 76;
  }

  private mclkToH9H40(lineMclk: number): number {
    if (lineMclk < 280) return 0x14a + (lineMclk >> 3);
    if (lineMclk < 312) return 0x1c9 + ((lineMclk - 280) >> 3);
    if (lineMclk < 636) {
      const rel = lineMclk - 312;
      let lo = 0;
      let hi = 32;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (H40_HSYNC_MCLK[mid] <= rel) lo = mid;
        else hi = mid - 1;
      }
      return 0x1cd + lo;
    }
    if (lineMclk < 780) return 0x1ee + ((lineMclk - 636) >> 3);
    return (lineMclk - 780) >> 3;
  }

  writeControl(word: number): void {
    word &= 0xffff;
    if (!this.pending) {
      if ((word & 0xc000) === 0x8000) {
        // Register write
        const r = (word >> 8) & 0x1f;
        const val = word & 0xff;
        // Register write clears code register.
        this.code = 0;
        // Writes to register indices 24..31 are ignored and 0..23 always stored: no public source.
        if (r < 24) {
          this.writeRegister(r, val);
        }
        return;
      }
      // First half of 32-bit command
      this.addr = (this.addr & 0xc000) | (word & 0x3fff);
      this.code = (this.code & 0x3c) | ((word >> 14) & 0x03);
      this.pending = true;
      return;
    }

    // Second half of 32-bit command
    this.pending = false;
    this.addr = (this.addr & 0x3fff) | ((word & 0x0003) << 14);
    const hiCode = (word >> 2) & 0x3c;
    const dmaEnabled = (this.reg[1] & 0x10) !== 0;
    if (dmaEnabled) {
      this.code = (this.code & 0x03) | hiCode;
    } else {
      // M1 = 0 masks Control Port updates to CD5.
      this.code = (this.code & 0x23) | (hiCode & 0x1c);
    }

    if (dmaEnabled && (this.code & 0x20) !== 0) {
      this.triggerDma();
      return;
    }

    // Valid read command (CD0 = 0, CD4 = 0): prefetch first word into read buffer.
    if ((this.code & 0x11) === 0) {
      this.prefetchRead();
    }
  }

  private writeRegister(r: number, val: number): void {
    const prev = this.reg[r];
    this.reg[r] = val;

    if (r === 0) {
      // M3 (bit 1): rising edge freezes HV counter.
      if ((prev & 0x02) === 0 && (val & 0x02) !== 0) {
        this.hvLatched = this.liveHV(this.host.cpuMclk());
      }
      // IE1 (bit 4): H-Int enable changed.
      if (((prev ^ val) & 0x10) !== 0) {
        const enabling = (val & 0x10) !== 0;
        this.updateIrq(enabling);
      }
    } else if (r === 1) {
      // DISP (bit 6): forces VB = 1 when off.
      if (((prev ^ val) & 0x40) !== 0) {
        const inVBlank = this.line >= this.pictureLines && this.line < this.linesPerFrame - 1;
        if (inVBlank || (val & 0x40) === 0) {
          this.status |= STAT_VB;
        } else {
          this.status &= ~STAT_VB;
        }
      }
      // IE0 (bit 5): V-Int enable changed.
      if (((prev ^ val) & 0x20) !== 0) {
        const enabling = (val & 0x20) !== 0;
        this.updateIrq(enabling);
      }
    }
  }

  writeData(word: number): void {
    word &= 0xffff;
    this.pending = false;

    // Record in 4-word FIFO ring buffer for CRAM/VSRAM unused-bit reads & fill.
    this.fifoRing[this.fifoIdx] = word;
    this.fifoIdx = (this.fifoIdx + 1) & 3;

    // Queue write into 4-entry FIFO and stall CPU if full.
    // Memory is written at once; FIFO occupancy and the /DTACK stall count access slots. No public source
    // gives the exact commit and release edges.
    let now = this.host.cpuMclk();
    this.drainFifoTo(now);
    if (this.fifoDrain.length >= 4) {
      now = this.fifoDrain[0];
      this.host.setCpuMclk(now);
      this.drainFifoTo(now);
    }

    const target = this.code & 0x0f;
    const slotsNeeded = target === 1 ? 2 : 1; // 64 KB VRAM = 2 slots/word; CRAM/VSRAM = 1 slot/word
    const startMclk = this.fifoDrain.length > 0 ? Math.max(now, this.fifoDrain[this.fifoDrain.length - 1]) : now;
    const drainMclk = this.advanceExternalSlots(startMclk, slotsNeeded);
    this.fifoDrain.push(drainMclk);

    // Commit write to destination memory (ignores writes when configured for a read command).
    if ((this.code & 1) !== 0) {
      this.commitWrite(target, word, true);
    }

    // If a VRAM Fill was armed, this Data Port write triggers the fill loop after the initial normal write.
    if (this.dmaFillArmed) {
      this.dmaFillArmed = false;
      this.executeDmaFill(word);
    }
  }

  readData(): number {
    this.pending = false;
    const result = this.readBuffer;
    if ((this.code & 0x11) === 0) {
      this.prefetchRead();
    }
    return result;
  }

  private commitWrite(target: number, word: number, updateSat: boolean): void {
    if (target === 1) {
      // VRAM write: MSB -> addr, LSB -> addr ^ 1 (handles both even and odd addresses).
      const a = this.addr & 0xffff;
      const hi = (word >> 8) & 0xff;
      const lo = word & 0xff;
      this.vram[a] = hi;
      this.vram[a ^ 1] = lo;

      if (updateSat) {
        this.snoopSatWrite(a, hi);
        this.snoopSatWrite(a ^ 1, lo);
      }
    } else if (target === 3) {
      const idx = (this.addr >> 1) & 0x3f;
      this.cram[idx] = word & 0x0eee;
    } else if (target === 5) {
      const idx = (this.addr >> 1) & 0x3f;
      this.vsram[idx] = word & 0x07ff;
    }
    this.addr = (this.addr + this.reg[15]) & 0xffff;
  }

  private snoopSatWrite(vramAddr: number, byteVal: number): void {
    const h40 = (this.reg[12] & 1) !== 0;
    const satBase = h40 ? (this.reg[5] & 0x7e) << 9 : (this.reg[5] & 0x7f) << 9;
    // Active SAT cache window: 640 bytes (80 sprites) in H40, 512 bytes (64 sprites) in H32.
    const satSize = h40 ? 640 : 512;
    const offset = vramAddr - satBase;
    if (offset >= 0 && offset < satSize) {
      this.sat[offset] = byteVal;
    }
  }

  private prefetchRead(): void {
    const op = this.code & 0x0f;
    if (op === 0x00) {
      const a = this.addr & 0xfffe;
      this.readBuffer = (this.vram[a] << 8) | this.vram[a + 1];
      this.addr = (this.addr + this.reg[15]) & 0xffff;
    } else if (op === 0x04) {
      const idx = (this.addr >> 1) & 0x3f;
      const fifoWord = this.fifoRing[this.fifoIdx];
      this.readBuffer = (this.vsram[idx] & 0x07ff) | (fifoWord & 0xf800);
      this.addr = (this.addr + this.reg[15]) & 0xffff;
    } else if (op === 0x08) {
      const idx = (this.addr >> 1) & 0x3f;
      const fifoWord = this.fifoRing[this.fifoIdx];
      this.readBuffer = (this.cram[idx] & 0x0eee) | (fifoWord & 0xf111);
      this.addr = (this.addr + this.reg[15]) & 0xffff;
    } else if (op === 0x0c) {
      // Undocumented 8-bit VRAM read
      this.readBuffer = (this.vram[0xc000] << 8) | this.vram[this.addr & 0xffff];
      this.addr = (this.addr + this.reg[15]) & 0xffff;
    }
  }

  private drainFifoTo(mclk: number): void {
    let drop = 0;
    while (drop < this.fifoDrain.length && this.fifoDrain[drop] <= mclk) {
      drop++;
    }
    if (drop > 0) {
      this.fifoDrain.splice(0, drop);
    }
  }

  private externalSlotsPerLine(): number {
    const h40 = (this.reg[12] & 1) !== 0;
    // Line 0x1FF (linesPerFrame - 1) already executes rendering slots.
    const active = (this.status & STAT_VB) === 0;
    if (active) {
      return h40 ? 18 : 16; // measured (Kabuto, SpritesMind)
    }
    return h40 ? 204 : 166; // blanking slots, measured by Mask of Destiny
  }

  private advanceExternalSlots(startMclk: number, slots: number): number {
    const perLine = this.externalSlotsPerLine();
    return startMclk + Math.ceil((slots * MCLK_PER_LINE) / perLine);
  }

  // ------------------------------------------------------------------ DMA

  private triggerDma(): void {
    const dmd = (this.reg[23] >> 6) & 3;
    if (dmd === 2) {
      // VRAM Fill: arm and set DMA busy immediately; starts on next Data Port write.
      this.dmaFillArmed = true;
      this.status |= STAT_DMA;
      return;
    }
    if (dmd === 3) {
      // VRAM Copy.
      this.executeDmaCopy();
      return;
    }

    // 68000-Bus-to-VDP DMA (dmd === 0 || dmd === 1).
    let len = (this.reg[20] << 8) | this.reg[19];
    if (len === 0) len = 0x10000; // the length counts down past 0

    this.busDmaRemaining = len;
    this.busDmaTarget = this.code & 0x0f;
    this.busDmaHigh = (this.reg[23] & 0x7f) << 17; // DMD0 = SA23, bits 5..0 = SA22..SA17
    this.busDmaLow = ((this.reg[22] << 8) | this.reg[21]) & 0xffff;
    this.busDmaActive = true;
    this.status |= STAT_DMA;

    const now = this.host.cpuMclk();
    const lineEnd = this.lineStartMclk + MCLK_PER_LINE;
    this.runBusDmaSlice(now, lineEnd);
  }

  private busDmaWordsPerLine(target: number): number {
    const h40 = (this.reg[12] & 1) !== 0;
    const active = (this.status & STAT_VB) === 0;
    if (target === 1) {
      // 64 KB VRAM: 2 external slots per word => 9/102 (H40), 8/83 (H32)
      if (active) return h40 ? 9 : 8;
      return h40 ? 102 : 83;
    }
    // CRAM / VSRAM: 18/198 (H40), 16/161 (H32)
    if (active) return h40 ? 18 : 16;
    return h40 ? 198 : 161;
  }

  private runBusDmaSlice(startMclk: number, lineEndMclk: number): void {
    const wordsPerLine = this.busDmaWordsPerLine(this.busDmaTarget);
    const availMclk = Math.max(0, lineEndMclk - startMclk);

    // No public source splits up the /BR->/BG->/BGACK startup: no extra time here beyond the slot transfer rate.
    let count: number;
    let endMclk: number;
    let finished: boolean;

    const neededMclk = (this.busDmaRemaining * MCLK_PER_LINE) / wordsPerLine;
    if (neededMclk <= availMclk) {
      count = this.busDmaRemaining;
      endMclk = Math.min(lineEndMclk, startMclk + Math.round(neededMclk));
      finished = true;
    } else {
      count = Math.min(this.busDmaRemaining, Math.floor((availMclk * wordsPerLine) / MCLK_PER_LINE));
      endMclk = Math.max(startMclk, lineEndMclk);
      finished = false;
    }

    for (let i = 0; i < count; i++) {
      const srcAddr = (this.busDmaHigh | (this.busDmaLow << 1)) >>> 0;
      const word = this.host.dmaRead16(srcAddr) & 0xffff;
      // 68000-bus DMA passes through the 4-word Write FIFO.
      this.fifoRing[this.fifoIdx] = word;
      this.fifoIdx = (this.fifoIdx + 1) & 3;
      this.commitWrite(this.busDmaTarget, word, true);
      // 128 KB source wrap: only lower 16 bits (Reg $15-$16) increment; Reg $17 unchanged.
      this.busDmaLow = (this.busDmaLow + 1) & 0xffff;
    }

    this.busDmaRemaining -= count;
    // Update DMA length and source registers live.
    this.reg[19] = this.busDmaRemaining & 0xff;
    this.reg[20] = (this.busDmaRemaining >> 8) & 0xff;
    this.reg[21] = this.busDmaLow & 0xff;
    this.reg[22] = (this.busDmaLow >> 8) & 0xff;

    this.busDmaEnd = endMclk;
    this.host.setCpuMclk(endMclk);

    if (finished || this.busDmaRemaining === 0) {
      this.busDmaRemaining = 0;
      this.code &= ~0x20;
      if (this.internalDmaBytes === 0 && !this.dmaFillArmed) {
        this.status &= ~STAT_DMA;
      }
      this.host.busDmaChunk?.(endMclk, true);
    } else {
      this.host.busDmaChunk?.(endMclk, false);
    }
  }

  private executeDmaFill(triggerWord: number): void {
    let len = (this.reg[20] << 8) | this.reg[19];
    if (len === 0) len = 0x10000; // the length counts down past 0

    const target = this.code & 0x0f;
    const fillByte = (triggerWord >> 8) & 0xff;
    const inc = this.reg[15];

    if (target === 1) {
      // VRAM Fill loop: writes upper byte to addr ^ 1. It updates the SAT cache, as CPU and DMA writes do in
      // general; no public test covers a fill.
      for (let i = 0; i < len; i++) {
        const dst = (this.addr ^ 1) & 0xffff;
        this.vram[dst] = fillByte;
        this.snoopSatWrite(dst, fillByte);
        this.addr = (this.addr + inc) & 0xffff;
      }
    } else if (target === 3 || target === 5) {
      // Undocumented CRAM / VSRAM fill: writes next available FIFO entry.
      const fillWord = this.fifoRing[this.fifoIdx];
      for (let i = 0; i < len; i++) {
        if (target === 3) {
          this.cram[(this.addr >> 1) & 0x3f] = fillWord & 0x0eee;
        } else {
          this.vsram[(this.addr >> 1) & 0x3f] = fillWord & 0x07ff;
        }
        this.addr = (this.addr + inc) & 0xffff;
      }
    }

    // Post-DMA register updates: $13-$14 = 0, $15-$16 incremented by len mod 65536, $17 untouched.
    const src = (((this.reg[22] << 8) | this.reg[21]) + len) & 0xffff;
    this.reg[19] = 0;
    this.reg[20] = 0;
    this.reg[21] = src & 0xff;
    this.reg[22] = (src >> 8) & 0xff;
    this.code &= ~0x20;

    // Track DMA busy duration across scanlines (68000 continues running).
    // Initial 16-bit write consumes 2 VRAM slots before fill loop begins.
    this.internalDmaIsCopy = false;
    const fillStart = this.fifoDrain.length > 0 ? this.fifoDrain[this.fifoDrain.length - 1] : this.host.cpuMclk();
    this.scheduleInternalDmaBusy(len, fillStart);
  }

  private executeDmaCopy(): void {
    let len = (this.reg[20] << 8) | this.reg[19];
    if (len === 0) len = 0x10000; // the length counts down past 0

    let src = ((this.reg[22] << 8) | this.reg[21]) & 0xffff;
    const inc = this.reg[15];

    // Both source and destination use addr ^ 1. A copy updates the SAT cache, as CPU and DMA writes do in
    // general; no public test covers a copy.
    for (let i = 0; i < len; i++) {
      const val = this.vram[(src ^ 1) & 0xffff];
      const dst = (this.addr ^ 1) & 0xffff;
      this.vram[dst] = val;
      this.snoopSatWrite(dst, val);
      src = (src + 1) & 0xffff;
      this.addr = (this.addr + inc) & 0xffff;
    }

    this.reg[19] = 0;
    this.reg[20] = 0;
    this.reg[21] = src & 0xff;
    this.reg[22] = (src >> 8) & 0xff;
    this.code &= ~0x20;

    this.internalDmaIsCopy = true;
    this.scheduleInternalDmaBusy(len, this.host.cpuMclk());
  }

  private scheduleInternalDmaBusy(bytes: number, startMclk: number): void {
    const rate = this.internalDmaRatePerLine();
    const lineEnd = this.lineStartMclk + MCLK_PER_LINE;
    const remMclk = Math.max(0, lineEnd - startMclk);
    const lineRemaining = Math.floor((rate * remMclk) / MCLK_PER_LINE);
    this.status |= STAT_DMA;
    if (bytes <= lineRemaining) {
      this.internalDmaBytes = 0;
      this.internalDmaEndMclk = startMclk + Math.ceil((bytes * MCLK_PER_LINE) / rate);
    } else {
      this.internalDmaBytes = bytes - lineRemaining;
      this.internalDmaEndMclk = lineEnd;
    }
  }

  private internalDmaRatePerLine(): number {
    const slots = this.externalSlotsPerLine();
    // VRAM Fill = 1 byte/slot; VRAM Copy = 0.5 byte/slot (2 slots/byte).
    return this.internalDmaIsCopy ? slots >> 1 : slots;
  }

  // ------------------------------------------------------------------ Sprite Overflow & Collision

  private scanSpriteFlags(y: number): void {
    // When DISP = 0, sprite pipeline does not run and line buffer is neither read nor cleared.
    // No public source settles these three: DISP = 0 does not clear already-set SOVR/SCOL; off-screen overlaps
    // and S/H operators trigger SCOL; H32 X = 0 masking uses the same cache-slot rule as H40.
    if ((this.reg[1] & 0x40) === 0) return;

    const h40 = (this.reg[12] & 1) !== 0;
    const width = h40 ? 320 : 256;
    const maxSprites = h40 ? 80 : 64;
    const maxPerLine = h40 ? 20 : 16;
    const maxPixels = width; // 320 (40 tiles) in H40, 256 (32 tiles) in H32
    const table = h40 ? (this.reg[5] & 0x7e) << 9 : (this.reg[5] & 0x7f) << 9;
    const r = this.raster;
    if (r?.enabled && r.spritesEnabled) {
      const flags = r.wasm.scan_sprite_flags(y, Number(h40), table, Number(this.prevLineLastXNonZero));
      this.status |= flags & (STAT_SOVR | STAT_SCOL);
      this.prevLineLastXNonZero = (flags & 1) !== 0;
      return;
    }
    const sat = this.sat;
    const vram = this.vram;
    const lineBuf = this.spriteLine; // left clear by the end of the last scan (or by restore)

    let onLine = 0;
    let pixelsLeft = maxPixels;
    let index = 0;
    let sawNonZeroX = this.prevLineLastXNonZero;
    let masked = false;
    let lastSpriteXNonZero = false;

    for (let n = 0; n < maxSprites; n++) {
      const satAt = index * 8;
      const sy = (((sat[satAt] << 8) | sat[satAt + 1]) & 0x1ff) - 128;
      const size = sat[satAt + 2];
      const link = sat[satAt + 3] & 0x7f;
      const cellsH = ((size >> 2) & 3) + 1;
      const cellsV = (size & 3) + 1;

      if (y >= sy && y < sy + cellsV * 8) {
        if (onLine >= maxPerLine) {
          this.status |= STAT_SOVR;
          break;
        }
        onLine++;

        // Phase 2: fetch Word 2 (Tile/Attrs) and Word 3 (X) from VRAM.
        const vramAt = (table + index * 8) & 0xffff;
        const attr = (vram[(vramAt + 4) & 0xffff] << 8) | vram[(vramAt + 5) & 0xffff];
        const rawX = ((vram[(vramAt + 6) & 0xffff] << 8) | vram[(vramAt + 7) & 0xffff]) & 0x1ff;

        // Sprite masking (X = 0): disables pixel rendering if previous sprite had X != 0,
        // while tile/pixel budget accounting continues.
        if (rawX === 0 && sawNonZeroX) {
          masked = true;
        }
        if (rawX !== 0) {
          sawNonZeroX = true;
          lastSpriteXNonZero = true;
        } else {
          lastSpriteXNonZero = false;
        }

        const spriteWidth = cellsH * 8;
        if (spriteWidth > pixelsLeft) {
          this.status |= STAT_SOVR;
        }

        const drawWidth = Math.min(spriteWidth, pixelsLeft);
        pixelsLeft -= drawWidth;

        if (!masked && drawWidth > 0) {
          let row = y - sy;
          if ((attr & 0x1000) !== 0) row = cellsV * 8 - 1 - row;
          const tile = attr & 0x7ff;
          const hFlip = (attr & 0x0800) !== 0;

          for (let k = 0; k < drawWidth; k++) {
            const col = hFlip ? spriteWidth - 1 - k : k;
            const t = (tile + (col >> 3) * cellsV + (row >> 3)) & 0x7ff;
            const byte = vram[((t << 5) + ((row & 7) << 2) + ((col & 7) >> 1)) & 0xffff];
            const c = (col & 1) !== 0 ? byte & 0x0f : byte >> 4;
            if (c !== 0) {
              const bx = (rawX + k) & 0x1ff;
              if (lineBuf[bx] !== 0) {
                this.status |= STAT_SCOL;
              } else {
                lineBuf[bx] = 1;
              }
            }
          }
        }

        if (pixelsLeft <= 0) {
          break;
        }
      }

      if (link === 0 || link >= maxSprites) break;
      index = link;
    }

    // Trailing unused tile slots behave as dummy X = 0 sprites (Kabuto Phase 3).
    this.prevLineLastXNonZero = pixelsLeft === 0 && lastSpriteXNonZero;

    // Clear the full line buffer so collision marks never carry over to a later scanline.
    lineBuf.fill(0);
  }
}
