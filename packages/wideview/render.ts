// The wider picture: the console's picture with margins drawn round it. Extends the console's
// renderer (packages/machine/src/render.ts), which draws the middle exactly as the console does.
//
// Shadow/highlight in the margins follows the console's rule: "planes" draws the margins as the
// middle; "playfield" counts plane A's priority only in its margins (plane B, the panels, is not
// drawn there); "map" takes the priority bits from the map source's entries.
// The left-column blank: in a wide view with something drawn left of the picture the column is
// drawn as the margin is, so the two meet.
//
// A bigger picture. The console shows 320 (or 256) by 224, or by 240 when a PAL game asks for the taller picture. With margins (`setView`) the renderer draws
// more around that, and `around` says what:
//   "none"       nothing: the margins stay black;
//   "planes"     both planes continued left and right, as far as the game keeps them filled
//                (right for a scene whose plane is wider than the screen);
//   "playfield"  for scenes where plane A is the world and plane B holds the status panels
//                (320-wide mode only): plane A is continued on all four sides (from a terrain source
//                where the game has not drawn it), and the panels are lifted off the middle
//                and put at the edges of the bigger picture;
//   "map"        for games that keep the whole current map in their own memory and copy only
//                the part under the camera into planes no bigger than the screen (either
//                width): the console's picture stays as the console draws it, and everything
//                around it is drawn from a map source a game module supplies (see MapSource):
//                both layers, the sprites, and whatever the module says must stay hidden.
// Which of these a scene gets is for a game module to say; the renderer knows no game.
// The game is never changed by any of this. With no margins the picture is the console's, exactly.

import { NO_PLACE, PanelHold, placeDx, placeDy, placeKey } from "../machine/src/panelhold.ts";
import { hScrollRow, PLANE_CELLS, Renderer, SCREEN_HEIGHT, SCREEN_WIDTH } from "../machine/src/render.ts";
import { RASTER_WIDTH } from "../machine/src/raster.ts";
import type { Vdp } from "../machine/src/vdp.ts";
import type { ChipMap } from "./chipmap.ts";

const CELLS_X = SCREEN_WIDTH >> 3;
const CELLS_Y = SCREEN_HEIGHT >> 3;

export interface RenderOptions {
  /** Extra pixels to show left and right of the console's own picture. */
  left?: number;
  right?: number;
  /** Extra rows to show above and below it. */
  top?: number;
  bottom?: number;
}

export type Around = "none" | "planes" | "playfield" | "map";

/**
 * A map held in the game's own memory, as a game module hands it to the renderer for "map".
 * The renderer knows nothing of where a game keeps it: it asks for the name-table entry of a
 * cell (8 x 8 pixels) of each layer, in that layer's own world coordinates, and is told which
 * world pixel each layer shows at the top-left of the console's picture.
 *
 * The module reads the game's memory before a frame is run; the chip may show that position a
 * little later or earlier (its scroll registers are written at the vertical interrupt), so the
 * module also says which scroll values go with the position it read, and the renderer shifts
 * the map by the difference from the scroll the chip really has. For that to keep the map on
 * the chip's cell grid, `originX + scrollX` and `originY - scrollY` must be multiples of 8.
 */
export interface MapSource {
  /** The entry (the chip's own format: tile, flips, palette, priority) of cell (cellX, cellY) of a layer: 0 = what plane A shows, 1 = plane B. */
  tile(layer: number, cellX: number, cellY: number): number;
  /** Per layer: the world pixel shown at the top-left of the console's picture. */
  readonly originX: Int32Array;
  readonly originY: Int32Array;
  /** Per layer: the horizontal and vertical scroll values the chip has when it shows that position. */
  readonly scrollX: Int32Array;
  readonly scrollY: Int32Array;
  /** The layer in whose world `cover` is asked. */
  primary: number;
  /**
   * What hides a cell of the primary layer's world from the bigger picture: 0 = nothing, it is
   * drawn; otherwise a colour number (see coverRgb) that is shown instead of the map and of any
   * sprite there (outside the map, or not yet seen by the player).
   */
  cover(cellX: number, cellY: number): number;
  /**
   * True when the source accepts the chip's two-cell column vertical scroll: each margin then
   * carries on the height of the console's nearest column (the first on the left, the last on the right).
   */
  columnScroll?: boolean;
  /** Colours for `cover`: three bytes (R, G, B) per colour number; number 0 is unused. */
  readonly coverRgb: Uint8Array;
  /**
   * Columns at the left of the console's picture that the game itself hides behind sprites (a
   * plane exactly as wide as the screen has one stale column while it scrolls). They are drawn
   * from the source, and the sprites hiding them are left out.
   */
  maskLeft: number;
  /** The vertical position word the game gives a sprite it wants hidden, or -1. Such sprites stay hidden in the bigger picture unless `spriteSet` says otherwise. */
  parkedY: number;
  /**
   * Per sprite number: 1 when the module supplies the sprite's entry itself (an object the game left out because it lies outside the console's picture).
   * 2: the same, for a sprite the game does draw in the console's picture and the module moves (a status display taken to the edge of the
   * bigger picture): it shows only where the module's entry puts it, in the middle as well as round it.
   */
  readonly spriteSet: Uint8Array;
  /** Four numbers per sprite number: x and y of its top-left corner counted from the top-left of the console's picture, the size byte and the attribute word, both as the chip keeps them. */
  readonly spriteEntry: Int16Array;
  /** Asked when a frame's first line is drawn: may the surroundings be drawn from this source in this frame? When false they stay black and the console's picture is untouched. */
  ready(renderer: Renderer): boolean;
  /**
   * For a game that builds a fresh sprite list every frame and simply leaves out what lies
   * outside the console's picture (so there is no sprite number to fill in through `spriteSet`):
   * how many further sprites the module supplies, and four numbers for each, as in
   * `spriteEntry`. They are drawn round the console's picture only, after the game's own list:
   * behind its sprites, and among themselves the first in front. Where the module has `mapTiles`,
   * an entry whose size number has bit 8 set takes its tiles from there instead (a thing the game
   * has not made yet, whose graphics were never sent to video memory).
   */
  extraCount?: number;
  extraEntry?: Int16Array;
  /**
   * Where the extra sprites' tiles are read (64 KB, 32 bytes a tile, as video memory), when the
   * module supplies them itself (a game that loads an object's graphics only while it is near: the module copies them
   * from the ROM). Without it they are read from video memory, as the game's own sprites are.
   */
  extraTiles?: Uint8Array;
  /** Per-line levels with a water palette split: draw upper and lower rows with their respective edge colours. */
  edgePalettes?: boolean;
  /**
   * A second bank of tiles for the map (64 KB, 32 bytes a tile, as video memory), for a game that
   * loads a tile set only while something near needs it: the module unpacks the rest from the ROM.
   * An entry from `tile` above $FFFF takes its tile from here (its low 16 bits as usual). Without it
   * entries are 16 bits and every tile is read from video memory.
   */
  mapTiles?: Uint8Array;
  /**
   * Pixels at the right of the console's picture that are a status panel the module wants at the
   * right edge of the bigger picture: those columns fit the visible height when zoomed in, and
   * the map source is drawn where they were. Absent or 0: the picture's middle is the console's.
   */
  rightPanel?: number;
  /**
   * Lines at the top of the console's picture that are a status panel the module wants at the top
   * corners of the bigger picture: its columns left of `topPanelSplit` go to the top-left corner,
   * the rest to the top-right, as the console drew them, and the map source is drawn where they
   * were. Used only when the picture is wider on both sides. Absent or 0: the middle is the console's.
   */
  topPanel?: number;
  topPanelSplit?: number;
  /**
   * With `topPanel`: the panel stays whole in the middle, where the console draws it, and comes
   * down only by the rows the screen cuts off the top of the picture (a zoom too big for the
   * screen), so that it stays whole. With nothing cut the middle is the console's.
   */
  topPanelInMiddle?: boolean;
  /**
   * With `topPanel` in the corners: lines of the window under it that stay in the middle (a
   * message strip hung under a status bar). They come down by the rows the screen cuts off the top,
   * as the corners do, so they stay clear of them; with nothing cut they are the console's.
   */
  topPanelBelow?: number;
  /**
   * With `topPanel` in the corners: the padding round the panels shows the map instead. Padding is
   * the colour of each corner part's top-left pixel wherever it reaches that part's outer edge
   * without crossing another colour, so artwork the panels' rims enclose keeps its black. Opt-in.
   */
  topPanelFloat?: boolean;
  /**
   * With `topPanel` (or `bottomPanel`) in the corners: closing ends drawn in the gap between the
   * parts, as lists of the panel's own columns (0 = its first). `left` columns go just after the
   * left part, in order; `right` columns just before the right part, in order, the last `cover` of
   * them drawn over the right part's first columns instead (to tidy a column the cut left behind).
   * An entry can be one column, or a column for each line of the panel (the last repeats). The parts
   * are otherwise drawn as they are without ends. Where the gap is too narrow for both ends and as
   * much open picture again, the ends are left out. Opt-in.
   */
  topPanelCaps?: {
    readonly left: readonly (number | readonly number[])[];
    readonly right: readonly (number | readonly number[])[];
    readonly cover?: number;
  };
  /**
   * With `topPanel` in the corners: the last this many columns left of `topPanelSplit` are a spacer,
   * and each part gets a closed inner end that width instead, copied from the panel's own first
   * columns (its outer left border and padding): mirrored after the left part, as they are before
   * the right part. The parts keep their places. When both ends and as much open picture again do
   * not fit in what the screen shows, the panel stays whole in the middle (`topPanelEndsFit`), moved
   * down by the rows cut off the top and in from a cut side, so all of it stays shown. Opt-in.
   */
  topPanelEnds?: number;
  /** Alternatively lift the last lines into the bottom corners, with the same horizontal split. */
  bottomPanel?: number;
  /**
   * From this line of the console's picture down, a line the game shows with the display turned
   * off (a blank band it keeps for loading graphics) is drawn from the map source instead, with
   * its sprites, as the rows under the picture are: before the band, while the display is on. A
   * line shown with the display on is the console's, as always. Opt-in.
   */
  blankBandFrom?: number;
}

/** Row `fineY` of an entry's tile from a map's own bank (MapSource.mapTiles), as Renderer.tileRowBits reads video memory. */
function bankRowBits(bank: Uint8Array, entry: number, fineY: number): number {
  const at = ((entry & 0x7ff) << 5) + ((entry & 0x1000 ? 7 - fineY : fineY) << 2);
  return (bank[at] << 24) | (bank[at + 1] << 16) | (bank[at + 2] << 8) | bank[at + 3];
}

/** The scanline at which the rows above and below the console's picture are drawn: mid-picture,
 *  so they use the palette and registers of the playfield rather than of a status bar. */
const MARGIN_ROWS_AT_LINE = 111;

export const NO_TRUE_Y = -32768;

/** A sprite placed in this top-left corner of sprite space (far outside the picture) is one the game put away. */
const PUT_AWAY_BELOW = 64;

/** A run of panel cells at least this long in one row is a bar: it is centred, never sent to a corner. */
const BAR_CELLS = 36;
/** A panel whose middle is in the outer third of the screen goes to that edge. */
const THIRD_X = [107, 213];
const THIRD_Y = [75, 149];

export class WideRenderer extends Renderer {
  /** What the margins show (see the top of this file). The caller sets it per scene. */
  around: Around = "planes";
  /** In "playfield": move the status panels to the edges. When false they stay in the middle. */
  panelsAtEdges = true;
  /**
   * In "playfield": where the game has not drawn plane A (outside the console's picture), take
   * the ground from this source instead: it returns the name-table entry for a world cell (for
   * example packages/games/starflight/terrain.ts). The four numbers place the world: the world pixel at the picture's top-left,
   * and the plane scroll that went with it. When null, plane A is continued as it is (it wraps).
   */
  terrain: ((cellX: number, cellY: number) => number) | null = null;
  terrainWorldX = 0;
  terrainWorldY = 0;
  terrainScrollX = 0;
  terrainScrollY = 0;
  /**
   * When set (bigger pictures only): for each sprite the game has parked at `parkedSpriteY`
   * because it lies outside the console's picture, the vertical position the game had worked out
   * for it (as the chip counts: 128 = top line), or `NO_TRUE_Y`. A game module that watches its
   * game's sprite routine fills this in.
   */
  spriteTrueY: Int16Array | null = null;
  /**
   * In "playfield" (bigger pictures only): further sprites the module supplies, for objects the
   * game holds in memory but has given no sprite because they lie outside the console's picture.
   * Four numbers each, as `MapSource.extraEntry`: x and y of the top-left corner counted from the
   * top-left of the console's picture, the size byte and the attribute word. Tiles are read from
   * video memory. Drawn after the game's own list: behind its sprites.
   */
  fieldExtraCount = 0;
  fieldExtraEntry: Int16Array | null = null;
  /** The vertical position at which the game parks a sprite it wants hidden; -1 when no game module has said. */
  parkedSpriteY = -1;
  /** Panels found in the last frame drawn with panels at the edges (for tests and diagnosis). */
  panelCount = 0;
  /** In "map": where the surroundings of the console's picture come from (see MapSource). */
  map: MapSource | null = null;
  /** True when the frame under way (or the last one drawn) took its surroundings from the map source. */
  mapDrawn = false;
  /**
   * How much of the picture the screen shows, in game pixels (columns, rows), centred: a zoom
   * too big for the screen shows less than the whole picture, cut evenly from each side.
   * Infinity, as headless, when the screen shows it all. A status display the module moves
   * (corner panels, moved sprites, panels moved by shape) keeps its distance from the nearest
   * edge of what is shown, so it stays whole.
   */
  seenWidth = Infinity;
  seenHeight = Infinity;
  /** Columns from the picture's right edge through the one-screen buttons, including any crop. */
  rightTabInset = 0;
  /** Columns and rows of the picture the screen cuts off at each side in the frame under way. */
  private cutX = 0;
  private cutY = 0;
  /**
   * When set: in "map", leave the pixels the map source
   * would fill to the GPU (chipmap.ts says how). With null nothing here changes.
   */
  chip: ChipMap | null = null;
  /** True while a frame is drawn that way. */
  private chipFrame = false;
  /** Output columns the sprites of the row just drawn may have touched (kept only for rows the GPU draws). */
  private spriteLo = 0x7fffffff;
  private spriteHi = -1;
  /** In "map": lines of a window panel taken to the corners this frame, and the console's pixels of those lines. */
  private panelLines = 0;
  private panelStart = 0;
  private panelInMiddle = false;
  /** Columns a panel kept whole in the middle moves to stay inside what the screen shows (`topPanelEnds` that do not fit). */
  private panelShift = 0;
  private panelBelow = 0;
  private panelHoldPixels = new Uint32Array(0);
  /** With `topPanelFloat`: 1 for a held panel pixel that is padding, and the fill's work list. */
  private panelPadding = new Uint8Array(0);
  private panelFill = new Int32Array(0);
  private rightPanelPixels = new Uint32Array(0);
  private readonly spriteInX = new Int32Array(80);
  private readonly spriteInY = new Int32Array(80);

  // Panels (plane B and the sprites that sit on it), kept apart so they can be put elsewhere.
  private readonly panelPixels = new Uint32Array(SCREEN_WIDTH * SCREEN_HEIGHT); // 0 = nothing
  private readonly panelSprites = new Uint8Array(SCREEN_WIDTH);
  // Read, never written, by tests that follow panel places frame by frame.
  readonly cellGroup = new Uint8Array(CELLS_X * CELLS_Y); // 0 = not a panel cell
  readonly groupDx = new Int32Array(256);
  readonly groupDy = new Int32Array(256);
  moving = false; // panels are being moved in the frame under way
  /** Keeps panel places steady while the game is part-way through a box (panelhold.ts). */
  private readonly panelHold = new PanelHold(CELLS_X * CELLS_Y);
  private readonly groupKeys = new Int32Array(256);
  private readonly keptPlaces = new Int32Array(CELLS_X * CELLS_Y);
  private terrainRow = new Uint16Array(0);
  private terrainRowY = 0x7fffffff;
  private terrainRowX = 0;
  // The map source: where each layer really is in the frame under way, and one row of cells per layer.
  private readonly mapX = new Int32Array(2);
  private readonly mapY = new Int32Array(2);
  /** mapY for the right margin: differs only under column vertical scroll (the last column's height). */
  private readonly mapYRight = new Int32Array(2);
  private mapRows = this.raster?.rows ?? [new Int32Array(0), new Int32Array(0)];
  private readonly mapRowY = new Int32Array(2).fill(0x7fffffff);
  private readonly mapRowX = new Int32Array(2);
  private coverRow = this.raster?.cover ?? new Uint8Array(0);
  private coverRowY = 0x7fffffff;
  private coverRowX = 0;
  private readonly coverColour = this.raster?.covers ?? new Uint32Array(256);
  /** Set while the sprites round a map are drawn: the source whose sprite entries and hiding rules apply. */
  private spriteMap: MapSource | null = null;

  constructor(vdp: Vdp, options: RenderOptions = {}) {
    super(vdp);
    this.left = -1; // force the first setView to allocate
    this.setView(options.left ?? 0, options.right ?? 0, options.top ?? 0, options.bottom ?? 0);
  }

  /**
   * Sets the margins around the console's picture. Returns true when `pixels` was replaced
   * (the size changed), so a caller that holds on to it knows to look again.
   */
  setView(left: number, right: number, top: number, bottom: number): boolean {
    left = Math.max(0, left | 0);
    right = Math.max(0, right | 0);
    top = Math.max(0, top | 0);
    bottom = Math.max(0, bottom | 0);
    if (left === this.left && right === this.right && top === this.top && bottom === this.bottom) return false;
    this.panelHold.reset(); // the places depend on the margins
    this.left = left;
    this.right = right;
    this.top = top;
    this.bottom = bottom;
    return this.allocate();
  }
  /** True for line `y` of a blank band the map fills (`blankBandFrom`): at or below its first line, with the display off now. */
  private inBlankBand(y: number): boolean {
    const band = this.map!.blankBandFrom;
    return band !== undefined && y > MARGIN_ROWS_AT_LINE && y >= band && (this.vdp.reg[1] & 0x40) === 0 && (this.vdp.reg[11] & 3) === 0;
  }

  /**
   * With `topPanelEnds`: true when the corner parts, both ends and as much open picture again fit
   * across what the screen shows in the frame under way (call from `ready`). True without ends.
   */
  topPanelEndsFit(): boolean {
    const ends = Math.max(0, this.map?.topPanelEnds ?? 0);
    if (ends === 0) return true;
    const width = Math.min((this.vdp.reg[12] & 1) !== 0 ? 320 : 256, this.width);
    const side = Math.max(0, Math.min(this.cutX, this.outWidth - width));
    return width + 3 * ends <= this.outWidth - 2 * side;
  }

  /** How far a moved display at output pixel `at`, `size` long, goes to stay inside what is shown: in by the cut at its nearest edge. */
  private inSeen(at: number, size: number, total: number, cut: number): number {
    if (cut === 0) return 0;
    const step = 2 * at + size < total ? cut : -cut;
    // A tall display near the middle can hit the opposite edge after a full step.
    return size > total - 2 * cut ? step : Math.max(cut - at, Math.min(step, total - cut - at - size));
  }

  /** A moved display can span the centre line. Join neighbouring pieces before choosing either edge. */
  private moveDisplays(map: MapSource): void {
    const entries = map.spriteEntry;
    const pending: number[] = [];
    for (let i = 0; i < map.spriteSet.length; i++) if (map.spriteSet[i] === 2) pending.push(i);
    while (pending.length) {
      const group = [pending.pop()!];
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const i of group) {
        const at = i * 4;
        const x = entries[at];
        const y = entries[at + 1];
        const size = entries[at + 2];
        const right = x + (((size >> 2) & 3) + 1) * 8;
        const bottom = y + ((size & 3) + 1) * 8;
        x0 = Math.min(x0, x);
        y0 = Math.min(y0, y);
        x1 = Math.max(x1, right);
        y1 = Math.max(y1, bottom);
        // Allow a blank tile between a label and its digits. Follow chains in any sprite order.
        for (let j = pending.length - 1; j >= 0; j--) {
          const p = pending[j] * 4;
          const s = entries[p + 2];
          if (entries[p] > right + 8 || entries[p + 1] > bottom + 8) continue;
          if (entries[p] + (((s >> 2) & 3) + 1) * 8 < x - 8 || entries[p + 1] + ((s & 3) + 1) * 8 < y - 8) continue;
          group.push(pending[j]);
          pending.splice(j, 1);
        }
      }
      const dx = this.inSeen(this.left + x0, x1 - x0, this.outWidth, this.cutX);
      const dy = this.inSeen(this.top + y0, y1 - y0, this.outHeight, this.cutY);
      for (const i of group) {
        this.spriteInX[i] = dx;
        this.spriteInY[i] = dy;
      }
    }
  }

  private get big(): boolean {
    return (this.left | this.right | this.top | this.bottom) !== 0;
  }

  /** Draws scanline `y` (0 to pictureHeight - 1) into `pixels`. */
  override renderLine(y: number): void {
    if (y === 0) {
      this.frameSize();
      this.mapDrawn = false;
      this.chipFrame = false;
      this.cutX = this.seenWidth < this.outWidth ? Math.ceil((this.outWidth - this.seenWidth) / 2) : 0;
      this.cutY = this.seenHeight < this.outHeight ? Math.ceil((this.outHeight - this.seenHeight) / 2) : 0;
    }
    const playfield = this.big && this.around === "playfield";
    if (y === 0) {
      this.moving = playfield && this.panelsAtEdges && this.findPanels();
      if (this.moving) this.holdPanels();
      else this.panelHold.reset();
    }
    const base = (this.top + y) * this.outWidth;
    if (playfield) {
      this.playfieldRow(y, base);
      if (y === MARGIN_ROWS_AT_LINE) {
        for (let r = 0; r < this.top; r++) this.playfieldRow(r - this.top, r * this.outWidth);
        for (let r = 0; r < this.bottom; r++)
          this.playfieldRow(this.pictureHeight + r, (this.top + this.pictureHeight + r) * this.outWidth);
      }
      if (y === this.pictureHeight - 1 && this.moving) {
        this.extendPanels();
        this.placePanels();
      }
      return;
    }
    if (this.around === "map" && this.big) {
      if (y === 0) {
        this.mapDrawn = this.map !== null && this.beginMap(this.map);
        // Ends that do not fit: the panel whole in the middle, moved in to stay inside what is shown.
        const endsMiss = this.mapDrawn && !this.map!.bottomPanel && !this.topPanelEndsFit();
        this.panelInMiddle = this.mapDrawn && !this.map!.bottomPanel && (this.map!.topPanelInMiddle === true || endsMiss);
        this.panelShift = 0;
        if (endsMiss) {
          const width = Math.min((this.vdp.reg[12] & 1) !== 0 ? 320 : 256, this.width);
          const last = this.outWidth - this.cutX - width;
          const x = last >= this.cutX ? Math.min(Math.max(this.left, this.cutX), last) : Math.floor((this.outWidth - width) / 2);
          this.panelShift = Math.min(Math.max(0, x), this.outWidth - width) - this.left;
        }
        const below =
          this.mapDrawn && !this.panelInMiddle && !this.map!.bottomPanel && this.cutY > 0 ? Math.max(0, this.map!.topPanelBelow ?? 0) : 0;
        this.panelLines =
          this.mapDrawn && (this.panelInMiddle ? this.cutY > 0 || this.panelShift !== 0 : this.left > 0 && this.right > 0)
            ? Math.min(Math.max(0, this.map!.bottomPanel ?? this.map!.topPanel ?? 0) + below, this.pictureHeight)
            : 0;
        this.panelBelow = Math.min(below, this.panelLines);
        this.panelStart = this.map?.bottomPanel ? this.pictureHeight - this.panelLines : 0;
      }
      if (this.mapDrawn) {
        const perLine = (this.vdp.reg[11] & 3) !== 0; // scroll per line or per 8 lines: place the layers for this line
        if (y === 0 && this.chip !== null) this.beginChip(perLine);
        if (perLine) this.placeMap(this.map!, y);
        // A blank band's line keeps the map drawn for it before the band (blankBandFrom).
        if (!this.inBlankBand(y)) this.mapRow(y, base);
        // Per-line scrolling already uses the software path. At each
        // edge placeMap has just selected precisely that line's scroll.
        if (perLine && this.map!.edgePalettes) {
          if (y === 0 || y === this.pictureHeight - 1) {
            const width = Math.min((this.vdp.reg[12] & 1) !== 0 ? 320 : 256, this.width);
            if (y === 0) for (let r = 0; r < this.top; r++) this.marginRow(r - this.top, r * this.outWidth, width);
            else
              for (let r = 0; r < this.bottom; r++)
                this.marginRow(this.pictureHeight + r, (this.top + this.pictureHeight + r) * this.outWidth, width);
          }
        } else if (y === MARGIN_ROWS_AT_LINE) {
          const width = Math.min((this.vdp.reg[12] & 1) !== 0 ? 320 : 256, this.width);
          if (this.chipFrame)
            this.chip!.capture(
              this.vdp.vram,
              this.rgb,
              this.coverColour,
              this.vdp.reg[7] & 0x3f,
              this.map!,
              this.mapX,
              this.mapY,
              this.left,
              this.top,
              this.outWidth,
              this.outHeight,
            );
          if (perLine) this.placeMap(this.map!, 0);
          for (let r = 0; r < this.top; r++) this.marginRow(r - this.top, r * this.outWidth, width);
          if (perLine) this.placeMap(this.map!, this.pictureHeight - 1);
          for (let r = 0; r < this.bottom; r++)
            this.marginRow(this.pictureHeight + r, (this.top + this.pictureHeight + r) * this.outWidth, width);
          const band = this.map!.blankBandFrom;
          if (band !== undefined && !perLine)
            for (let r = Math.max(MARGIN_ROWS_AT_LINE + 1, band | 0); r < this.pictureHeight; r++)
              this.marginRow(r, (this.top + r) * this.outWidth, width);
        }
        if (y === this.pictureHeight - 1 && this.panelLines > 0) this.placeCornerPanel();
        return;
      }
      // Not sure of the source in this frame: the console's picture, with black around it.
    }
    if (y === 0 && this.chip !== null) this.chip.idle();
    const planes = this.around === "planes";
    this.consoleRow(y, base, planes ? 0 : this.left, planes ? this.outWidth : this.left + this.width, true, !planes || this.left === 0);
    if (y === MARGIN_ROWS_AT_LINE && (this.top || this.bottom)) {
      this.pixels.fill(this.black, 0, this.top * this.outWidth);
      this.pixels.fill(this.black, (this.top + this.pictureHeight) * this.outWidth);
    }
  }

  /**
   * Row `y` of a bigger picture whose world is plane A: `y` may lie above or below the console's
   * 224 lines. Plane A (or the terrain source) and the sprites that belong to the world fill the
   * whole row. Plane B, the panels, is either kept apart to be placed at the edges later, or,
   * when panels are not being moved, composed in the middle as the console does.
   */
  private playfieldRow(y: number, base: number): void {
    const vdp = this.vdp;
    const reg = vdp.reg;
    const width = Math.min((reg[12] & 1) !== 0 ? 320 : 256, this.width);
    this.loadPalette();
    const out = this.pixels;
    const total = this.outWidth;
    const backdrop = this.rgb[reg[7] & 0x3f];
    const inPicture = y >= 0 && y < this.pictureHeight;
    const inPanel = inPicture && y < SCREEN_HEIGHT;
    if ((reg[1] & 0x40) === 0) {
      out.fill(backdrop, base, base + total);
      if (inPanel) this.panelPixels.fill(0, y * SCREEN_WIDTH, (y + 1) * SCREEN_WIDTH);
      return;
    }
    const left = this.left;
    if (this.terrain) {
      if (inPicture) {
        this.terrainSpan(y, base, 0, left);
        this.planeSpan(y, base, left, left + width);
        this.terrainSpan(y, base, left + width, total);
      } else {
        this.terrainSpan(y, base, 0, total);
      }
    } else {
      this.planeSpan(y, base, 0, total);
    }
    const moving = this.moving;
    const sh = (reg[12] & 0x08) !== 0;
    if (inPicture && (!moving || !inPanel)) {
      // Panels stay where the console has them: the middle is the console's picture.
      this.consoleRow(y, base, left, left + width, false, left === 0);
      // World sprites in the margins only.
      this.drawSprites(y, width, 0, total, false);
      if (sh) {
        this.shOver(base, 0, left);
        this.shOver(base, left + width, total);
      } else {
        this.spritesOver(base, 0, left);
        this.spritesOver(base, left + width, total);
      }
      return;
    }
    this.drawSprites(y, width, 0, total, moving && inPanel);
    if (sh) this.shOver(base, 0, total);
    else this.spritesOver(base, 0, total);
    if (inPanel && moving) {
      // The panel layer of this line: plane B, with the sprites that sit on panels over it.
      this.drawPlane(this.planeB, y, (reg[4] & 0x07) << 13, 1, left, left + width);
      const a = this.planeA;
      const b = this.planeB;
      const ps = this.panelSprites;
      const rgb = this.rgb;
      const panel = this.panelPixels;
      const at = y * SCREEN_WIDTH;
      for (let x = 0; x < width; x++) {
        const sv = ps[x];
        const bv = b[left + x];
        if (sh) {
          // Plane A's priority shades the panel as on the console; its pixels are not part of it.
          const k = this.shIndex(sv, a[left + x] & 0x80, bv, -1);
          panel[at + x] = k < 0 ? 0 : rgb[k];
        } else panel[at + x] = sv & 0x0f ? rgb[sv & 0x3f] : bv & 0x0f ? rgb[bv & 0x3f] : 0;
      }
      if (width < SCREEN_WIDTH) panel.fill(0, at + width, at + SCREEN_WIDTH);
    }
  }

  /** Puts the sprite line over what is already in `pixels`, respecting plane A's priority. */
  private spritesOver(base: number, from: number, to: number): void {
    const s = this.sprites;
    const a = this.planeA;
    const out = this.pixels;
    const rgb = this.rgb;
    for (let i = from; i < to; i++) {
      const sv = s[i];
      if ((sv & 0x0f) === 0) continue;
      const av = a[i];
      if (av & 0x80 && av & 0x0f && !(sv & 0x80)) continue; // a high-priority tile hides a low-priority sprite
      out[base + i] = rgb[sv & 0x3f];
    }
  }

  /** Plane A straight into `pixels` (and its priority into the line buffer), a tile row at a time. */
  private planeSpan(y: number, base: number, from: number, to: number): void {
    const vdp = this.vdp;
    const reg = vdp.reg;
    const vram = vdp.vram;
    const planeW = PLANE_CELLS[reg[16] & 3];
    const planeH = PLANE_CELLS[(reg[16] >> 4) & 3];
    const maskX = planeW * 8 - 1;
    const maskY = planeH * 8 - 1;
    const hTable = (reg[13] & 0x3f) << 10;
    const hMode = reg[11] & 3;
    const scrollLine = Math.min(this.pictureHeight - 1, Math.max(0, y)); // the scroll table covers the console's lines only
    const hRow = hScrollRow(hMode, scrollLine);
    const hScroll = this.word(hTable + hRow * 4) & 0x3ff;
    const py = (y + (vdp.vsram[0] & 0x3ff)) & maskY;
    const rowBase = ((reg[2] & 0x38) << 10) + (py >> 3) * planeW * 2;
    const fineY = py & 7;
    const out = this.pixels;
    const a = this.planeA;
    const rgb = this.rgb;
    const backdrop = rgb[reg[7] & 0x3f];
    const left = this.left;
    let i = from;
    while (i < to) {
      const px = (i - left - hScroll) & maskX;
      const at = (rowBase + ((px >> 3) << 1)) & 0xffff;
      const entry = (vram[at] << 8) | vram[(at + 1) & 0xffff];
      const flags = ((entry >> 8) & 0x80) | ((entry >> 9) & 0x30);
      const bits = this.tileRowBits(entry, fineY);
      const flip = (entry & 0x0800) !== 0;
      let fx = px & 7;
      const end = Math.min(to, i + 8 - fx);
      for (; i < end; i++, fx++) {
        const c = (bits >>> ((flip ? fx : 7 - fx) << 2)) & 15;
        a[i] = flags | c;
        out[base + i] = c ? rgb[(flags & 0x30) | c] : backdrop;
      }
    }
  }

  /** Ground from the terrain source straight into `pixels`, continuing what plane A shows on screen. */
  private terrainSpan(y: number, base: number, from: number, to: number): void {
    if (to <= from) return;
    const terrain = this.terrain!;
    const vdp = this.vdp;
    // The chip's scroll may be a frame behind the game's variables; allow for the difference.
    const hsChip = this.word((vdp.reg[13] & 0x3f) << 10) & 0x1ff;
    const vsChip = vdp.vsram[0] & 0x1ff;
    const lagX = (((this.terrainScrollX - hsChip + 256) & 511) - 256) | 0;
    const lagY = (((vsChip - this.terrainScrollY + 256) & 511) - 256) | 0;
    const wy = this.terrainWorldY + y + lagY;
    const cellY = wy >> 3;
    const fineY = wy & 7;
    const left = this.left;
    // One row of cells serves eight rows of pixels: look the entries up once.
    const firstCell = (this.terrainWorldX - left + lagX) >> 3;
    const cells = (this.outWidth >> 3) + 2;
    if (this.terrainRowY !== cellY || this.terrainRowX !== firstCell || this.terrainRow.length < cells) {
      if (this.terrainRow.length < cells) this.terrainRow = new Uint16Array(cells);
      for (let k = 0; k < cells; k++) this.terrainRow[k] = terrain(firstCell + k, cellY);
      this.terrainRowY = cellY;
      this.terrainRowX = firstCell;
    }
    const row = this.terrainRow;
    const out = this.pixels;
    const a = this.planeA;
    const rgb = this.rgb;
    const backdrop = rgb[vdp.reg[7] & 0x3f];
    let i = from;
    while (i < to) {
      const wx = this.terrainWorldX + (i - left) + lagX;
      const entry = row[(wx >> 3) - firstCell];
      const flags = ((entry >> 8) & 0x80) | ((entry >> 9) & 0x30);
      const bits = this.tileRowBits(entry, fineY);
      const flip = (entry & 0x0800) !== 0;
      let fx = wx & 7;
      const end = Math.min(to, i + 8 - fx);
      for (; i < end; i++, fx++) {
        const c = (bits >>> ((flip ? fx : 7 - fx) << 2)) & 15;
        a[i] = flags | c;
        out[base + i] = c ? rgb[(flags & 0x30) | c] : backdrop;
      }
    }
  }

  /**
   * Works out where each layer of a map source really is in the picture the chip is about to
   * draw: the position the module read, moved by however much the chip's scroll differs from
   * the scroll that goes with it. With scroll per line (or per 8 lines), as for picture line `line`.
   */
  private placeMap(map: MapSource, line = 0): void {
    const vdp = this.vdp;
    const reg = vdp.reg;
    const sizeX = PLANE_CELLS[reg[16] & 3] * 8;
    const sizeY = PLANE_CELLS[(reg[16] >> 4) & 3] * 8;
    const hMode = reg[11] & 3;
    const hTable = ((reg[13] & 0x3f) << 10) + (hMode === 0 ? 0 : hMode === 3 ? line : line & ~7) * 4;
    for (let layer = 0; layer < 2; layer++) {
      const hScroll = this.word(hTable + layer * 2) & 0x3ff;
      const vScroll = vdp.vsram[layer] & 0x3ff;
      this.mapX[layer] = map.originX[layer] + (((map.scrollX[layer] - hScroll + (sizeX >> 1)) & (sizeX - 1)) - (sizeX >> 1));
      this.mapY[layer] = map.originY[layer] + (((vScroll - map.scrollY[layer] + (sizeY >> 1)) & (sizeY - 1)) - (sizeY >> 1));
      const lastColumn = (((reg[12] & 1) !== 0 ? 19 : 15) << 1) + layer;
      const vRight = reg[11] & 4 ? vdp.vsram[lastColumn] & 0x3ff : vScroll;
      this.mapYRight[layer] = this.mapY[layer] + (((vRight - vScroll + (sizeY >> 1)) & (sizeY - 1)) - (sizeY >> 1));
    }
  }

  /**
   * How many cells of a plane, among those wholly inside the console's picture, hold something
   * other than what the map source says is there (it stops counting past `limit`). A module
   * uses it to tell whether the planes show its map at all. Looks only; may be called between
   * frames, when it compares with the picture last drawn.
   */
  mapMismatches(map: MapSource, layer: number, limit = 0x7fffffff): number {
    const vdp = this.vdp;
    const reg = vdp.reg;
    if (reg[11] & 7) return 0x7fffffff; // per-line or per-column scroll: not a plain scrolled map
    this.placeMap(map);
    const width = (reg[12] & 1) !== 0 ? 320 : 256;
    const planeW = PLANE_CELLS[reg[16] & 3];
    const maskX = planeW * 8 - 1;
    const maskY = PLANE_CELLS[(reg[16] >> 4) & 3] * 8 - 1;
    const nameTable = layer ? (reg[4] & 0x07) << 13 : (reg[2] & 0x38) << 10;
    const hScroll = this.word(((reg[13] & 0x3f) << 10) + layer * 2) & 0x3ff;
    const vScroll = vdp.vsram[layer] & 0x3ff;
    const ox = this.mapX[layer];
    const oy = this.mapY[layer];
    const cx0 = (ox + Math.max(0, map.maskLeft) + 7) >> 3;
    const cx1 = (ox + width) >> 3;
    const cy0 = (oy + 7) >> 3;
    const cy1 = (oy + this.pictureHeight) >> 3;
    let bad = 0;
    for (let cy = cy0; cy < cy1; cy++) {
      const rowBase = nameTable + (((((cy * 8 - oy + vScroll) & maskY) >> 3) * planeW) << 1);
      for (let cx = cx0; cx < cx1; cx++) {
        const entry = this.word(rowBase + ((((cx * 8 - ox - hScroll) & maskX) >> 3) << 1));
        if (entry !== map.tile(layer, cx, cy) && ++bad > limit) return bad;
      }
    }
    return bad;
  }

  /**
   * The entry a plane holds for cell (cellX, cellY) of a map source's world, as the layers were
   * last placed (by `mapMismatches`, or at the start of a frame in "map"). A module uses it to
   * read what the game has drawn over its map inside the console's picture. Looks only.
   */
  mapPlaneEntry(layer: number, cellX: number, cellY: number): number {
    const vdp = this.vdp;
    const reg = vdp.reg;
    const planeW = PLANE_CELLS[reg[16] & 3];
    const maskX = planeW * 8 - 1;
    const maskY = PLANE_CELLS[(reg[16] >> 4) & 3] * 8 - 1;
    const nameTable = layer ? (reg[4] & 0x07) << 13 : (reg[2] & 0x38) << 10;
    const hScroll = this.word(((reg[13] & 0x3f) << 10) + layer * 2) & 0x3ff;
    const vScroll = vdp.vsram[layer] & 0x3ff;
    const px = (cellX * 8 - this.mapX[layer] - hScroll) & maskX;
    const py = (cellY * 8 - this.mapY[layer] + vScroll) & maskY;
    return this.word(nameTable + (((py >> 3) * planeW + (px >> 3)) << 1));
  }

  /** The start of a frame in "map": places the layers, asks the source whether it may be used, and forgets last frame's rows of cells. */
  private beginMap(map: MapSource): boolean {
    if (this.vdp.reg[11] & 4 && !map.columnScroll) return false; // per-column vertical scroll: not a plain scrolled map
    this.placeMap(map);
    if (!map.ready(this)) return false;
    if (this.cutX | this.cutY) this.moveDisplays(map);
    this.placeMap(map); // `ready` may have changed what the source holds
    this.mapRowY.fill(0x7fffffff);
    this.coverRowY = 0x7fffffff;
    const rgb = map.coverRgb;
    for (let n = 0; n * 3 + 2 < rgb.length && n < 256; n++) {
      const r = rgb[n * 3];
      const g = rgb[n * 3 + 1];
      const b = rgb[n * 3 + 2];
      this.coverColour[n] = this.littleEndian
        ? (0xff000000 | (b << 16) | (g << 8) | r) >>> 0
        : ((r << 24) | (g << 16) | (b << 8) | 0xff) >>> 0;
    }
    return true;
  }

  /** Picture row `y` (0 to 223) in "map": the console's own picture in the middle, the map source left and right of it and under the columns the game hides (and under a right panel the source moves to the edge). */
  private mapRow(y: number, base: number): void {
    const map = this.map!;
    const width = Math.min((this.vdp.reg[12] & 1) !== 0 ? 320 : 256, this.width);
    const hidden = Math.min(Math.max(0, map.maskLeft), width);
    const left = this.left;
    this.consoleRow(y, base, left + hidden, left + width, false, left === 0);
    this.mapSpan(y, base, 0, left + hidden, width);
    const panel = Math.min(Math.max(0, map.rightPanel ?? 0), width - hidden);
    if (panel > 0 && this.right > 0) {
      // The panel's columns, as the console drew them, to the right edge; the map where they were.
      const at = base + left + width - panel;
      const moved = base + this.outWidth - panel;
      this.pixels.copyWithin(moved, at, at + panel);
      if (this.cutY > 0 && y === this.pictureHeight - 1) this.fitRightPanel(panel);
      if (this.chipFrame) {
        // consoleRow writes these columns opaque every frame, so clear what the moved panel does not cover for the shader.
        this.pixels.fill(0, at, Math.min(at + panel, moved));
        this.chip!.changed[this.top + y] = 1;
      }
      this.mapSpan(y, base, left + width - panel, this.outWidth - panel, width);
    } else this.mapSpan(y, base, left + width, this.outWidth, width);
    if (y >= this.panelStart && y - this.panelStart < this.panelLines) {
      // A window panel's line: kept to be put in the corners at the frame's end; the map where it was.
      if (this.panelHoldPixels.length < this.panelLines * width) this.panelHoldPixels = new Uint32Array(this.panelLines * width);
      this.panelHoldPixels.set(this.pixels.subarray(base + left, base + left + width), (y - this.panelStart) * width);
      if (this.chipFrame) {
        // Console pixels have just been drawn opaque, even when the previous row was clean.
        this.pixels.fill(0, base + left, base + left + width);
        this.chip!.changed[this.top + y] = 1;
      }
      this.mapSpan(y, base, left, left + width, width);
    }
  }

  /**
   * The kept window panel's lines into the corresponding corners of the bigger picture: its left
   * part at the left edge, the rest at the right, at the top (or bottom) of what the screen shows.
   * A panel kept in the middle goes back where the console drew it, below what is cut off the top.
   */
  private placeCornerPanel(): void {
    const width = Math.min((this.vdp.reg[12] & 1) !== 0 ? 320 : 256, this.width);
    if (this.panelInMiddle) {
      for (let y = 0; y < this.panelLines && this.cutY + y < this.outHeight; y++)
        this.pixels.set(
          this.panelHoldPixels.subarray(y * width, (y + 1) * width),
          (this.cutY + y) * this.outWidth + this.left + this.panelShift,
        );
      this.markChipPanelRows(this.cutY, this.cutY + this.panelLines);
      return;
    }
    const split = Math.min(Math.max(0, this.map!.topPanelSplit ?? 0), width);
    // Lines under the corners (topPanelBelow) go back to the middle, below what is cut off the top.
    for (let y = this.panelLines - this.panelBelow; y < this.panelLines && this.cutY + y < this.outHeight; y++)
      this.pixels.set(this.panelHoldPixels.subarray(y * width, (y + 1) * width), (this.cutY + y) * this.outWidth + this.left);
    const lines = Math.min(this.panelLines - this.panelBelow, this.outHeight);
    const first = this.map!.bottomPanel ? this.outHeight - this.panelLines - this.cutY : this.cutY;
    const side = Math.min(this.cutX, this.outWidth - width);
    const float = this.map!.topPanelFloat === true;
    const ends = float ? 0 : Math.max(0, Math.min(this.map!.topPanelEnds ?? 0, split, width - split));
    if (float) {
      this.markPadding(width, lines, 0, split);
      this.markPadding(width, lines, split, width);
    }
    for (let y = 0; y < lines; y++) {
      const at = first + y;
      if (at < 0 || at >= this.outHeight) continue;
      const row = at * this.outWidth;
      const held = y * width;
      const right = row + this.outWidth - side - (width - split) - split;
      if (float) {
        for (let x = 0; x < width; x++)
          if (this.panelPadding[held + x] === 0) this.pixels[(x < split ? row + side : right) + x] = this.panelHoldPixels[held + x];
        continue;
      }
      this.pixels.set(this.panelHoldPixels.subarray(held, held + split - ends), row + side);
      this.pixels.set(this.panelHoldPixels.subarray(held + split, held + width), right + split);
      for (let k = 0; k < ends; k++) {
        const edge = this.panelHoldPixels[held + k];
        this.pixels[row + side + split - 1 - k] = edge;
        this.pixels[right + split - ends + k] = edge;
      }
    }
    if (this.map!.topPanelCaps) this.placePanelCaps(width, split, lines, first, side);
    this.markChipPanelRows(first, first + lines);
    this.markChipPanelRows(this.cutY + this.panelLines - this.panelBelow, this.cutY + this.panelLines);
  }

  /** A placed HUD occupies opaque pixels in the shader overlay. Keep those rows dirty
   * until the next frame clears their old contents, even if the HUD moves or vanishes. */
  private markChipPanelRows(from: number, to: number): void {
    if (!this.chipFrame) return;
    const chip = this.chip!;
    for (let y = Math.max(0, from); y < Math.min(this.outHeight, to); y++) {
      chip.dirty[y] = chip.changed[y] = 1;
      const ref = chip.reference;
      if (ref) {
        const base = y * this.outWidth;
        for (let i = base; i < base + this.outWidth; i++) if (this.pixels[i] >>> 24 === 255) ref[i] = this.pixels[i];
      }
    }
  }

  /** `topPanelCaps`: the closing ends in the gap between the corner parts, when the gap has room for them and as much open picture again. */
  private placePanelCaps(width: number, split: number, lines: number, first: number, side: number): void {
    const { left, right } = this.map!.topPanelCaps!;
    const cover = Math.max(0, Math.min(this.map!.topPanelCaps!.cover ?? 0, right.length, width - split));
    const gap = this.outWidth - 2 * side - width;
    if (gap < 2 * (left.length + right.length - cover)) return;
    const column = (entry: number | readonly number[], y: number): number => {
      const c = typeof entry === "number" ? entry : entry[Math.min(y, entry.length - 1)];
      return Math.min(width - 1, Math.max(0, c | 0));
    };
    for (let y = 0; y < lines; y++) {
      const at = first + y;
      if (at < 0 || at >= this.outHeight) continue;
      const row = at * this.outWidth;
      const held = y * width;
      const after = row + side + split;
      const before = row + this.outWidth - side - (width - split) - (right.length - cover);
      for (let k = 0; k < left.length; k++) this.pixels[after + k] = this.panelHoldPixels[held + column(left[k], y)];
      for (let k = 0; k < right.length; k++) this.pixels[before + k] = this.panelHoldPixels[held + column(right[k], y)];
    }
  }

  /** `topPanelFloat`: mark columns `from` to `to` of the held lines that are padding (4-way fill from the part's edge). */
  private markPadding(width: number, lines: number, from: number, to: number): void {
    const size = lines * width;
    if (this.panelPadding.length < size) {
      this.panelPadding = new Uint8Array(size);
      this.panelFill = new Int32Array(size);
    }
    const held = this.panelHoldPixels;
    const pad = this.panelPadding;
    for (let y = 0; y < lines; y++) pad.fill(0, y * width + from, y * width + to);
    if (to <= from || lines <= 0) return;
    const colour = held[from];
    const stack = this.panelFill;
    let n = 0;
    const seed = (i: number): void => {
      if (pad[i] === 0 && held[i] === colour) {
        pad[i] = 1;
        stack[n++] = i;
      }
    };
    for (let x = from; x < to; x++) {
      seed(x);
      seed((lines - 1) * width + x);
    }
    for (let y = 0; y < lines; y++) {
      seed(y * width + from);
      seed(y * width + to - 1);
    }
    while (n > 0) {
      const i = stack[--n];
      const x = i % width;
      if (x > from) seed(i - 1);
      if (x < to - 1) seed(i + 1);
      if (i >= width) seed(i - width);
      if (i + width < size) seed(i + width);
    }
  }

  /** Fit a tall right panel after its last line is drawn. Keep single rows exact and average
   * rows that share a line so even a one-pixel stroke contributes. Only the column changes. */
  private fitRightPanel(panel: number): void {
    const height = this.pictureHeight;
    const shown = this.outHeight - 2 * this.cutY;
    if (shown <= 0 || shown >= height) return;
    const stride = this.outWidth;
    const start = (this.top + 1) * stride - panel;
    // Keep the result apart until both ends have moved in towards the middle.
    if (this.rightPanelPixels.length < shown * panel) this.rightPanelPixels = new Uint32Array(shown * panel);
    const held = this.rightPanelPixels;
    const src = new Uint8Array(this.pixels.buffer, this.pixels.byteOffset, this.pixels.byteLength);
    const dst = new Uint8Array(held.buffer);
    let first = 0;
    for (let y = 0; y < shown; y++) {
      const end = Math.round(((y + 1) * height) / shown);
      const at = start + first * stride;
      if (end === first + 1) held.set(this.pixels.subarray(at, at + panel), y * panel);
      else {
        for (let i = 0; i < panel * 4; i++) {
          let sum = 0;
          for (let j = first; j < end; j++) sum += src[(start + j * stride) * 4 + i];
          dst[y * panel * 4 + i] = sum / (end - first);
        }
      }
      first = end;
    }
    for (let y = 0; y < shown; y++) this.pixels.set(held.subarray(y * panel, (y + 1) * panel), (this.cutY + y + 1) * stride - panel);
  }

  /** A row above or below the console's picture: the map source, but in a moved right panel's column plain black, so the column runs the full height. */
  private marginRow(y: number, base: number, width: number): void {
    const map = this.map!;
    const panel = Math.min(Math.max(0, map.rightPanel ?? 0), width - Math.min(Math.max(0, map.maskLeft), width));
    const cut = panel > 0 && this.right > 0 ? this.outWidth - panel : this.outWidth;
    this.mapSpan(y, base, 0, cut, width);
    if (cut === this.outWidth) return;
    this.pixels.fill(this.black, base + cut, base + this.outWidth);
    if (this.chipFrame) {
      const chip = this.chip!;
      chip.dirty[this.top + y] = chip.changed[this.top + y] = 1;
      chip.reference?.fill(this.black, base + cut, base + this.outWidth);
    }
  }

  /**
   * Output columns `from` to `to` of row `y` (which may lie above or below the console's 224
   * lines) from the map source: both layers and the sprites, composed in the console's priority
   * order, with whatever the source says is hidden shown as its cover colour instead.
   */
  private mapSpan(y: number, base: number, from: number, to: number, width: number): void {
    if (to <= from) return;
    const map = this.map!;
    const out = this.pixels;
    this.loadPalette();
    const backdrop = this.rgb[this.vdp.reg[7] & 0x3f];
    if ((this.vdp.reg[1] & 0x40) === 0) {
      out.fill(backdrop, base + from, base + to);
      if (this.chipFrame) this.chip!.dirty[this.top + y] = this.chip!.changed[this.top + y] = 1;
      return;
    }
    if (this.chipFrame) {
      const chip = this.chip!;
      if (chip.reference !== null) {
        // For checks: the software picture of this span, kept beside the picture; the span itself is put back as it was.
        const held = out.slice(base + from, base + to);
        this.chipFrame = false;
        this.mapSpan(y, base, from, to, width);
        this.chipFrame = true;
        chip.reference.set(out.subarray(base + from, base + to), base + from);
        out.set(held, base + from);
      }
      this.chipSpan(y, base, from, to, width);
      return;
    }
    this.mapLayer(0, this.planeA, y, from, to);
    this.mapLayer(1, this.planeB, y, from, to);
    this.spriteMap = map;
    this.drawSprites(y, width, from, to, false);
    this.spriteMap = null;
    const ox = this.loadCoverRow(map, y);
    const first = ox >> 3;
    const cover = this.coverRow;
    const colour = this.coverColour;
    const a = this.planeA;
    const b = this.planeB;
    const s = this.sprites;
    const rgb = this.rgb;
    const sh = (this.vdp.reg[12] & 0x08) !== 0;
    const back = this.vdp.reg[7] & 0x3f;
    if (
      this.raster &&
      this.coverRow === this.raster.cover &&
      this.coverColour === this.raster.covers &&
      this.composeCompiled(base, from, to, back, sh, true, ox, first)
    )
      return;
    // Coverage changes only at an eight-pixel world-cell boundary. Select the composition
    // path once per span, preserving the shadow/highlight and moved-status priority rules.
    let i = from;
    while (i < to) {
      const wx = ox + i;
      const hide = cover[(wx >> 3) - first];
      const end = Math.min(to, i + 8 - (wx & 7));
      if (hide !== 0) {
        const covered = colour[hide];
        for (; i < end; i++) out[base + i] = s[i] & 0x40 && s[i] & 0x0f ? rgb[s[i] & 0x3f] : covered;
      } else if (sh) {
        for (; i < end; i++) out[base + i] = rgb[this.shIndex(s[i], a[i], b[i], back)];
      } else {
        for (; i < end; i++) {
          const c = this.front(s[i], a[i], b[i]);
          out[base + i] = c < 0 ? backdrop : rgb[c];
        }
      }
    }
  }

  /** The cover row for picture row `y` of the primary layer's world. Returns the world pixel at output column 0. */
  private loadCoverRow(map: MapSource, y: number): number {
    const primary = map.primary & 1;
    const cellY = (this.mapY[primary] + y) >> 3;
    const ox = this.mapX[primary] - this.left;
    const first = ox >> 3;
    const cells = (this.outWidth >> 3) + 2;
    if (this.coverRow.length < cells) {
      this.coverRow = new Uint8Array(cells);
      this.coverRowY = 0x7fffffff;
    }
    if (this.coverRowY !== cellY || this.coverRowX !== first) {
      for (let k = 0; k < cells; k++) this.coverRow[k] = map.cover(first + k, cellY);
      this.coverRowY = cellY;
      this.coverRowX = first;
    }
    return ox;
  }

  /** The start of a frame in "map" with a ChipMap: may its map pixels be left to the chip? */
  private beginChip(perLine: boolean): void {
    const chip = this.chip!;
    const reg = this.vdp.reg;
    // Drawn in software: scroll per line, shadow/highlight, a big-endian machine, a window panel
    // taken to the corners.
    if (
      perLine ||
      (chip.experimental && (reg[11] & 4) !== 0) || // shader cannot represent different right-margin vertical scroll
      (reg[12] & 0x08) !== 0 ||
      !this.littleEndian ||
      (this.panelLines > 0 && (!chip.experimental || !!this.map!.rightPanel))
    ) {
      chip.idle();
      return;
    }
    const map = this.map!;
    const key =
      (((((this.left * 31 + this.top) * 31 + this.width) * 31 + this.pictureHeight) * 31 + Math.max(0, map.maskLeft)) * 31 +
        Math.max(0, map.rightPanel ?? 0)) |
      0;
    chip.begin(this.pixels, this.outWidth, this.outHeight, key);
    this.chipFrame = true;
  }

  /**
   * Output columns `from` to `to` of row `y` when the map is left to
   * the chip: 0 everywhere, but for the sprites, which keep their colour and say their priority
   * in the alpha byte (255 with the priority bit, 128 without). A covered cell gets no sprite.
   */
  private chipSpan(y: number, base: number, from: number, to: number, width: number): void {
    const chip = this.chip!;
    const map = this.map!;
    const out = this.pixels;
    const row = this.top + y;
    if (chip.clean[row] === 0) out.fill(0, base + from, base + to);
    this.spriteLo = 0x7fffffff;
    this.spriteHi = -1;
    this.spriteMap = map;
    this.drawSprites(y, width, from, to, false);
    this.spriteMap = null;
    const lo = Math.max(from, this.spriteLo);
    const hi = Math.min(to, this.spriteHi);
    if (hi <= lo) return;
    const ox = this.loadCoverRow(map, y);
    const first = ox >> 3;
    const cover = this.coverRow;
    const s = this.sprites;
    const rgb = this.rgb;
    let any = false;
    for (let i = lo; i < hi; i++) {
      const sv = s[i];
      // A moved status display (bit 6) stays in front of the cover: opaque there, as the shader draws the cover first.
      const covered = cover[((ox + i) >> 3) - first] !== 0;
      if ((sv & 0x0f) === 0 || (covered && (sv & 0x40) === 0)) continue;
      out[base + i] = sv & 0x80 || covered ? rgb[sv & 0x3f] : (rgb[sv & 0x3f] & 0x80ffffff) >>> 0;
      any = true;
    }
    if (any) chip.dirty[row] = chip.changed[row] = 1;
  }

  /** One layer of the map source into a line buffer, for output columns `from` to `to` of row `y`. */
  private mapLayer(layer: number, dst: Uint8Array, y: number, from: number, to: number): void {
    const map = this.map!;
    const wy = (from >= this.left ? this.mapYRight[layer] : this.mapY[layer]) + y;
    const cellY = wy >> 3;
    const fineY = wy & 7;
    const ox = this.mapX[layer] - this.left; // the world pixel at output column 0
    const first = ox >> 3;
    const cells = (this.outWidth >> 3) + 2;
    const bank = map.mapTiles;
    let row = this.mapRows[layer];
    if (row.length < cells) {
      row = this.mapRows[layer] = new Int32Array(cells);
      this.mapRowY[layer] = 0x7fffffff;
    }
    // One row of cells serves eight rows of pixels: ask for the entries once.
    if (this.mapRowY[layer] !== cellY || this.mapRowX[layer] !== first) {
      for (let k = 0; k < cells; k++) {
        const t = map.tile(layer, first + k, cellY);
        row[k] = bank ? t : t & 0xffff;
      }
      this.mapRowY[layer] = cellY;
      this.mapRowX[layer] = first;
    }
    if (
      this.raster?.enabled &&
      this.outWidth <= RASTER_WIDTH &&
      row === this.raster.rows[layer] &&
      dst.buffer === this.raster.layers[layer].buffer &&
      this.raster.wasm.draw_map(layer, from, to, ox, first, fineY)
    )
      return;
    let i = from;
    while (i < to) {
      const wx = ox + i;
      const entry = row[(wx >> 3) - first];
      const flags = ((entry >> 8) & 0x80) | ((entry >> 9) & 0x30);
      const bits = entry > 0xffff ? bankRowBits(bank!, entry, fineY) : this.tileRowBits(entry, fineY);
      const flip = (entry & 0x0800) !== 0;
      const fx = wx & 7;
      const end = Math.min(to, i + 8 - fx);
      if (fx === 0 && end - i === 8) {
        // Most of a tile span is a full row; write its eight nibbles directly.
        if (flip) {
          dst[i] = flags | (bits & 15);
          dst[i + 1] = flags | ((bits >>> 4) & 15);
          dst[i + 2] = flags | ((bits >>> 8) & 15);
          dst[i + 3] = flags | ((bits >>> 12) & 15);
          dst[i + 4] = flags | ((bits >>> 16) & 15);
          dst[i + 5] = flags | ((bits >>> 20) & 15);
          dst[i + 6] = flags | ((bits >>> 24) & 15);
          dst[i + 7] = flags | (bits >>> 28);
        } else {
          dst[i] = flags | (bits >>> 28);
          dst[i + 1] = flags | ((bits >>> 24) & 15);
          dst[i + 2] = flags | ((bits >>> 20) & 15);
          dst[i + 3] = flags | ((bits >>> 16) & 15);
          dst[i + 4] = flags | ((bits >>> 12) & 15);
          dst[i + 5] = flags | ((bits >>> 8) & 15);
          dst[i + 6] = flags | ((bits >>> 4) & 15);
          dst[i + 7] = flags | (bits & 15);
        }
        i += 8;
      } else {
        let shift = (flip ? fx : 7 - fx) << 2;
        const step = flip ? 4 : -4;
        for (; i < end; i++, shift += step) dst[i] = flags | ((bits >>> shift) & 15);
      }
    }
  }

  /**
   * Finds the status panels: the cells of the console's screen where plane B shows something.
   * Groups them and decides where each group goes in the bigger picture. Returns false when the
   * screen is not laid out the way this needs (then panels stay in the middle for this frame).
   */
  private findPanels(): boolean {
    const vdp = this.vdp;
    const reg = vdp.reg;
    const vram = vdp.vram;
    this.panelCount = 0;
    if ((reg[12] & 1) === 0) return false; // 32-column mode: not seen in these scenes
    if (reg[11] & 7) return false; // per-line or per-column scroll: planes are not what we assume
    if ((reg[17] & 0x9f) !== 0 || (reg[18] & 0x9f) !== 0) return false; // the window plane is in use
    const hScroll = this.word(((reg[13] & 0x3f) << 10) + 2) & 0x3ff;
    const vScroll = vdp.vsram[1] & 0x3ff;
    if ((hScroll | vScroll) & 7) return false; // plane B not on the cell grid
    const planeW = PLANE_CELLS[reg[16] & 3];
    const planeH = PLANE_CELLS[(reg[16] >> 4) & 3];
    const nameB = (reg[4] & 0x07) << 13;
    const group = this.cellGroup;
    // 1. Which cells show something: 255 = yes, not yet grouped.
    let any = false;
    for (let cy = 0; cy < CELLS_Y; cy++) {
      const row = ((cy + (vScroll >> 3)) & (planeH - 1)) * planeW;
      for (let cx = 0; cx < CELLS_X; cx++) {
        const col = (cx - (hScroll >> 3)) & (planeW - 1);
        const at = (nameB + ((row + col) << 1)) & 0xffff;
        const tile = (((vram[at] << 8) | vram[(at + 1) & 0xffff]) & 0x7ff) << 5;
        let filled = 0;
        for (let k = 0; k < 32 && filled === 0; k += 4)
          filled = vram[tile + k] | vram[tile + k + 1] | vram[tile + k + 2] | vram[tile + k + 3];
        group[cy * CELLS_X + cx] = filled ? 255 : 0;
        if (filled) any = true;
      }
    }
    if (!any) return true;
    // 2. Bars: long runs in a row; rows with the same run are one bar.
    let groups = 0;
    const minX = new Int32Array(256).fill(CELLS_X);
    const maxX = new Int32Array(256).fill(-1);
    const minY = new Int32Array(256).fill(CELLS_Y);
    const maxY = new Int32Array(256).fill(-1);
    const isBar = new Uint8Array(256);
    const note = (g: number, cx: number, cy: number) => {
      if (cx < minX[g]) minX[g] = cx;
      if (cx > maxX[g]) maxX[g] = cx;
      if (cy < minY[g]) minY[g] = cy;
      if (cy > maxY[g]) maxY[g] = cy;
    };
    let prevFrom = -1;
    let prevTo = -1;
    let prevGroup = 0;
    for (let cy = 0; cy < CELLS_Y; cy++) {
      let barFrom = -1;
      let barTo = -1;
      for (let cx = 0; cx < CELLS_X; ) {
        if (group[cy * CELLS_X + cx] === 0) {
          cx++;
          continue;
        }
        let end = cx;
        while (end < CELLS_X && group[cy * CELLS_X + end] !== 0) end++;
        if (end - cx >= BAR_CELLS) {
          barFrom = cx;
          barTo = end;
        }
        cx = end;
      }
      if (barFrom >= 0) {
        let g = prevGroup;
        if (barFrom !== prevFrom || barTo !== prevTo || g === 0) {
          if (groups >= 250) return false;
          g = ++groups;
          isBar[g] = 1;
        }
        for (let cx = barFrom; cx < barTo; cx++) {
          group[cy * CELLS_X + cx] = g;
          note(g, cx, cy);
        }
        prevGroup = g;
      } else {
        prevGroup = 0;
      }
      prevFrom = barFrom;
      prevTo = barTo;
    }
    // 3. Everything else: cells that touch belong together.
    const stack: number[] = [];
    for (let start = 0; start < group.length; start++) {
      if (group[start] !== 255) continue;
      if (groups >= 250) return false;
      const g = ++groups;
      group[start] = g;
      stack.push(start);
      while (stack.length) {
        const cell = stack.pop()!;
        const cx = cell % CELLS_X;
        const cy = (cell / CELLS_X) | 0;
        note(g, cx, cy);
        if (cx > 0 && group[cell - 1] === 255) (group[cell - 1] = g), stack.push(cell - 1);
        if (cx < CELLS_X - 1 && group[cell + 1] === 255) (group[cell + 1] = g), stack.push(cell + 1);
        if (cy > 0 && group[cell - CELLS_X] === 255) (group[cell - CELLS_X] = g), stack.push(cell - CELLS_X);
        if (cy < CELLS_Y - 1 && group[cell + CELLS_X] === 255) (group[cell + CELLS_X] = g), stack.push(cell + CELLS_X);
      }
    }
    // 4. Where each goes: a panel keeps its distance from the screen edge it is nearest to.
    const centreX = ((this.outWidth - SCREEN_WIDTH) >> 1) - this.left;
    const centreY = ((this.outHeight - this.pictureHeight) >> 1) - this.top;
    for (let g = 1; g <= groups; g++) {
      const midX = (minX[g] + maxX[g] + 1) * 4;
      const midY = (minY[g] + maxY[g] + 1) * 4;
      this.groupDx[g] = isBar[g] ? centreX : midX < THIRD_X[0] ? -this.left : midX > THIRD_X[1] ? this.right : centreX;
      this.groupDy[g] = midY < THIRD_Y[0] ? -this.top : midY > THIRD_Y[1] ? this.bottom : centreY;
    }
    this.panelCount = groups;
    return true;
  }

  /**
   * Checks this frame's panel places against the last frame's (panelhold.ts): a frame that begins
   * with a box half drawn or half erased must not move a panel or drop one. Rewrites the groups
   * so that each group is the cells that go to one place.
   */
  private holdPanels(): void {
    const keys = this.groupKeys;
    for (let g = 1; g <= this.panelCount; g++) keys[g] = placeKey(this.groupDx[g], this.groupDy[g]);
    this.regroup(this.panelHold.settle(this.cellGroup, this.panelCount, keys));
  }

  /**
   * At the end of the frame: cells the game filled during the frame (a list drawn again after it
   * was cleared) had no place at its top, so they would not be drawn. Looks at plane B again: a
   * cell that is now part of a panel whose other cells all have one same place gets that place.
   * Nothing new is placed this way: a panel none of whose cells had a place stays undrawn.
   */
  private extendPanels(): void {
    const n = this.cellGroup.length;
    const kept = this.keptPlaces;
    for (let c = 0; c < n; c++) {
      const g = this.cellGroup[c];
      kept[c] = g ? placeKey(this.groupDx[g], this.groupDy[g]) : NO_PLACE;
    }
    const found = this.findPanels() && this.panelCount > 0;
    if (found) {
      // Per panel as the plane stands now: its place, if all its cells that had one agree.
      const agreed = this.groupKeys;
      agreed.fill(NO_PLACE, 0, this.panelCount + 1);
      for (let c = 0; c < n; c++) {
        const g = this.cellGroup[c];
        if (g === 0 || kept[c] === NO_PLACE || agreed[g] === -2) continue;
        agreed[g] = agreed[g] === NO_PLACE || agreed[g] === kept[c] ? kept[c] : -2;
      }
      for (let c = 0; c < n; c++) {
        const g = this.cellGroup[c];
        if (kept[c] === NO_PLACE && g !== 0 && agreed[g] >= 0) kept[c] = agreed[g];
      }
    }
    // Back to the places decided at the top of the frame, with the cells added.
    this.regroup(kept, found && (this.cutX | this.cutY) !== 0);
  }

  /** At a cut, keep distinct shapes even when their places coincide (top and bottom with no vertical margin). */
  private regroup(places: ArrayLike<number>, byShape = false): void {
    const group = this.cellGroup;
    const keys = this.groupKeys;
    const shapes = byShape ? new Uint8Array(256) : null;
    let groups = 0;
    for (let c = 0; c < group.length; c++) {
      const key = places[c];
      if (key === NO_PLACE) {
        group[c] = 0;
        continue;
      }
      let g = 1;
      while (g <= groups && (keys[g] !== key || (shapes && shapes[g] !== group[c]))) g++;
      if (g === 256 && shapes) {
        // A partially redrawn shape can span several held places. Fall back to places if the byte fills.
        this.regroup(places);
        return;
      }
      if (g > groups) {
        groups = g;
        if (shapes) shapes[g] = group[c];
        keys[g] = key;
        this.groupDx[g] = placeDx(key);
        this.groupDy[g] = placeDy(key);
      }
      group[c] = g;
    }
    this.panelCount = groups;
  }

  /** Forgets the panel places of earlier frames (call after a jump in time: a loaded state, a rewind). */
  forgetPanels(): void {
    this.panelHold.reset();
  }

  /** Copies each panel from where the console has it to its place in the bigger picture. */
  private placePanels(): void {
    if (this.panelCount === 0) return;
    const group = this.cellGroup;
    const panel = this.panelPixels;
    const out = this.pixels;
    const outWidth = this.outWidth;
    const outHeight = this.outHeight;
    if (this.cutX | this.cutY) this.panelsIn();
    for (let cy = 0; cy < CELLS_Y; cy++) {
      for (let cx = 0; cx < CELLS_X; cx++) {
        const g = group[cy * CELLS_X + cx];
        if (g === 0) continue;
        const toX = this.left + cx * 8 + this.groupDx[g];
        const toY = this.top + cy * 8 + this.groupDy[g];
        for (let r = 0; r < 8; r++) {
          const oy = toY + r;
          if (oy < 0 || oy >= outHeight) continue;
          const from = (cy * 8 + r) * SCREEN_WIDTH + cx * 8;
          const to = oy * outWidth + toX;
          for (let k = 0; k < 8; k++) {
            const v = panel[from + k];
            if (v !== 0 && toX + k >= 0 && toX + k < outWidth) out[to + k] = v;
          }
        }
      }
    }
  }

  /** Apply the cut once after regrouping, so the reported panel positions match the pixels. */
  private panelsIn(): void {
    const x0 = new Int32Array(256).fill(0x7fff);
    const y0 = new Int32Array(256).fill(0x7fff);
    const x1 = new Int32Array(256);
    const y1 = new Int32Array(256);
    const ox0 = new Int32Array(256).fill(0x7fff);
    const oy0 = new Int32Array(256).fill(0x7fff);
    const ox1 = new Int32Array(256);
    const oy1 = new Int32Array(256);
    const cells: number[][] = [];
    const active: number[] = [];
    for (let at = 0; at < CELLS_X * CELLS_Y; at++) {
      const g = this.cellGroup[at];
      if (g === 0) continue;
      const cx = (at % CELLS_X) * 8;
      const cy = Math.floor(at / CELLS_X) * 8;
      const x = this.left + cx + this.groupDx[g];
      const y = this.top + cy + this.groupDy[g];
      if (!cells[g]) {
        cells[g] = [];
        active.push(g);
      }
      cells[g].push(at);
      ox0[g] = Math.min(ox0[g], cx);
      oy0[g] = Math.min(oy0[g], cy);
      ox1[g] = Math.max(ox1[g], cx + 8);
      oy1[g] = Math.max(oy1[g], cy + 8);
      x0[g] = Math.min(x0[g], x);
      y0[g] = Math.min(y0[g], y);
      x1[g] = Math.max(x1[g], x + 8);
      y1[g] = Math.max(y1[g], y + 8);
    }
    const stepIn = (at: number, size: number, total: number, cut: number, edge: number): number => {
      if (cut === 0) return 0;
      const step = edge < 0 ? cut : edge > 0 ? -cut : 0;
      return size > total - 2 * cut ? step : Math.max(cut - at, Math.min(step, total - cut - at - size));
    };
    for (const g of active) {
      const midX = (ox0[g] + ox1[g]) >> 1;
      const midY = (oy0[g] + oy1[g]) >> 1;
      const edgeX = midX < THIRD_X[0] ? -1 : midX > THIRD_X[1] ? 1 : 0;
      const edgeY = midY < THIRD_Y[0] ? -1 : midY > THIRD_Y[1] ? 1 : 0;
      const dx = stepIn(x0[g], x1[g] - x0[g], this.outWidth, this.cutX, edgeX);
      const dy = stepIn(y0[g], y1[g] - y0[g], this.outHeight, this.cutY, edgeY);
      this.groupDx[g] += dx;
      this.groupDy[g] += dy;
      x0[g] += dx;
      x1[g] += dx;
      y0[g] += dy;
      y1[g] += dy;
    }
    this.separatePanels(active, cells, x0, y0, x1, y1);
  }

  /** Shifts overlapping moved panels apart inside the visible bounds (moving the smaller group first). */
  private separatePanels(active: number[], cells: number[][], x0: Int32Array, y0: Int32Array, x1: Int32Array, y1: Int32Array): void {
    const seenL = this.cutX;
    const seenR = this.outWidth - this.cutX;
    const seenT = this.cutY;
    const seenB = this.outHeight - this.cutY;
    const passes = Math.min(active.length, 4);
    for (let pass = 0; pass < passes; pass++) {
      let moved = false;
      for (let i = 0; i < active.length; i++) {
        const a = active[i];
        for (let j = i + 1; j < active.length; j++) {
          const b = active[j];
          if (x0[a] >= x1[b] || x0[b] >= x1[a] || y0[a] >= y1[b] || y0[b] >= y1[a]) continue;
          let hit = false;
          let moveRight = 0;
          let moveLeft = 0;
          let moveDown = 0;
          let moveUp = 0;
          const axOff = this.left + this.groupDx[a];
          const ayOff = this.top + this.groupDy[a];
          const bxOff = this.left + this.groupDx[b];
          const byOff = this.top + this.groupDy[b];
          for (const ca of cells[a]) {
            const ax = axOff + (ca % CELLS_X) * 8;
            const ay = ayOff + Math.floor(ca / CELLS_X) * 8;
            for (const cb of cells[b]) {
              const bx = bxOff + (cb % CELLS_X) * 8;
              const by = byOff + Math.floor(cb / CELLS_X) * 8;
              const sameY = ay < by + 8 && by < ay + 8;
              const sameX = ax < bx + 8 && bx < ax + 8;
              if (sameX && sameY) hit = true;
              if (sameY) {
                moveRight = Math.max(moveRight, ax + 8 - bx);
                moveLeft = Math.max(moveLeft, bx + 8 - ax);
              }
              if (sameX) {
                moveDown = Math.max(moveDown, ay + 8 - by);
                moveUp = Math.max(moveUp, by + 8 - ay);
              }
            }
          }
          if (!hit) continue;
          const aSmaller = cells[a].length < cells[b].length;
          const options: [number, number, number, number, number][] = [
            // [need, roomA, roomB, signX, signY] where b moves by +sign, a moves by -sign
            [moveRight, Math.max(0, x0[a] - seenL), Math.max(0, seenR - x1[b]), 1, 0],
            [moveLeft, Math.max(0, seenR - x1[a]), Math.max(0, x0[b] - seenL), -1, 0],
            [moveDown, Math.max(0, y0[a] - seenT), Math.max(0, seenB - y1[b]), 0, 1],
            [moveUp, Math.max(0, seenB - y1[a]), Math.max(0, y0[b] - seenT), 0, -1],
          ];
          let best: [number, number, number, number] | null = null;
          let bestCost = Infinity;
          let bestHits = Infinity;
          for (const [need, roomA, roomB, sx, sy] of options) {
            if (need <= 0 || need > roomA + roomB) continue;
            const stepA = aSmaller ? Math.min(need, roomA) : Math.max(0, need - roomB);
            const stepB = need - stepA;
            const dxA = -sx * stepA;
            const dyA = -sy * stepA;
            const dxB = sx * stepB;
            const dyB = sy * stepB;
            let newHits = 0;
            for (const c of active) {
              if (c === a || c === b) continue;
              if (x0[a] + dxA < x1[c] && x0[c] < x1[a] + dxA && y0[a] + dyA < y1[c] && y0[c] < y1[a] + dyA) newHits++;
              if (x0[b] + dxB < x1[c] && x0[c] < x1[b] + dxB && y0[b] + dyB < y1[c] && y0[c] < y1[b] + dyB) newHits++;
            }
            if (newHits < bestHits || (newHits === bestHits && need < bestCost)) {
              bestHits = newHits;
              bestCost = need;
              best = [dxA, dyA, dxB, dyB];
            }
          }
          if (!best) continue;
          const [dxA, dyA, dxB, dyB] = best;
          this.groupDx[a] += dxA;
          this.groupDy[a] += dyA;
          x0[a] += dxA;
          x1[a] += dxA;
          y0[a] += dyA;
          y1[a] += dyA;
          this.groupDx[b] += dxB;
          this.groupDy[b] += dyB;
          x0[b] += dxB;
          x1[b] += dxB;
          y0[b] += dyB;
          y1[b] += dyB;
          moved = true;
        }
      }
      if (!moved) break;
    }
  }

  /** Shadow/highlight: sprites and plane A (plane B not counted) composed into `pixels`, for the playfield's margins. */
  private shOver(base: number, from: number, to: number): void {
    const s = this.sprites;
    const a = this.planeA;
    const out = this.pixels;
    const rgb = this.rgb;
    const back = this.vdp.reg[7] & 0x3f;
    for (let i = from; i < to; i++) out[base + i] = rgb[this.shIndex(s[i], a[i], 0, back)];
  }

  /**
   * The sprites of row `y` into the sprite line buffer, for output columns `from` to `to`.
   * With `splitPanels`, a sprite that sits on a status panel (high priority, middle over a panel
   * cell) goes to the panel sprite line instead, so that it moves with its panel.
   */
  protected override drawSprites(y: number, width: number, from: number, to: number, splitPanels = false): void {
    const vdp = this.vdp;
    const world = this.sprites;
    world.fill(0, from, to);
    const panelLine = this.panelSprites;
    if (splitPanels) panelLine.fill(0);
    const h40 = width === 320;
    const table = h40 ? (vdp.reg[5] & 0x7e) << 9 : (vdp.reg[5] & 0x7f) << 9;
    const maxSprites = h40 ? 80 : 64;
    const left = this.left;
    const wide = this.big;
    const inPicture = y >= 0 && y < this.pictureHeight;
    // The console draws at most 20 sprites on a line; a bigger picture has room for all of them.
    const unlimited = wide || !this.spriteLimit;
    const maxPerLine = unlimited ? maxSprites : h40 ? 20 : 16;
    const trueY = wide ? this.spriteTrueY : null;
    // Round a map (see MapSource): entries the module supplies, sprites the game parked, sprites that hide columns.
    const sub = wide ? this.spriteMap : null;
    // In the console's middle of a picture drawn round a map: the sprites the module has moved (spriteSet 2) are drawn at their moved places.
    const movedOut = wide && sub === null && this.around === "map" && this.mapDrawn && this.map !== null ? this.map.spriteSet : null;
    let onLine = 0;
    let pixelsLeft = unlimited ? 0x7fffffff : width;
    let index = 0;
    let sawNonZeroX = false;
    const satMask = (vdp.reg[12] & 1) !== 0 ? 0x3ff : 0x1ff;
    const sat = vdp.sat;
    const r = this.raster;
    const mover = sub ?? (movedOut !== null ? this.map : null);
    const compiled =
      r?.enabled &&
      r.spritesEnabled &&
      this.outWidth <= RASTER_WIDTH &&
      !splitPanels &&
      (!trueY || trueY.length === 80) &&
      (!mover || (mover.spriteSet.length === 80 && mover.spriteEntry.length === 320));
    if (compiled) {
      if (trueY) r.trueY.set(trueY);
      if (mover) {
        r.spriteSet.set(mover.spriteSet);
        r.spriteEntry.set(mover.spriteEntry);
        if ((this.cutX | this.cutY) !== 0) {
          r.shiftX.set(this.spriteInX);
          r.shiftY.set(this.spriteInY);
        }
      }
      r.wasm.draw_sprites(
        y,
        width,
        from,
        to,
        left,
        table,
        satMask,
        Number(unlimited),
        wide ? (sub ? 2 : movedOut ? 3 : 1) : 0,
        this.pictureHeight,
        Number(!!trueY),
        this.parkedSpriteY,
        mover?.parkedY ?? -1,
        sub?.maskLeft ?? 0,
        Number((this.cutX | this.cutY) !== 0),
      );
      this.spriteLo = Math.min(this.spriteLo, r.spriteBounds[0]);
      this.spriteHi = Math.max(this.spriteHi, r.spriteBounds[1]);
    } else
      for (let n = 0; n < maxSprites; n++) {
        const at = table + index * 8;
        const satAt = (index * 8) & satMask;
        // Nine bits of Y. Interlace mode 2 would keep ten, and that picture is not drawn.
        let sy = (((sat[satAt] << 8) | sat[satAt + 1]) & 0x1ff) - 128;
        if (trueY !== null && sy === this.parkedSpriteY - 128) {
          if (trueY[index] === NO_TRUE_Y)
            sy = 0x4000; // parked for a reason we do not know: stays hidden
          else sy = trueY[index] - 128;
        }
        let own = -1; // where the module's own entry for this sprite is, if it gave one
        let shiftX = 0; // a moved status display's step in, to stay inside what the screen shows
        // In the middle, a sprite the module moved is drawn at its moved place, where that overlaps the middle.
        const mover = sub ?? (movedOut !== null && movedOut[index] === 2 ? this.map : null);
        if (mover !== null) {
          if (mover.spriteSet[index] !== 0) {
            own = index << 2;
            sy = mover.spriteEntry[own + 1];
            if (mover.spriteSet[index] === 2 && (this.cutX | this.cutY) !== 0) {
              sy += this.spriteInY[index];
              shiftX = this.spriteInX[index];
            }
          } else if (sy === mover.parkedY - 128) sy = 0x4000; // parked by the game: stays hidden
        }
        const size = own >= 0 ? mover!.spriteEntry[own + 2] : sat[satAt + 2];
        const link = sat[satAt + 3] & 0x7f;
        const cellsH = ((size >> 2) & 3) + 1;
        const cellsV = (size & 3) + 1;
        if (y >= sy && y < sy + cellsV * 8) {
          const attr = own >= 0 ? mover!.spriteEntry[own + 3] & 0xffff : this.word(at + 4);
          const wordX = own >= 0 ? (mover!.spriteEntry[own] + shiftX + 128) & 0xffff : this.word(at + 6);
          const rawX = own >= 0 ? 1 : wordX & 0x1ff;
          if (own < 0 && sub !== null && inPicture && sub.maskLeft > 0) {
            // A sprite that lies wholly over the columns the game hides is the one hiding them.
            const x0 = ((wordX << 16) >> 16) - 128;
            if (x0 >= 0 && x0 + cellsH * 8 <= sub.maskLeft) {
              if (link === 0 || link >= maxSprites) break;
              index = link;
              continue;
            }
          }
          if (own < 0 && wide && wordX < PUT_AWAY_BELOW && sy + 128 < PUT_AWAY_BELOW) {
            // Put away by the game; a bigger picture must not bring it back into view.
            if (link === 0 || link >= maxSprites) break;
            index = link;
            continue;
          }
          // A sprite at horizontal position 0 hides the rest of the list on this line.
          if (rawX === 0 && sawNonZeroX && (!wide || inPicture)) break;
          if (rawX !== 0 && (own < 0 || sub !== null)) sawNonZeroX = true; // a moved sprite is not in the middle's own list
          if (++onLine > maxPerLine) break;
          // The console keeps 9 bits of the position, so a sprite far to the right wraps round.
          // In a bigger picture we use the whole signed word the game wrote, and it stays where it is.
          const sx = (wide ? (wordX << 16) >> 16 : rawX) - 128;
          let row = y - sy;
          if (attr & 0x1000) row = cellsV * 8 - 1 - row;
          // Bit 6, unused by the chip's own order: a pixel of a status display the module moved (MapSource.spriteSet 2).
          const flags = ((attr >> 8) & 0x80) | ((attr >> 9) & 0x30) | (own >= 0 && mover!.spriteSet[index] === 2 ? 0x40 : 0);
          const tile = attr & 0x7ff;
          const spriteWidth = cellsH * 8;
          if (sx + left < this.spriteLo) this.spriteLo = sx + left;
          if (sx + left + spriteWidth > this.spriteHi) this.spriteHi = sx + left + spriteWidth;
          // Does it sit on a panel? Then it is part of the panel.
          let dst = world;
          let offset = left;
          let limitFrom = from;
          let limitTo = to;
          if (splitPanels && attr & 0x8000) {
            const midX = (sx + (spriteWidth >> 1)) >> 3;
            const midY = (sy + cellsV * 4) >> 3;
            if (midX >= 0 && midX < CELLS_X && midY >= 0 && midY < CELLS_Y && this.cellGroup[midY * CELLS_X + midX] !== 0) {
              dst = panelLine;
              offset = 0;
              limitFrom = 0;
              limitTo = SCREEN_WIDTH;
            }
          }
          // Off-span pixels still consume the console's sprite budget. Skip reading them,
          // but charge the entire drawable width exactly as the pixel loop did.
          const budget = Math.min(spriteWidth, Math.max(0, pixelsLeft));
          pixelsLeft -= budget;
          const start = Math.max(0, limitFrom - sx - offset);
          const stop = Math.min(budget, limitTo - sx - offset);
          for (let k = start; k < stop; k++) {
            const i = sx + k + offset;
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
    // Round a map: the sprites the module supplies beyond the game's own list.
    // Round a playfield: the same, from the renderer's own list (`fieldExtraEntry`).
    const field = sub === null && wide && this.around === "playfield" && this.fieldExtraCount > 0 && this.fieldExtraEntry !== null;
    if (field || (sub !== null && sub.extraCount !== undefined && sub.extraCount > 0 && sub.extraEntry !== undefined)) {
      const extra = field ? this.fieldExtraEntry! : sub!.extraEntry!;
      const extraCount = field ? this.fieldExtraCount : sub!.extraCount!;
      const bank = field ? vdp.vram : (sub!.extraTiles ?? vdp.vram);
      for (let e = 0; e < extraCount; e++) {
        const at = e << 2;
        const sy = extra[at + 1];
        const size = extra[at + 2];
        const cellsV = (size & 3) + 1;
        if (y < sy || y >= sy + cellsV * 8) continue;
        const attr = extra[at + 3] & 0xffff;
        const sx = extra[at];
        const spriteWidth = (((size >> 2) & 3) + 1) * 8;
        if (sx + left < this.spriteLo) this.spriteLo = sx + left;
        if (sx + left + spriteWidth > this.spriteHi) this.spriteHi = sx + left + spriteWidth;
        let row = y - sy;
        if (attr & 0x1000) row = cellsV * 8 - 1 - row;
        const flags = ((attr >> 8) & 0x80) | ((attr >> 9) & 0x30);
        const tile = attr & 0x7ff;
        const tiles = size & 0x100 && sub?.mapTiles ? sub.mapTiles : bank;
        const start = Math.max(0, from - sx - left);
        const stop = Math.min(spriteWidth, to - sx - left);
        for (let k = start; k < stop; k++) {
          const i = sx + k + left;
          if (world[i] & 0x0f) continue;
          const col = attr & 0x0800 ? spriteWidth - 1 - k : k;
          const t = (tile + (col >> 3) * cellsV + (row >> 3)) & 0x7ff;
          const byte = tiles[((t << 5) + ((row & 7) << 2) + ((col & 7) >> 1)) & 0xffff];
          const c = col & 1 ? byte & 0x0f : byte >> 4;
          if (c) world[i] = flags | c;
        }
      }
    }
  }
}

/** For the machine's `render` option: a renderer that can draw the wider picture. */
export const drawWide = (vdp: Vdp): Renderer => new WideRenderer(vdp);

/** The machine's renderer as a wide one, or null when it has none or a plain one. */
export function wideRenderer(machine: { readonly renderer: Renderer | null }): WideRenderer | null {
  return machine.renderer instanceof WideRenderer ? machine.renderer : null;
}
