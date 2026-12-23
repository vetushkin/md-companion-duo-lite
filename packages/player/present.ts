// Draws the game's picture on the page through WebGL, with the filter and screen effect chosen
// in the Display section. The choices, the placement arithmetic and the shader source are in
// filters.ts (plain logic, tested in Node); this file owns the WebGL context.
//
// The drawing surface is the size of the picture on the screen in real screen pixels (CSS size
// times devicePixelRatio), so the filters work at the resolution the player sees. WebGL2 is
// used where there is one, else WebGL1; when neither exists, or the context is lost, the player
// goes back to its plain 2D canvas (player.ts) and offers only what CSS can do.

import { UNIFORMS, fragmentSource, smoothSampling, strengthAmount, vertexSource } from "./filters.ts";
import { ChipComposer } from "./presentchip.ts";
import type { ChipMap } from "../wideview/chipmap.ts";

type GL = WebGLRenderingContext | WebGL2RenderingContext;

interface Program {
  program: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null>;
}

export class GlPresenter {
  readonly canvas: HTMLCanvasElement;
  readonly gl: GL;
  readonly gl2: boolean;
  /** True from a lost context until it is restored: the page must draw some other way meanwhile. */
  lost = false;
  filter = "sharp";
  effect = "none";
  strength = "light";
  /** Called when the context is lost or comes back. */
  onChange: (() => void) | null = null;
  /** Called with a line for the page's log (shader errors, context loss). */
  onLog: ((line: string) => void) | null = null;

  /** Programs by filter and effect; null for one that did not compile, so it is not tried again every frame. */
  private programs = new Map<string, Program | null>();
  private texture: WebGLTexture | null = null;
  private quad: WebGLBuffer | null = null;
  private texWidth = 0;
  private texHeight = 0;
  private sampling = -1;
  /** A byte view of the renderer's pixels, made again only when the renderer replaces its buffer, so uploading allocates nothing. */
  private bytes: Uint8Array | null = null;
  private hasPicture = false;
  // The map's surroundings drawn by a shader (presentchip.ts). All unused unless `uploadChip` is called.
  /** The shader pass, made the first time `chipReady` is asked. */
  chip: ChipComposer | null = null;
  private chipTried = false;
  /** True when the picture to draw is the composed one, not the uploaded one. */
  private chipSource = false;
  /** True when the texture holds the renderer's buffer as of the last frame whose map the GPU drew, so only what changed need be sent. */
  private chipSynced = false;
  /** The texture `sampling` was set on. */
  private sampled: WebGLTexture | null = null;
  /** For measuring (?glfinish=1): wait for the GPU after each draw, so that the time taken is the real one. */
  finishEachDraw = false;
  private readonly onePixel = new Uint8Array(4);

  private constructor(canvas: HTMLCanvasElement, gl: GL, gl2: boolean) {
    this.canvas = canvas;
    this.gl = gl;
    this.gl2 = gl2;
    canvas.addEventListener("webglcontextlost", (e) => {
      e.preventDefault(); // says that we want it back
      this.lost = true;
      this.programs.clear();
      this.texture = null;
      this.quad = null;
      this.texWidth = this.texHeight = 0;
      this.sampling = -1;
      this.hasPicture = false;
      this.chip = null;
      this.chipTried = false;
      this.chipSource = false;
      this.chipSynced = false;
      this.sampled = null;
      this.log("WebGL context lost: drawing with the plain canvas until it comes back");
      if (this.onChange) this.onChange();
    });
    canvas.addEventListener("webglcontextrestored", () => {
      this.lost = false;
      this.setUp();
      this.log("WebGL context restored");
      if (this.onChange) this.onChange();
    });
    this.setUp();
  }

  /** A presenter on this canvas, or null when the browser has no WebGL (or `allowGl2` is false and it has no WebGL1). */
  static create(canvas: HTMLCanvasElement, allowGl2 = true): GlPresenter | null {
    // No alpha (the picture is opaque, and the page behind must not show through), no
    // antialiasing or depth: there is one rectangle to draw.
    const options: WebGLContextAttributes = {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
    };
    const gl2 = allowGl2 ? (canvas.getContext("webgl2", options) as WebGL2RenderingContext | null) : null;
    if (gl2) return new GlPresenter(canvas, gl2, true);
    const gl1 = canvas.getContext("webgl", options) as WebGLRenderingContext | null;
    return gl1 ? new GlPresenter(canvas, gl1, false) : null;
  }

  /** "WebGL2" or "WebGL1", for the log and the frame-rate line. */
  get kind(): string {
    return this.gl2 ? "WebGL2" : "WebGL1";
  }

  private log(line: string): void {
    if (this.onLog) this.onLog(line);
  }

  private setUp(): void {
    const gl = this.gl;
    gl.disable(gl.DITHER); // so that the game's colours reach the screen unchanged
    this.quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    this.texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    // The chip compositor can sample this texture before the first normal draw.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
  }

  private compile(type: number, source: string): WebGLShader | null {
    const gl = this.gl;
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) {
      this.log(`shader did not compile: ${gl.getShaderInfoLog(shader)}`);
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

  /** The program for the filter and effect in force, compiled the first time it is wanted. */
  private programFor(filter: string, effect: string): Program | null {
    const key = `${filter}/${effect}`;
    if (this.programs.has(key)) return this.programs.get(key)!;
    const gl = this.gl;
    const vs = this.compile(gl.VERTEX_SHADER, vertexSource(this.gl2));
    const fs = this.compile(gl.FRAGMENT_SHADER, fragmentSource(filter, effect, this.gl2));
    if (!vs || !fs) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.isContextLost()) this.programs.set(key, null);
      return null;
    }
    const program = gl.createProgram()!;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.bindAttribLocation(program, 0, "aPos");
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      this.log(`shader did not link: ${gl.getProgramInfoLog(program)}`);
      gl.deleteProgram(program);
      if (!gl.isContextLost()) this.programs.set(key, null);
      return null;
    }
    const uniforms: Record<string, WebGLUniformLocation | null> = {};
    for (const name of UNIFORMS) uniforms[name] = gl.getUniformLocation(program, name);
    const made = { program, uniforms };
    this.programs.set(key, made);
    return made;
  }

  /** Makes the drawing surface this many screen pixels. Changing it clears it: draw again afterwards. */
  resize(width: number, height: number): boolean {
    if (this.canvas.width === width && this.canvas.height === height) return false;
    this.canvas.width = width;
    this.canvas.height = height;
    return true;
  }

  /** Keeps `bytes` a byte view of the picture's buffer; true when it had to be made again (a new buffer or size). */
  private view(pixels: Uint32Array): boolean {
    const b = this.bytes;
    if (b && b.buffer === pixels.buffer && b.byteOffset === pixels.byteOffset && b.length === pixels.length * 4) return false;
    this.bytes = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.length * 4);
    return true;
  }

  /** Copies the game's picture into the texture. Allocates only when the picture's size or buffer changes. */
  upload(pixels: Uint32Array, width: number, height: number): void {
    if (this.lost) return;
    const gl = this.gl;
    this.view(pixels);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    if (width !== this.texWidth || height !== this.texHeight) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.bytes);
      this.texWidth = width;
      this.texHeight = height;
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, this.bytes);
    }
    this.hasPicture = true;
    this.chipSource = false;
    this.chipSynced = false;
  }

  /** Can this presenter draw a map's surroundings itself? (WebGL2, and the shader compiled.) */
  chipReady(): boolean {
    if (this.lost || !this.gl2) return false;
    if (!this.chipTried) {
      this.chipTried = true;
      const made = new ChipComposer(this.gl as WebGL2RenderingContext, (line) => this.log(line));
      this.chip = made.ok ? made : null;
    }
    return this.chip !== null;
  }

  /**
   * A frame whose map pixels the renderer left to the GPU: uploads only
   * what changed of the software picture (the rectangle of the console's own picture, and whole
   * rows where `chip.changed` says so), then has the shader compose the whole picture. Call
   * `chipReady` first. Returns the number of picture pixels uploaded.
   */
  uploadChip(
    pixels: Uint32Array,
    width: number,
    height: number,
    chip: ChipMap,
    left: number,
    top: number,
    midWidth: number,
    midHeight: number,
  ): number {
    if (this.lost || !this.chip) return 0;
    const gl = this.gl as WebGL2RenderingContext;
    const replaced = this.view(pixels);
    const bytes = this.bytes!;
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    let sent = 0;
    if (width !== this.texWidth || height !== this.texHeight) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
      this.texWidth = width;
      this.texHeight = height;
      sent = width * height;
    } else if (replaced || !this.chipSynced || chip.all || chip.changed.length !== height) {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
      sent = width * height;
    } else {
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, width);
      const part = (x: number, y: number, w: number, h: number): void => {
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, x);
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, y);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
        sent += w * h;
      };
      const changed = chip.changed;
      const bandEnd = top + midHeight;
      let band = false;
      for (let r = top; r < bandEnd && !band; r++) band = changed[r] !== 0;
      if (band) part(0, top, width, midHeight);
      else part(left, top, midWidth, midHeight);
      for (let r = 0; r < height; r++) {
        if (r === top) r = bandEnd;
        if (r >= height || changed[r] === 0) continue;
        let end = r + 1;
        while (end < height && end !== top && changed[end] !== 0) end++;
        part(0, r, width, end - r);
        r = end - 1;
      }
      gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
      gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    }
    chip.sent();
    this.chipSynced = true;
    this.chip.uploads.overPixels += sent;
    this.chip.sent.overPixels = sent;
    this.chip.compose(this.texture!, this.quad!, chip, width, height);
    this.chipSource = true;
    this.hasPicture = true;
    return sent;
  }

  /** Draws the uploaded picture over the whole surface with the filter and effect in force. */
  draw(): void {
    if (this.lost || !this.hasPicture) return;
    const gl = this.gl;
    const made = this.programFor(this.filter, this.effect) ?? this.programFor("sharp", "none");
    if (!made) return;
    const source = this.chipSource && this.chip ? this.chip.texture : this.texture;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, source);
    const smooth = smoothSampling(this.filter) ? 1 : 0;
    if (smooth !== this.sampling || source !== this.sampled) {
      this.sampled = source;
      const mode = smooth ? gl.LINEAR : gl.NEAREST;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mode);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, mode);
      this.sampling = smooth;
    }
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.useProgram(made.program);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(made.uniforms.uTex, 0);
    gl.uniform2f(made.uniforms.uSrc, this.texWidth, this.texHeight);
    gl.uniform2f(made.uniforms.uOut, this.canvas.width, this.canvas.height);
    gl.uniform1f(made.uniforms.uStrength, strengthAmount(this.strength));
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    if (this.finishEachDraw) this.finish();
  }

  /** Waits until everything drawn so far is really drawn (reads one pixel back). For measuring only. */
  finish(): void {
    if (!this.lost) this.gl.readPixels(0, 0, 1, 1, this.gl.RGBA, this.gl.UNSIGNED_BYTE, this.onePixel);
  }

  /** For checks from the console: the surface's pixels right after drawing, top row first (RGBA). */
  readBack(): Uint8Array {
    const gl = this.gl;
    this.draw();
    const w = this.canvas.width;
    const h = this.canvas.height;
    const raw = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, raw);
    // WebGL reads bottom row first; turn it round.
    const out = new Uint8Array(raw.length);
    for (let y = 0; y < h; y++) out.set(raw.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
    return out;
  }

  /** For measuring: upload and draw `frames` times, waiting for the GPU each time; milliseconds per frame. */
  bench(pixels: Uint32Array, width: number, height: number, frames: number): number {
    const gl = this.gl;
    const one = new Uint8Array(4);
    const start = performance.now();
    for (let i = 0; i < frames; i++) {
      this.upload(pixels, width, height);
      this.draw();
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one); // waits until the frame is drawn
    }
    return (performance.now() - start) / frames;
  }
}
