// Draws the picture from the video chip's state, one scanline at a time. Pure.
//
// Mode 5 only: two scrolling background planes, the fixed window plane, up to 80 sprites, four
// 16-colour palettes, with the standard priority order, shadow/highlight mode (register 12 bit 3)
// and the left-column blank (register 0 bit 5). Interlace mode 1 is drawn as the ordinary picture.
// Interlace mode 2 (cells 8 by 16, 448 lines a frame pair; Sonic 2's two-player screens) gives each
// of the 224 rows the average of its two lines, one from each field, so the picture holds still
// with nothing lost. Mode 2, from plutiedev.com's resolution page and
// Charles MacDonald's Genesis VDP document: a cell is 64 bytes, vertical scroll and sprite Y
// count the 448 lines, sprite Y keeps ten bits. A cell sits at its index times 64 and a sprite's
// top line is its Y less 256: Sonic 2's two-player screens line up only that way (one document
// has the index's low bit dropped instead).
//
// Shadow/highlight, from plutiedev.com (its shadow/highlight page), the Mega Drive wiki at
// md.railgun.works (VDP page) and rasterscroll.com's guide to Mega Drive graphics:
//   - a pixel is shadowed unless plane A or plane B has its priority bit set there (a transparent
//     plane pixel counts); the backdrop follows the same rule;
//   - a sprite pixel in front with its priority bit set is normal; a low-priority one takes the
//     shade of the planes; colour 14 of palettes 0-2 in a sprite is always normal;
//   - palette 3 colours 14 and 15 in a sprite are operators: not drawn themselves (they do hide
//     the sprites behind them), they raise (14) or lower (15) the shade of what shows under them,
//     when the sprite is in front by priority; a raise undoes a shadow, a lower never goes below
//     shadow;
//   - shadow is half of each colour level, highlight half plus half the brightest level.
// The left-column blank shows the backdrop, at normal brightness, in the console's first eight
// columns.
//
// A line is drawn at its start, from the state the chip has at that moment, so changes made by a
// horizontal-interrupt handler show from the next line on.
//
// The console's picture is 320 pixels wide, or 256 in the chip's narrower mode; the output is
// as wide as the mode in force when a frame's first line is drawn (see `width`). It is 224
// lines tall, or 240 when a PAL game has asked for the taller picture (see `pictureHeight`).
//
// A wider picture, with margins drawn round the console's, is not drawn here: the wide view
// (packages/wideview/render.ts) extends this class. With no margins the picture is the console's.

import { ACTIVE_LINES } from "./vdp.ts";
import type { Vdp } from "./vdp.ts";
import { RASTER_WIDTH } from "./raster.ts";
import type { Raster } from "./raster.ts";

export const SCREEN_WIDTH = 320;
export const SCREEN_HEIGHT = ACTIVE_LINES;

/** Which row of the horizontal scroll table a picture line uses. Mode 1 repeats the first eight lines. */
export function hScrollRow(mode: number, line: number): number {
  if (mode === 0) return 0;
  if (mode === 1) return line & 7;
  if (mode === 2) return line & ~7;
  return line;
}

/** Plane width or height in cells, by its two bits in register 16. */
export const PLANE_CELLS = [32, 64, 32, 128];

/** 3-bit colour channel to 8 bits (linear steps of 34). */
const LEVEL = [0, 34, 68, 102, 136, 170, 204, 238];

/** The console's own picture, drawn one scanline at a time from the video chip's state. */
export class Renderer {
  /** Pixels of margin round the console's picture in `pixels`: 0 here; a wider view sets them. */
  left = 0;
  right = 0;
  /** Rows of margin above and below the console's picture. */
  top = 0;
  bottom = 0;
  /** Width of `pixels` in pixels: left margin + `width` + right margin. */
  outWidth = SCREEN_WIDTH;
  /** Height of `pixels` in rows: top margin + the picture + bottom margin. */
  outHeight = SCREEN_HEIGHT;
  /**
   * Rows in the console's own picture this frame: 224, or 240 when the chip is drawing the
   * taller PAL picture. Taken from the chip when the frame's first line is drawn.
   */
  pictureHeight = SCREEN_HEIGHT;
  /** One 32-bit pixel per point, `outWidth` per row, in the byte order of a canvas ImageData (R, G, B, A). Replaced by `setView` when the size changes. */
  pixels: Uint32Array<ArrayBuffer> = new Uint32Array(0);
  /**
   * Width in pixels of the console's own picture: 320, or 256 in the chip's narrower mode. It is
   * taken from the chip when a frame's first line is drawn, and `pixels` is replaced when it
   * changes. A game that changed mode in the middle of a frame would be clipped to this width.
   */
  width = SCREEN_WIDTH;
  /** Channel levels; replace to change how the 512 colours are shown. */
  levels: number[] = LEVEL;
  /**
   * The console draws at most 20 sprites (16 in the narrow mode) and 320 sprite pixels on one
   * line; the rest of the list is dropped, which shows as flicker when a game cycles its sprites.
   * False draws them all. A bigger picture always draws them all.
   */
  spriteLimit = true;

  protected readonly vdp: Vdp;
  protected readonly raster: Raster | null;
  // Per-line layers: bit 7 priority, bits 5-0 palette entry (0 in the low four bits = transparent).
  protected planeA = new Uint8Array(0);
  protected planeB = new Uint8Array(0);
  protected sprites = new Uint8Array(0);
  // Interlace mode 2: the first field's colours of the row being drawn.
  protected fieldRow = new Uint32Array(0);
  // The 64 colours at normal brightness, then shadowed (64-127), then highlighted (128-191).
  protected readonly rgb: Uint32Array;
  // What `rgb` was built from: rebuilt only when the palette or the levels change.
  protected readonly cramSeen = new Uint16Array(64);
  protected readonly levelsSeen = new Int32Array(8).fill(-1);
  protected readonly littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
  protected readonly black: number;

  constructor(vdp: Vdp) {
    this.vdp = vdp;
    this.raster = vdp.raster;
    this.rgb = this.raster?.palette ?? new Uint32Array(192);
    this.black = this.littleEndian ? 0xff000000 : 0x000000ff;
    this.allocate();
  }

  /** Switch the experiment's backing at a frame boundary without losing the last picture. */
  experimentalRaster(enabled: boolean): void {
    const raster = this.raster;
    if (!raster) return;
    if (raster.sharedFrameEnabled !== enabled) {
      raster.sharedFrameEnabled = enabled;
      const previous = this.pixels;
      if (enabled) {
        const shared = raster.newFrame(previous.length, this);
        if (shared) {
          shared.set(previous);
          this.pixels = shared;
        }
      } else if (raster.frameSlot(previous) >= 0) this.pixels = previous.slice();
    }
    raster.simdEnabled = enabled;
  }

  /** Makes `pixels` the size the margins and the picture's width ask for. Returns true when it was replaced. */
  protected allocate(): boolean {
    const outWidth = this.left + this.width + this.right;
    const outHeight = this.top + this.pictureHeight + this.bottom;
    const resized = outWidth !== this.outWidth || outHeight !== this.outHeight || this.pixels.length === 0;
    this.outWidth = outWidth;
    this.outHeight = outHeight;
    if (resized) {
      this.pixels = (this.raster?.newFrame(outWidth * outHeight, this) ?? new Uint32Array(outWidth * outHeight)).fill(this.black);
      if (this.raster && outWidth <= RASTER_WIDTH) {
        this.planeA = this.raster.layers[0].subarray(0, outWidth);
        this.planeB = this.raster.layers[1].subarray(0, outWidth);
        this.sprites = this.raster.layers[2].subarray(0, outWidth);
        this.planeA.fill(0);
        this.planeB.fill(0);
        this.sprites.fill(0);
      } else {
        this.planeA = new Uint8Array(outWidth);
        this.planeB = new Uint8Array(outWidth);
        this.sprites = new Uint8Array(outWidth);
      }
      this.fieldRow = new Uint32Array(outWidth);
    }
    return resized;
  }

  /** At a frame's first line: the picture is as wide, and as tall, as the mode the frame starts in. */
  protected frameSize(): void {
    const width = (this.vdp.reg[12] & 1) !== 0 ? 320 : 256;
    const height = this.vdp.pictureLines;
    if (width !== this.width || height !== this.pictureHeight) {
      this.width = width;
      this.pictureHeight = height;
      this.allocate();
    }
  }

  /** Draws scanline `y` (0 to pictureHeight - 1) into `pixels`. */
  renderLine(y: number): void {
    if (y === 0) this.frameSize();
    this.consoleRow(y, y * this.outWidth, 0, this.outWidth, true, true);
  }

  /**
   * Picture row `y` (0 to 223) the way the console composes it, for output columns `from` to `to`;
   * the other columns are blacked when `blackRest` is set, and left alone otherwise. `blankLeft`:
   * the left-column blank applies (nothing is drawn left of the picture to meet it).
   */
  protected consoleRow(y: number, base: number, from: number, to: number, blackRest: boolean, blankLeft: boolean): void {
    const vdp = this.vdp;
    const reg = vdp.reg;
    const h40 = (reg[12] & 1) !== 0;
    const width = Math.min(h40 ? 320 : 256, this.width);
    this.loadPalette();
    const backdrop = this.rgb[reg[7] & 0x3f];
    const out = this.pixels;
    const outWidth = this.outWidth;
    // Columns in use: never beyond the picture the chip is producing plus the margins.
    const total = Math.min(outWidth, this.left + width + this.right);
    if (to > total) to = total;
    if (blackRest) {
      if (from > 0) out.fill(this.black, base, base + from);
      if (to < outWidth) out.fill(this.black, base + to, base + outWidth);
    }
    if ((reg[1] & 0x40) === 0) {
      out.fill(backdrop, base + from, base + to);
      return;
    }
    // Interlace mode 2: the row is both fields' lines, drawn one after the other and averaged.
    const fields = (reg[12] & 6) === 6 ? 2 : 1;
    for (let field = 0; field < fields; field++) {
      if (fields === 2) {
        if (field === 1) this.fieldRow.set(out.subarray(base + from, base + to));
        this.drawDoubleLayers(y, 2 * y + field, width, from, to);
      } else {
        this.drawPlane(this.planeB, y, (reg[4] & 0x07) << 13, 1, from, to);
        this.drawPlaneAOrWindow(y, width, from, to);
        this.drawSprites(y, width, from, to);
      }

      const a = this.planeA;
      const b = this.planeB;
      const s = this.sprites;
      const rgb = this.rgb;
      if (this.composeCompiled(base, from, to, reg[7] & 0x3f, !!(reg[12] & 0x08))) {
        // compiled kernel writes the same row, including shadow/highlight
      } else if (reg[12] & 0x08) {
        const back = reg[7] & 0x3f;
        for (let i = from; i < to; i++) out[base + i] = rgb[this.shIndex(s[i], a[i], b[i], back)];
      } else {
        for (let i = from; i < to; i++) {
          const c = this.front(s[i], a[i], b[i]);
          out[base + i] = c < 0 ? backdrop : rgb[c];
        }
      }
      if (field === 1) {
        const first = this.fieldRow;
        for (let i = from; i < to; i++) {
          const p = out[base + i];
          const q = first[i - from];
          out[base + i] = ((((p ^ q) & 0xfefefefe) >>> 1) + (p & q)) >>> 0;
        }
      }
    }
    // Register 0 bit 5: the first eight columns of the console's picture show the backdrop.
    if (blankLeft && reg[0] & 0x20) {
      const start = Math.max(from, this.left);
      const end = Math.min(to, this.left + 8);
      if (end > start) out.fill(backdrop, base + start, base + end);
    }
  }

  /** Compose only when these line buffers are backed by this VDP's fixed WASM memory. */
  protected composeCompiled(base: number, from: number, to: number, back: number, sh: boolean, cover = false, ox = 0, first = 0): boolean {
    const r = this.raster;
    if (!r?.enabled || this.outWidth > RASTER_WIDTH || from >= to) return false;
    if (
      this.planeA.buffer !== r.layers[0].buffer ||
      this.planeB.buffer !== r.layers[1].buffer ||
      this.sprites.buffer !== r.layers[2].buffer
    )
      return false;
    const slot = r.sharedFrameEnabled && base >= 0 && base + to <= this.pixels.length ? r.frameSlot(this.pixels) : -1;
    const simd = r.simdEnabled && r.simdAvailable;
    if (slot >= 0 || simd) {
      r.wasm.compose_experimental(from, to, back, Number(sh), Number(cover), ox, first, slot, base, Number(simd));
    } else r.wasm.compose(from, to, back, Number(sh), Number(cover), ox, first);
    if (slot < 0) this.pixels.set(r.output.subarray(from, to), base + from);
    return true;
  }

  protected loadPalette(): void {
    const cram = this.vdp.cram;
    const lv = this.levels;
    const cramSeen = this.cramSeen;
    const levelsSeen = this.levelsSeen;
    let same = true;
    for (let k = 0; k < 8 && same; k++) same = levelsSeen[k] === lv[k];
    for (let i = 0; i < 64 && same; i++) same = cramSeen[i] === cram[i];
    if (same) return;
    for (let k = 0; k < 8; k++) levelsSeen[k] = lv[k];
    cramSeen.set(cram);
    const half = lv[7] >> 1;
    for (let i = 0; i < 64; i++) {
      const v = cram[i];
      const r = lv[(v >> 1) & 7];
      const g = lv[(v >> 5) & 7];
      const b = lv[(v >> 9) & 7];
      this.rgb[i] = this.colour(r, g, b);
      this.rgb[64 + i] = this.colour(r >> 1, g >> 1, b >> 1);
      this.rgb[128 + i] = this.colour((r >> 1) + half, (g >> 1) + half, (b >> 1) + half);
    }
  }

  protected colour(r: number, g: number, b: number): number {
    return this.littleEndian ? (0xff000000 | (b << 16) | (g << 8) | r) >>> 0 : ((r << 24) | (g << 16) | (b << 8) | 0xff) >>> 0;
  }

  /**
   * Shadow/highlight: the colour of one pixel from its sprite, plane A and plane B line-buffer
   * values, as an index into `rgb` (64 * shade + palette entry). `back` is the palette entry shown
   * when nothing is opaque, or -1 for nothing, and then the result is -1.
   */
  protected shIndex(sv: number, av: number, bv: number, back: number): number {
    const aFront = (av & 0x8f) > 0x80; // opaque with priority
    const bFront = (bv & 0x8f) > 0x80;
    let shade = (av | bv) & 0x80 ? 0 : 64;
    let c = aFront ? av : bFront ? bv : av & 0x0f ? av : bv & 0x0f ? bv : back;
    if (sv & 0x0f && (sv & 0x80 || !(aFront || bFront))) {
      if ((sv & 0x3e) === 0x3e)
        shade = sv & 1 ? 64 : shade ? 0 : 128; // palette 3, colour 15 lowers, 14 raises
      else {
        c = sv;
        if (sv & 0x80 || (sv & 0x0f) === 14) shade = 0;
      }
    }
    return c < 0 ? -1 : shade + (c & 0x3f);
  }

  /** The palette entry (0-63) in front by the console's priority order, or -1 for the backdrop. */
  protected front(sv: number, av: number, bv: number): number {
    if (sv & 0x80 && sv & 0x0f) return sv & 0x3f;
    if (av & 0x80 && av & 0x0f) return av & 0x3f;
    if (bv & 0x80 && bv & 0x0f) return bv & 0x3f;
    if (sv & 0x0f) return sv & 0x3f;
    if (av & 0x0f) return av & 0x3f;
    if (bv & 0x0f) return bv & 0x3f;
    return -1;
  }

  /** The eight pixels (4 bits each, leftmost highest) of row `fineY` of a name-table entry's tile, before horizontal flip. */
  protected tileRowBits(entry: number, fineY: number): number {
    const vram = this.vdp.vram;
    const at = (((entry & 0x7ff) << 5) + ((entry & 0x1000 ? 7 - fineY : fineY) << 2)) & 0xffff;
    return (vram[at] << 24) | (vram[(at + 1) & 0xffff] << 16) | (vram[(at + 2) & 0xffff] << 8) | vram[(at + 3) & 0xffff];
  }

  protected word(addr: number): number {
    const vram = this.vdp.vram;
    return (vram[addr & 0xffff] << 8) | vram[(addr + 1) & 0xffff];
  }

  /** Colour (0-15) of one pixel of a tile, from its name-table entry. */
  protected tilePixel(entry: number, px: number, py: number): number {
    if (entry & 0x0800) px = 7 - px;
    if (entry & 0x1000) py = 7 - py;
    const byte = this.vdp.vram[(((entry & 0x7ff) << 5) + (py << 2) + (px >> 1)) & 0xffff];
    return px & 1 ? byte & 0x0f : byte >> 4;
  }

  /** A scrolling plane into a line buffer, for output columns `from` to `to`. `which`: 0 for plane A, 1 for plane B. */
  protected drawPlane(dst: Uint8Array, y: number, nameTable: number, which: number, from: number, to: number): void {
    const vdp = this.vdp;
    const reg = vdp.reg;
    const planeW = PLANE_CELLS[reg[16] & 3];
    const planeH = PLANE_CELLS[(reg[16] >> 4) & 3];
    const maskX = planeW * 8 - 1;
    const maskY = planeH * 8 - 1;
    // Horizontal scroll: the whole screen, the first eight lines repeated, one value per cell, or one per line.
    const hTable = (reg[13] & 0x3f) << 10;
    const hMode = reg[11] & 3;
    const hRow = hScrollRow(hMode, y);
    const hScroll = this.word(hTable + hRow * 4 + which * 2) & 0x3ff;
    const columnScroll = (reg[11] & 4) !== 0;
    const left = this.left;
    const raster = this.raster;
    if (raster?.enabled && this.outWidth <= RASTER_WIDTH && (dst === this.planeA || dst === this.planeB)) {
      raster.wasm.draw_plane(
        dst === this.planeA ? 0 : 1,
        y,
        nameTable,
        which,
        from,
        to,
        left,
        planeW,
        planeH,
        hScroll,
        Number(columnScroll),
      );
      return;
    }
    // Whole-plane vertical scroll is constant along a scanline. Decode one packed tile row
    // per tile rather than doing the same VRAM addressing and flag work for every pixel.
    // Keep the original pixel path for column scrolling (its Y may change within a tile).
    if (!columnScroll) {
      const py = (y + (vdp.vsram[which] & 0x3ff)) & maskY;
      const rowBase = nameTable + (((py >> 3) * planeW) << 1);
      const fineY = py & 7;
      let i = from;
      while (i < to) {
        const px = (i - left - hScroll) & maskX;
        const entry = this.word(rowBase + ((px >> 3) << 1));
        const flags = ((entry >> 8) & 0x80) | ((entry >> 9) & 0x30);
        const bits = this.tileRowBits(entry, fineY);
        const flip = (entry & 0x0800) !== 0;
        let fx = px & 7;
        const end = Math.min(to, i + 8 - fx);
        for (; i < end; i++, fx++) dst[i] = flags | ((bits >>> ((flip ? fx : 7 - fx) << 2)) & 15);
      }
      return;
    }
    let lastCol = -1;
    let entry = 0;
    let lastRow = -1;
    for (let i = from; i < to; i++) {
      const x = i - left;
      let vIndex = which;
      if (columnScroll) vIndex += Math.min(19, Math.max(0, x >> 4)) << 1;
      const py = (y + (vdp.vsram[vIndex] & 0x3ff)) & maskY;
      const px = (x - hScroll) & maskX;
      const col = px >> 3;
      const row = py >> 3;
      if (col !== lastCol || row !== lastRow) {
        entry = this.word(nameTable + ((row * planeW + col) << 1));
        lastCol = col;
        lastRow = row;
      }
      const c = this.tilePixel(entry, px & 7, py & 7);
      dst[i] = ((entry >> 8) & 0x80) | ((entry >> 9) & 0x30) | c;
    }
  }

  /** Plane A into its line buffer for output columns `from` to `to`, with the window where it applies. */
  protected drawPlaneAOrWindow(y: number, width: number, from: number, to: number): void {
    const reg = this.vdp.reg;
    const nameA = (reg[2] & 0x38) << 10;
    // The window replaces plane A above or below a line, or left or right of a column. It
    // belongs to the console's own picture; in the margins plane A always shows.
    const vPos = (reg[18] & 0x1f) << 3;
    const fullLine = reg[18] & 0x80 ? y >= vPos : y < vPos;
    let winFrom = 0;
    let winTo = 0;
    if (fullLine) {
      winTo = width;
    } else {
      const hPos = (reg[17] & 0x1f) << 4;
      if (reg[17] & 0x80) {
        winFrom = Math.min(hPos, width);
        winTo = width;
      } else {
        winTo = Math.min(hPos, width);
      }
    }
    const left = this.left;
    if (winTo <= winFrom) {
      this.drawPlane(this.planeA, y, nameA, 0, from, to);
      return;
    }
    if (left + winFrom > from) this.drawPlane(this.planeA, y, nameA, 0, from, Math.min(to, left + winFrom));
    if (left + winTo < to) this.drawPlane(this.planeA, y, nameA, 0, Math.max(from, left + winTo), to);
    const h40 = width === 320;
    const nameW = h40 ? (reg[3] & 0x3c) << 10 : (reg[3] & 0x3e) << 10;
    const tableW = h40 ? 64 : 32;
    const row = y >> 3;
    const dst = this.planeA;
    for (let x = Math.max(winFrom, from - left); x < winTo && left + x < to; x++) {
      const entry = this.word(nameW + ((row * tableW + (x >> 3)) << 1));
      dst[left + x] = ((entry >> 8) & 0x80) | ((entry >> 9) & 0x30) | this.tilePixel(entry, x & 7, y & 7);
    }
  }

  /** The sprites of row `y` into the sprite line buffer, for output columns `from` to `to`. */
  protected drawSprites(y: number, width: number, from: number, to: number): void {
    const vdp = this.vdp;
    const dst = this.sprites;
    dst.fill(0, from, to);
    const h40 = width === 320;
    const table = h40 ? (vdp.reg[5] & 0x7e) << 9 : (vdp.reg[5] & 0x7f) << 9;
    const maxSprites = h40 ? 80 : 64;
    const left = this.left;
    // The console draws at most 20 sprites (16 narrow) and as many sprite pixels as the line is wide.
    const maxPerLine = this.spriteLimit ? (h40 ? 20 : 16) : maxSprites;
    let onLine = 0;
    let pixelsLeft = this.spriteLimit ? width : 0x7fffffff;
    let index = 0;
    let sawNonZeroX = false;
    const satMask = (vdp.reg[12] & 1) !== 0 ? 0x3ff : 0x1ff;
    const sat = vdp.sat;
    if (this.raster?.enabled && this.raster.spritesEnabled && this.outWidth <= RASTER_WIDTH) {
      this.raster.wasm.draw_sprites(
        y,
        width,
        from,
        to,
        left,
        table,
        satMask,
        Number(!this.spriteLimit),
        0,
        this.pictureHeight,
        0,
        -1,
        -1,
        0,
        0,
      );
      return;
    }
    for (let n = 0; n < maxSprites; n++) {
      const at = table + index * 8;
      const satAt = (index * 8) & satMask;
      // Nine bits of Y (interlace mode 2 keeps ten: drawDoubleSprites).
      const sy = (((sat[satAt] << 8) | sat[satAt + 1]) & 0x1ff) - 128;
      const size = sat[satAt + 2];
      const link = sat[satAt + 3] & 0x7f;
      const cellsH = ((size >> 2) & 3) + 1;
      const cellsV = (size & 3) + 1;
      if (y >= sy && y < sy + cellsV * 8) {
        const attr = this.word(at + 4);
        const rawX = this.word(at + 6) & 0x1ff;
        // A sprite at horizontal position 0 hides the rest of the list on this line.
        if (rawX === 0 && sawNonZeroX) break;
        if (rawX !== 0) sawNonZeroX = true;
        if (++onLine > maxPerLine) break;
        // The console keeps 9 bits of the position, so a sprite far to the right wraps round.
        const sx = rawX - 128;
        let row = y - sy;
        if (attr & 0x1000) row = cellsV * 8 - 1 - row;
        const flags = ((attr >> 8) & 0x80) | ((attr >> 9) & 0x30);
        const tile = attr & 0x7ff;
        const spriteWidth = cellsH * 8;
        for (let k = 0; k < spriteWidth; k++) {
          if (pixelsLeft-- <= 0) break;
          const i = sx + k + left;
          if (i < from || i >= to) continue;
          if (dst[i] & 0x0f) continue; // an earlier sprite in the list is in front
          const col = attr & 0x0800 ? spriteWidth - 1 - k : k;
          // Sprite tiles run down each column, then across.
          const t = (tile + (col >> 3) * cellsV + (row >> 3)) & 0x7ff;
          const byte = vdp.vram[((t << 5) + ((row & 7) << 2) + ((col & 7) >> 1)) & 0xffff];
          const c = col & 1 ? byte & 0x0f : byte >> 4;
          if (c) dst[i] = flags | c;
        }
        if (pixelsLeft <= 0) break;
      }
      if (link === 0 || link >= maxSprites) break;
      index = link;
    }
  }

  /**
   * Interlace mode 2 (register 12 bits 1-2 both set): the chip draws 448 lines a frame pair, as
   * two fields of 224, with cells 8 by 16 (64 bytes each), vertical scroll and sprite Y in
   * 448-line units and sprite heights in 16-line cells. `y` is the picture row (0-223) and
   * `line` the line of the frame pair (0-447) it shows.
   */
  protected drawDoubleLayers(y: number, line: number, width: number, from: number, to: number): void {
    const reg = this.vdp.reg;
    this.drawDoublePlane(this.planeB, y, line, (reg[4] & 0x07) << 13, 1, from, to);
    const nameA = (reg[2] & 0x38) << 10;
    const vPos = (reg[18] & 0x1f) << 3;
    const fullLine = reg[18] & 0x80 ? y >= vPos : y < vPos;
    let winFrom = 0;
    let winTo = width;
    if (!fullLine) {
      const hPos = Math.min((reg[17] & 0x1f) << 4, width);
      if (reg[17] & 0x80) winFrom = hPos;
      else winTo = hPos;
    }
    const left = this.left;
    if (winTo <= winFrom) this.drawDoublePlane(this.planeA, y, line, nameA, 0, from, to);
    else {
      if (left + winFrom > from) this.drawDoublePlane(this.planeA, y, line, nameA, 0, from, Math.min(to, left + winFrom));
      if (left + winTo < to) this.drawDoublePlane(this.planeA, y, line, nameA, 0, Math.max(from, left + winTo), to);
      const h40 = width === 320;
      const nameW = h40 ? (reg[3] & 0x3c) << 10 : (reg[3] & 0x3e) << 10;
      const tableW = h40 ? 64 : 32;
      // The window's rows are 16 field lines tall, the same 8 picture rows as one ordinary cell.
      const rowAt = nameW + (((y >> 3) * tableW) << 1);
      for (let x = Math.max(winFrom, from - left); x < winTo && left + x < to; x++) {
        const entry = this.word(rowAt + ((x >> 3) << 1));
        this.planeA[left + x] = ((entry >> 8) & 0x80) | ((entry >> 9) & 0x30) | this.doublePixel(entry, x & 7, line & 15);
      }
    }
    this.drawDoubleSprites(line, width, from, to);
  }

  /** Colour (0-15) of one pixel of an 8 by 16 cell, from its name-table entry; `py` 0-15. */
  protected doublePixel(entry: number, px: number, py: number): number {
    if (entry & 0x0800) px = 7 - px;
    if (entry & 0x1000) py = 15 - py;
    const byte = this.vdp.vram[(((entry & 0x3ff) << 6) + (py << 2) + (px >> 1)) & 0xffff];
    return px & 1 ? byte & 0x0f : byte >> 4;
  }

  /** drawPlane in interlace mode 2: `y` the picture row (horizontal scroll), `line` the field line 0-447. */
  protected drawDoublePlane(dst: Uint8Array, y: number, line: number, nameTable: number, which: number, from: number, to: number): void {
    const vdp = this.vdp;
    const reg = vdp.reg;
    const planeW = PLANE_CELLS[reg[16] & 3];
    const maskX = planeW * 8 - 1;
    const maskY = PLANE_CELLS[(reg[16] >> 4) & 3] * 16 - 1;
    const hTable = (reg[13] & 0x3f) << 10;
    const hScroll = this.word(hTable + hScrollRow(reg[11] & 3, y) * 4 + which * 2) & 0x3ff;
    const columnScroll = (reg[11] & 4) !== 0;
    const left = this.left;
    for (let i = from; i < to; i++) {
      const x = i - left;
      let vIndex = which;
      if (columnScroll) vIndex += Math.min(19, Math.max(0, x >> 4)) << 1;
      const py = (line + (vdp.vsram[vIndex] & 0x7ff)) & maskY;
      const px = (x - hScroll) & maskX;
      const entry = this.word(nameTable + (((py >> 4) * planeW + (px >> 3)) << 1));
      dst[i] = ((entry >> 8) & 0x80) | ((entry >> 9) & 0x30) | this.doublePixel(entry, px & 7, py & 15);
    }
  }

  /** drawSprites in interlace mode 2, for field line `line` (0-447): ten bits of Y less 256, cells 16 lines tall. */
  protected drawDoubleSprites(line: number, width: number, from: number, to: number): void {
    const vdp = this.vdp;
    const dst = this.sprites;
    dst.fill(0, from, to);
    const h40 = width === 320;
    const table = h40 ? (vdp.reg[5] & 0x7e) << 9 : (vdp.reg[5] & 0x7f) << 9;
    const maxSprites = h40 ? 80 : 64;
    const left = this.left;
    const maxPerLine = this.spriteLimit ? (h40 ? 20 : 16) : maxSprites;
    let onLine = 0;
    let pixelsLeft = this.spriteLimit ? width : 0x7fffffff;
    let index = 0;
    let sawNonZeroX = false;
    const satMask = (vdp.reg[12] & 1) !== 0 ? 0x3ff : 0x1ff;
    const sat = vdp.sat;
    for (let n = 0; n < maxSprites; n++) {
      const at = table + index * 8;
      const satAt = (index * 8) & satMask;
      const sy = (((sat[satAt] << 8) | sat[satAt + 1]) & 0x3ff) - 256;
      const size = sat[satAt + 2];
      const link = sat[satAt + 3] & 0x7f;
      const cellsH = ((size >> 2) & 3) + 1;
      const cellsV = (size & 3) + 1;
      if (line >= sy && line < sy + cellsV * 16) {
        const attr = this.word(at + 4);
        const rawX = this.word(at + 6) & 0x1ff;
        if (rawX === 0 && sawNonZeroX) break;
        if (rawX !== 0) sawNonZeroX = true;
        if (++onLine > maxPerLine) break;
        const sx = rawX - 128;
        let row = line - sy;
        if (attr & 0x1000) row = cellsV * 16 - 1 - row;
        const flags = ((attr >> 8) & 0x80) | ((attr >> 9) & 0x30);
        const tile = attr & 0x3ff;
        const spriteWidth = cellsH * 8;
        for (let k = 0; k < spriteWidth; k++) {
          if (pixelsLeft-- <= 0) break;
          const i = sx + k + left;
          if (i < from || i >= to) continue;
          if (dst[i] & 0x0f) continue;
          const col = attr & 0x0800 ? spriteWidth - 1 - k : k;
          const t = (tile + (col >> 3) * cellsV + (row >> 4)) & 0x3ff;
          const byte = vdp.vram[((t << 6) + ((row & 15) << 2) + ((col & 7) >> 1)) & 0xffff];
          const c = col & 1 ? byte & 0x0f : byte >> 4;
          if (c) dst[i] = flags | c;
        }
        if (pixelsLeft <= 0) break;
      }
      if (link === 0 || link >= maxSprites) break;
      index = link;
    }
  }
}
