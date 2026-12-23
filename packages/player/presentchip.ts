// On by default (setting `gpu`; ?gpu=0 turns it off for a check).
//
// Draws a "map" wide view's surroundings on the GPU: the software renderer leaves the
// pixels the map would fill at 0 (wideview/chipmap.ts), and a fragment shader works them out
// from three small textures sent only when they change: video memory (the tile patterns, then the
// map's own bank where it has one), the map's cells round the camera, and the colours. The result
// is a texture of the picture's own size, which the presenter then shows with its filters exactly
// as it shows an uploaded picture.
// WebGL2 only (whole-number textures and texelFetch).

import type { ChipMap } from "../wideview/chipmap.ts";

const VERTEX = `#version 300 es
in vec2 aPos;
void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

// One pixel of the picture. `p` counts from the picture's top-left (the target's row 0 is the
// picture's top row). The order is WideRenderer.mapSpan's: a cover first; then a map layer with its
// priority bit where it is opaque (A before B); then a sprite without priority; then A, B, the
// backdrop. A sprite with priority, and everything the renderer drew itself, has alpha 255.
const FRAGMENT = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
uniform sampler2D uOver;
uniform usampler2D uTiles;
uniform usampler2D uCells;
uniform sampler2D uColours;
uniform ivec2 uOrigin[3];
uniform ivec2 uFirst[3];
uniform int uBackdrop;
out vec4 outColor;

// The colour number (0-15) of a layer's pixel at world position w, and its entry.
uint pixel(uint entry, ivec2 w, uint bank) {
  int fx = w.x & 7;
  int fy = w.y & 7;
  if ((entry & 0x0800u) != 0u) fx = 7 - fx;
  if ((entry & 0x1000u) != 0u) fy = 7 - fy;
  int at = int(bank) * 65536 + int(entry & 0x7ffu) * 32 + fy * 4 + (fx >> 1);
  uint b = texelFetch(uTiles, ivec2(at & 255, at >> 8), 0).r;
  return (fx & 1) != 0 ? (b & 15u) : (b >> 4);
}

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 over = texelFetch(uOver, p, 0);
  if (over.a > 0.75) {
    outColor = over;
    return;
  }
  ivec2 wc = p + uOrigin[2];
  uint hide = texelFetch(uCells, (wc >> 3) - uFirst[2], 0).b;
  if (hide != 0u) {
    outColor = texelFetch(uColours, ivec2(64 + int(hide), 0), 0);
    return;
  }
  ivec2 wa = p + uOrigin[0];
  ivec2 wb = p + uOrigin[1];
  uvec4 ka = texelFetch(uCells, (wa >> 3) - uFirst[0], 0);
  uvec4 kb = texelFetch(uCells, (wb >> 3) - uFirst[1], 0);
  uint ea = ka.r;
  uint eb = kb.g;
  uint ca = pixel(ea, wa, ka.a & 1u);
  uint cb = pixel(eb, wb, (kb.a >> 1) & 1u);
  int index;
  if (ca != 0u && (ea & 0x8000u) != 0u) index = int(((ea >> 9) & 0x30u) | ca);
  else if (cb != 0u && (eb & 0x8000u) != 0u) index = int(((eb >> 9) & 0x30u) | cb);
  else if (over.a > 0.25) {
    outColor = vec4(over.rgb, 1.0);
    return;
  }
  else if (ca != 0u) index = int(((ea >> 9) & 0x30u) | ca);
  else if (cb != 0u) index = int(((eb >> 9) & 0x30u) | cb);
  else index = uBackdrop;
  outColor = texelFetch(uColours, ivec2(index, 0), 0);
}
`;

/** What the last `compose` sent, for measurements. */
export interface ChipSent {
  /** Pixels of the software picture uploaded. */
  overPixels: number;
  tiles: boolean;
  cells: boolean;
  colours: boolean;
  tileBytes: number;
}

export class ChipComposer {
  /** The composed picture, of the size last composed. */
  texture: WebGLTexture | null = null;
  width = 0;
  height = 0;
  /** False when the shader could not be made here: the page must not ask the renderer for frames drawn that way. */
  ok = false;
  readonly sent: ChipSent = { overPixels: 0, tiles: false, cells: false, colours: false, tileBytes: 0 };
  /** Totals since the page started, for the test report. */
  frames = 0;
  uploads = { tiles: 0, cells: 0, colours: 0, overPixels: 0 };

  private readonly gl: WebGL2RenderingContext;
  private program: WebGLProgram | null = null;
  private readonly uniforms: Record<string, WebGLUniformLocation | null> = {};
  private target: WebGLFramebuffer | null = null;
  private tiles: WebGLTexture | null = null;
  private cells: WebGLTexture | null = null;
  private colours: WebGLTexture | null = null;
  private tilesVersion = -1;
  private bankVersion = -1;
  private cellsVersion = -1;
  private coloursVersion = -1;
  private cellsWide = 0;
  private cellsHigh = 0;
  private from: ChipMap | null = null;
  private colourBytes: Uint8Array | null = null;

  constructor(gl: WebGL2RenderingContext, log: (line: string) => void) {
    this.gl = gl;
    const compile = (type: number, source: string): WebGLShader | null => {
      const shader = gl.createShader(type);
      if (!shader) return null;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        log(`chip map shader did not compile: ${gl.getShaderInfoLog(shader)}`);
        return null;
      }
      return shader;
    };
    const vs = compile(gl.VERTEX_SHADER, VERTEX);
    const fs = compile(gl.FRAGMENT_SHADER, FRAGMENT);
    if (!vs || !fs) return;
    const program = gl.createProgram()!;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.bindAttribLocation(program, 0, "aPos");
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      log(`chip map shader did not link: ${gl.getProgramInfoLog(program)}`);
      return;
    }
    this.program = program;
    for (const name of ["uOver", "uTiles", "uCells", "uColours", "uOrigin", "uFirst", "uBackdrop"])
      this.uniforms[name] = gl.getUniformLocation(program, name);
    const whole = (): WebGLTexture => {
      const t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    };
    this.tiles = whole();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8UI, 256, 512, 0, gl.RED_INTEGER, gl.UNSIGNED_BYTE, null);
    this.cells = whole();
    this.colours = whole();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 320, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    this.texture = whole();
    this.target = gl.createFramebuffer();
    this.ok = true;
  }

  /**
   * Sends what changed and draws the whole picture into `texture`. `over` is the presenter's own
   * texture of the software picture, already holding what `chip.changed` and the rectangle of the
   * console's picture say changed (the presenter uploads that part). `quad` is its rectangle.
   */
  compose(over: WebGLTexture, quad: WebGLBuffer, chip: ChipMap, width: number, height: number): void {
    const gl = this.gl;
    const sent = this.sent;
    sent.tiles = sent.cells = sent.colours = false;
    sent.tileBytes = 0;
    if (this.from !== chip) {
      this.from = chip;
      this.tilesVersion = this.bankVersion = this.cellsVersion = this.coloursVersion = -1;
    }
    if (width !== this.width || height !== this.height) {
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.target);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.texture, 0);
      this.width = width;
      this.height = height;
    }
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.tiles);
    if (chip.tilesVersion !== this.tilesVersion) {
      this.uploadTileRows(chip, 0, this.tilesVersion);
      this.tilesVersion = chip.tilesVersion;
      sent.tiles = true;
      this.uploads.tiles++;
    }
    if (chip.bankVersion !== this.bankVersion) {
      this.uploadTileRows(chip, 1, this.bankVersion);
      this.bankVersion = chip.bankVersion;
    }
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.cells);
    if (chip.cellsVersion !== this.cellsVersion || chip.cellsWide !== this.cellsWide || chip.cellsHigh !== this.cellsHigh) {
      if (chip.cellsWide !== this.cellsWide || chip.cellsHigh !== this.cellsHigh) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16UI, chip.cellsWide, chip.cellsHigh, 0, gl.RGBA_INTEGER, gl.UNSIGNED_SHORT, chip.cells);
        this.cellsWide = chip.cellsWide;
        this.cellsHigh = chip.cellsHigh;
      } else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, chip.cellsWide, chip.cellsHigh, gl.RGBA_INTEGER, gl.UNSIGNED_SHORT, chip.cells);
      this.cellsVersion = chip.cellsVersion;
      sent.cells = true;
      this.uploads.cells++;
    }
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.colours);
    if (chip.coloursVersion !== this.coloursVersion) {
      if (!this.colourBytes || this.colourBytes.buffer !== chip.colours.buffer)
        this.colourBytes = new Uint8Array(chip.colours.buffer, chip.colours.byteOffset, chip.colours.length * 4);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 320, 1, gl.RGBA, gl.UNSIGNED_BYTE, this.colourBytes);
      this.coloursVersion = chip.coloursVersion;
      sent.colours = true;
      this.uploads.colours++;
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, over);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.target);
    gl.viewport(0, 0, width, height);
    gl.useProgram(this.program);
    const u = this.uniforms;
    gl.uniform1i(u.uOver, 0);
    gl.uniform1i(u.uTiles, 1);
    gl.uniform1i(u.uCells, 2);
    gl.uniform1i(u.uColours, 3);
    gl.uniform2iv(u.uOrigin, chip.origin);
    gl.uniform2iv(u.uFirst, chip.first);
    gl.uniform1i(u.uBackdrop, chip.backdrop);
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.frames++;
  }

  private uploadTileRows(chip: ChipMap, bank: number, version: number): void {
    const [lo, hi] = chip.tileUploadRows(bank, version);
    if (hi <= lo) return;
    const start = bank * 256 + lo;
    const rows = hi - lo;
    const bytes = chip.tiles.subarray(start * 256, (start + rows) * 256);
    this.gl.texSubImage2D(this.gl.TEXTURE_2D, 0, 0, start, 256, rows, this.gl.RED_INTEGER, this.gl.UNSIGNED_BYTE, bytes);
    this.sent.tileBytes += bytes.byteLength;
  }

  /** For checks: the composed picture's pixels, top row first (R, G, B, A). */
  read(): Uint8Array<ArrayBuffer> {
    const gl = this.gl;
    const out = new Uint8Array(this.width * this.height * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.target);
    gl.readPixels(0, 0, this.width, this.height, gl.RGBA, gl.UNSIGNED_BYTE, out);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return out;
  }
}
