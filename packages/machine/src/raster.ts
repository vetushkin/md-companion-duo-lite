// A native-style compiled raster kernel: private fixed WebAssembly memory per VDP.
// This is an optional acceleration path, not a second emulator or a new save format.
import { RASTER_SIMD_WASM } from "./raster-simd-wasm-bytes.ts";
import { RASTER_WASM } from "./raster-wasm-bytes.ts";
export const RASTER_WIDTH = 2048;
const CELLS = 258;
const FRAME_PIXELS = 262144;
interface Exports {
  memory: WebAssembly.Memory;
  frame_ptr(slot: number): number;
  simd_available(): number;
  compose_experimental(
    from: number,
    to: number,
    back: number,
    sh: number,
    cover: number,
    ox: number,
    first: number,
    slot: number,
    base: number,
    simd: number,
  ): void;
  sat_ptr(): number;
  collision_ptr(): number;
  sprite_set_ptr(): number;
  sprite_entry_ptr(): number;
  true_y_ptr(): number;
  shift_x_ptr(): number;
  shift_y_ptr(): number;
  sprite_bounds_ptr(): number;
  draw_sprites(
    y: number,
    width: number,
    from: number,
    to: number,
    left: number,
    table: number,
    satMask: number,
    unlimited: number,
    mode: number,
    pictureHeight: number,
    hasTrueY: number,
    parkedTrueY: number,
    parkedMapY: number,
    maskLeft: number,
    crop: number,
  ): void;
  scan_sprite_flags(y: number, h40: number, table: number, prev: number): number;
  vram_ptr(): number;
  vsram_ptr(): number;
  layer_ptr(i: number): number;
  palette_ptr(): number;
  cover_ptr(): number;
  covers_ptr(): number;
  output_ptr(): number;
  entries_ptr(i: number): number;
  draw_plane(
    dest: number,
    y: number,
    table: number,
    which: number,
    from: number,
    to: number,
    left: number,
    pw: number,
    ph: number,
    hs: number,
    cs: number,
  ): void;
  draw_map(layer: number, from: number, to: number, ox: number, first: number, fy: number): number;
  compose(from: number, to: number, back: number, sh: number, cover: number, ox: number, first: number): void;
}
let module: WebAssembly.Module | null = null;
let simdModule: WebAssembly.Module | null | undefined;
let forceShared: boolean | undefined;
export function forceSharedRasterForTests(value?: boolean): void {
  forceShared = value;
}
let force: boolean | undefined;
/** Node regression tests can explicitly instantiate both implementations. */
export function forceRasterForTests(value?: boolean): void {
  force = value;
}
export function newRaster(): Raster | null {
  if (!(force ?? (typeof navigator !== "undefined" && /Android/.test(navigator.userAgent)))) return null;
  try {
    if (simdModule === undefined) {
      try {
        simdModule = new WebAssembly.Module(RASTER_SIMD_WASM);
      } catch {
        simdModule = null;
      }
    }
    const selected = simdModule ?? (module ??= new WebAssembly.Module(RASTER_WASM));
    return new Raster(new WebAssembly.Instance(selected).exports as unknown as Exports);
  } catch {
    return null; // older browser, unavailable WebAssembly: the existing JS code is unchanged
  }
}
export class Raster {
  enabled = true;
  spritesEnabled = true;
  simdEnabled = true;
  sharedFrameEnabled = forceShared ?? (typeof navigator !== "undefined" && /Android/.test(navigator.userAgent));
  readonly simdAvailable: boolean;
  readonly frames: Uint32Array<ArrayBuffer>[];
  private nextFrame = 0;
  private frameOwner: object | null = null;
  newFrame(count: number, owner?: object): Uint32Array<ArrayBuffer> | null {
    if (!this.sharedFrameEnabled || count > FRAME_PIXELS) return null;
    // Standalone tools/tests can instantiate several renderers over one VDP.
    // Give only its primary renderer the two shared frame slots.
    if (owner) {
      if (this.frameOwner && this.frameOwner !== owner) return null;
      this.frameOwner = owner;
    }
    const slot = this.nextFrame;
    this.nextFrame ^= 1;
    return this.frames[slot].subarray(0, count);
  }
  frameSlot(pixels: Uint32Array): number {
    if (pixels.buffer !== this.frames[0].buffer || pixels.length > FRAME_PIXELS) return -1;
    return pixels.byteOffset === this.frames[0].byteOffset ? 0 : pixels.byteOffset === this.frames[1].byteOffset ? 1 : -1;
  }

  readonly sat: Uint8Array<ArrayBuffer>;
  readonly collision: Uint8Array<ArrayBuffer>;
  readonly spriteSet: Uint8Array<ArrayBuffer>;
  readonly spriteEntry: Int16Array<ArrayBuffer>;
  readonly trueY: Int16Array<ArrayBuffer>;
  readonly shiftX: Int32Array<ArrayBuffer>;
  readonly shiftY: Int32Array<ArrayBuffer>;
  readonly spriteBounds: Int32Array<ArrayBuffer>;
  readonly vram: Uint8Array<ArrayBuffer>;
  readonly vsram: Uint16Array<ArrayBuffer>;
  readonly layers: Uint8Array<ArrayBuffer>[];
  readonly palette: Uint32Array<ArrayBuffer>;
  readonly cover: Uint8Array<ArrayBuffer>;
  readonly covers: Uint32Array<ArrayBuffer>;
  readonly output: Uint32Array<ArrayBuffer>;
  readonly rows: Int32Array<ArrayBuffer>[];
  readonly wasm: Exports;
  constructor(ex: Exports) {
    this.wasm = ex;
    const mem = ex.memory.buffer;
    this.simdAvailable = ex.simd_available() === 1;
    this.frames = [0, 1].map((i) => new Uint32Array(mem, ex.frame_ptr(i), FRAME_PIXELS));
    this.sat = new Uint8Array(mem, ex.sat_ptr(), 1024);
    this.collision = new Uint8Array(mem, ex.collision_ptr(), 512);
    this.spriteSet = new Uint8Array(mem, ex.sprite_set_ptr(), 80);
    this.spriteEntry = new Int16Array(mem, ex.sprite_entry_ptr(), 320);
    this.trueY = new Int16Array(mem, ex.true_y_ptr(), 80);
    this.shiftX = new Int32Array(mem, ex.shift_x_ptr(), 80);
    this.shiftY = new Int32Array(mem, ex.shift_y_ptr(), 80);
    this.spriteBounds = new Int32Array(mem, ex.sprite_bounds_ptr(), 2);
    this.vram = new Uint8Array(mem, ex.vram_ptr(), 65536);
    this.vsram = new Uint16Array(mem, ex.vsram_ptr(), 64);
    this.layers = [0, 1, 2].map((i) => new Uint8Array(mem, ex.layer_ptr(i), RASTER_WIDTH));
    this.palette = new Uint32Array(mem, ex.palette_ptr(), 192);
    this.cover = new Uint8Array(mem, ex.cover_ptr(), CELLS);
    this.covers = new Uint32Array(mem, ex.covers_ptr(), 256);
    this.output = new Uint32Array(mem, ex.output_ptr(), RASTER_WIDTH);
    this.rows = [0, 1].map((i) => new Int32Array(mem, ex.entries_ptr(i), CELLS));
  }
}
