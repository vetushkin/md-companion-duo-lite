// What the GPU needs to draw a "map" wide view's surroundings itself (render.ts,
// MapSource), so that the software renderer need not work out some two million pixels a frame.
// Pure: no WebGL here. The renderer fills this in once a frame; the page's presenter
// (packages/player/present.ts) sends what changed to the GPU as small textures and runs a
// shader over them.
//
// With a ChipMap given to the renderer (`WideRenderer.chip`), a frame in "map" is drawn like this:
//   - the console's own picture, panels and anything else the renderer writes itself: as always,
//     opaque (alpha 255);
//   - every pixel the map source would have filled: left at 0 (alpha 0), for the shader;
//   - a sprite over such a pixel: its colour with alpha 255 when the sprite has its priority bit
//     set, alpha 128 when it has not (the shader then shows it unless a map layer with priority
//     is opaque there, which is the software rule); a covered cell gets no sprite at all.
// The shader composes the two map layers by the same rule as WideRenderer.mapSpan.
//
// Not done here (the frame is then drawn in software): shadow/highlight,
// horizontal scroll per line or per 8 lines, a window panel taken to the corners, a big-endian machine.

import type { MapSource } from "./render.ts";

/** Cells of the tile texture: video memory as it is, 256 bytes a row. */
export const TILES_SIDE = 256;
/** The colour table sent to the GPU: the 64 palette entries, then the cover colours by number. */
export const COLOURS = 64 + 256;

export class ChipMap {
  /** True when the frame last drawn left its map pixels to the GPU. */
  active = false;
  /** Opt-in experiment: moved HUD coverage and partial tile transfers. */
  experimental = false;
  /** Last capture version for each texture row, including captures not presented. */
  readonly tileRows = new Uint32Array(512);
  /** Video memory as it stood when the frame's surroundings were drawn; `tilesVersion` goes up when it differs from the last frame's. Then 64 KB more: the map source's own bank (MapSource.mapTiles), `bankVersion` going up when it changes. */
  readonly tiles = new Uint8Array(0x20000);
  tilesVersion = 0;
  bankVersion = 0;
  /**
   * Four words per cell, `cellsWide` cells a row: layer 0's entry, layer 1's entry, the cover
   * number, and which of the two take their tile from the map's own bank (bit 0 layer 0, bit 1 layer 1). Each of the three is on its own grid: `first` says which world cell is at (0, 0).
   */
  cells = new Uint16Array(0);
  cellsWide = 0;
  cellsHigh = 0;
  cellsVersion = 0;
  /** The 64 colours and the cover colours, as the renderer packs pixels (R, G, B, A bytes). */
  readonly colours = new Uint32Array(COLOURS);
  coloursVersion = 0;
  /** Palette entry of the backdrop. */
  backdrop = 0;
  /** x, y for layer 0, layer 1 and the cover: the world pixel at the top-left of the whole picture. */
  readonly origin = new Int32Array(6);
  /** x, y for layer 0, layer 1 and the cover: the world cell kept at (0, 0) of `cells`. */
  readonly first = new Int32Array(6);

  /** Per row of the picture: 1 when its map pixels were all 0 at the end of the last frame (nothing to clear). */
  clean = new Uint8Array(0);
  /** Per row: 1 when the renderer put a sprite among its map pixels in this frame. */
  dirty = new Uint8Array(0);
  /** Per row: 1 when the row's pixels outside the console's picture changed since `sent()`; the presenter uploads those rows whole. */
  changed = new Uint8Array(0);
  /** True when every row must be uploaded (the layout changed, or the last frame was not drawn this way). */
  all = true;
  private key = -1;
  private wide = 0;
  private pixels: Uint32Array | null = null;

  /** For checks only: when set, the software picture of every span the chip is left to draw is kept here (0 elsewhere). */
  reference: Uint32Array | null = null;
  keepReference = false;

  /** How many cells the last `capture` asked the map source for, for measurements. */
  cellCalls = 0;

  private readonly tiles32 = new Uint32Array(this.tiles.buffer);

  /** The start of a frame whose map pixels are left to the chip, in the renderer's `pixels`. `key` names the layout (margins, widths): rows stay clean only while it and the buffer are the same. */
  begin(pixels: Uint32Array, outWidth: number, outHeight: number, key: number): void {
    if (this.clean.length !== outHeight || this.wide !== outWidth || this.pixels !== pixels) {
      this.wide = outWidth;
      this.pixels = pixels; // a new buffer is not clean, whatever its size
      this.clean = new Uint8Array(outHeight);
      this.dirty = new Uint8Array(outHeight);
      this.changed = new Uint8Array(outHeight);
      this.key = -1;
    }
    if (this.active && key === this.key) {
      const clean = this.clean;
      const dirty = this.dirty;
      const changed = this.changed;
      for (let r = 0; r < outHeight; r++) {
        if (dirty[r]) {
          clean[r] = 0;
          changed[r] = 1; // it will be cleared in this frame
        } else clean[r] = 1;
      }
    } else {
      this.clean.fill(0);
      this.changed.fill(1);
      this.all = true;
    }
    this.dirty.fill(0);
    this.key = key;
    this.active = true;
    if (this.keepReference) {
      if (!this.reference || this.reference.length !== outWidth * outHeight) this.reference = new Uint32Array(outWidth * outHeight);
      else this.reference.fill(0);
    } else this.reference = null;
  }

  /** A frame drawn wholly in software. */
  idle(): void {
    this.active = false;
  }

  /** The presenter has uploaded what `changed` and `all` asked for. */
  sent(): void {
    this.changed.fill(0);
    this.all = false;
  }

  /** Compare the same words as before, and version only the changed bounding row range.
   * Using the bounding range keeps driver calls to one per bank while preserving skipped-frame writes. */
  private captureTiles(now: Uint32Array, bank: number): void {
    const kept = this.tiles32;
    const bankOffset = bank * 0x4000;
    let first = 0;
    while (first < 0x4000 && now[first] === kept[bankOffset + first]) first++;
    if (first === 0x4000) return;
    const version = bank ? ++this.bankVersion : ++this.tilesVersion;
    if (!this.experimental) {
      kept.set(now, bankOffset);
      this.tileRows.fill(version, bank * 256, (bank + 1) * 256);
      return;
    }
    let last = 0x3fff;
    while (last > first && now[last] === kept[bankOffset + last]) last--;
    const lo = first >> 6;
    const hi = (last >> 6) + 1;
    kept.set(now.subarray(lo * 64, hi * 64), bankOffset + lo * 64);
    this.tileRows.fill(version, bank * 256 + lo, bank * 256 + hi);
  }

  /** Texture row range needed by a presenter with the given previously uploaded version.
   * Negative versions include all rows, even those which were zero from the first capture. */
  tileUploadRows(bank: number, version: number): [number, number] {
    if (!this.experimental || version < 0) return [0, 256];
    const start = bank * 256;
    let lo = 0;
    let hi = 256;
    while (lo < hi && this.tileRows[start + lo] <= version) lo++;
    while (hi > lo && this.tileRows[start + hi - 1] <= version) hi--;
    return [lo, hi];
  }

  /**
   * Takes what the shader needs, as the renderer has it when it draws the rows above and below
   * the console's picture: video memory, the colours, and the map source's cells for the whole
   * picture. `mapX`, `mapY`: where each layer is (the world pixel at the top-left of the
   * console's picture); `left`, `top`: the margins.
   */
  capture(
    vram: Uint8Array,
    rgb: Uint32Array,
    coverColour: Uint32Array,
    backdrop: number,
    map: MapSource,
    mapX: Int32Array,
    mapY: Int32Array,
    left: number,
    top: number,
    outWidth: number,
    outHeight: number,
  ): void {
    // Video memory: sent again only when it changed.
    const now = new Uint32Array(vram.buffer, vram.byteOffset, 0x4000);
    this.captureTiles(now, 0);
    const bank = map.mapTiles;
    if (bank) this.captureTiles(new Uint32Array(bank.buffer, bank.byteOffset, 0x4000), 1);
    const colours = this.colours;
    let changed = false;
    for (let i = 0; i < 64; i++) {
      if (colours[i] !== rgb[i]) {
        colours[i] = rgb[i];
        changed = true;
      }
    }
    for (let i = 0; i < 256; i++) {
      if (colours[64 + i] !== coverColour[i]) {
        colours[64 + i] = coverColour[i];
        changed = true;
      }
    }
    if (changed) this.coloursVersion++;
    this.backdrop = backdrop;
    // Cells: one more than fits on each side, as the renderer's own rows of cells have.
    const wide = (outWidth >> 3) + 2;
    const high = (outHeight >> 3) + 2;
    if (wide !== this.cellsWide || high !== this.cellsHigh) {
      this.cells = new Uint16Array(wide * high * 4);
      this.cellsWide = wide;
      this.cellsHigh = high;
      this.cellsVersion++;
    }
    const cells = this.cells;
    const primary = map.primary & 1;
    const origin = this.origin;
    const first = this.first;
    for (let layer = 0; layer < 3; layer++) {
      const from = layer === 2 ? primary : layer;
      origin[layer * 2] = mapX[from] - left;
      origin[layer * 2 + 1] = mapY[from] - top;
      first[layer * 2] = origin[layer * 2] >> 3;
      first[layer * 2 + 1] = origin[layer * 2 + 1] >> 3;
    }
    let differ = false;
    for (let cy = 0; cy < high; cy++) {
      let at = cy * wide * 4;
      const ya = first[1] + cy;
      const yb = first[3] + cy;
      const yc = first[5] + cy;
      for (let cx = 0; cx < wide; cx++, at += 4) {
        let a = map.tile(0, first[0] + cx, ya);
        let b = map.tile(1, first[2] + cx, yb);
        const c = map.cover(first[4] + cx, yc);
        let d = 0;
        if (bank) {
          d = (a > 0xffff ? 1 : 0) | (b > 0xffff ? 2 : 0);
          a &= 0xffff;
          b &= 0xffff;
        }
        if (cells[at] !== a || cells[at + 1] !== b || cells[at + 2] !== c || cells[at + 3] !== d) {
          cells[at] = a;
          cells[at + 1] = b;
          cells[at + 2] = c;
          cells[at + 3] = d;
          differ = true;
        }
      }
    }
    this.cellCalls = wide * high * 3;
    if (differ) this.cellsVersion++;
  }
}
