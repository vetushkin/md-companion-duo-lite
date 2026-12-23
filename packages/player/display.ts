// How the picture reaches the screen: through WebGL (present.ts), which can filter it at the
// screen's own resolution, or the plain 2D canvas stretched by CSS. It sizes the picture the
// runtime is asked for (wantView), places it on the page (fit), draws each frame (showFrame) and
// the picture aid over it, and follows the page's size.

import type { GameModule, WideViewRules } from "../machine/src/game.ts";
import { SCREEN_HEIGHT, SCREEN_WIDTH } from "../machine/src/render.ts";
import { ChipMap } from "../wideview/chipmap.ts";
import { wideRenderer } from "../wideview/render.ts";
import { aidPlacement } from "./aid.ts";
import {
  autoZoom,
  effectiveEffect,
  effectiveFilter,
  largestZoom,
  pixelAspect,
  placePicture,
  viewSize,
  WorldZoom,
  ZoomAdvisor,
} from "./filters.ts";
import type { PresentMode } from "./filters.ts";
import { GlPresenter } from "./present.ts";
import { RENDER_SAMPLE_EVERY, reportBridge } from "./report.ts";
import type { TestReport } from "./report.ts";
import type { PlayerState } from "./state.ts";
import { houseSettingOn } from "./tweaks.ts";

/** The biggest picture asked of the runtime, in game pixels. */
const MAX_VIEW_WIDTH = 1920;
const MAX_VIEW_HEIGHT = 1080;

export interface DisplayParts {
  game: GameModule;
  state: PlayerState;
  settings: Record<string, string>;
  /** The stage's part with this data-id. */
  part: (id: string) => HTMLElement;
  /** The plain 2D canvas the renderer's picture is put on. */
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  stage: HTMLElement;
  query: URLSearchParams;
  log: (text: string) => void;
  report: TestReport;
  /** Places the touch buttons around the picture once it has moved. */
  placeTouch: () => void;
  menuOpen: () => boolean;
  renderMenu: () => void;
}

export function playerDisplay({
  game,
  state,
  settings,
  part,
  canvas,
  ctx,
  stage,
  query,
  log,
  report,
  placeTouch,
  menuOpen,
  renderMenu,
}: DisplayParts) {
  // How the picture reaches the screen (present.ts): through WebGL, which can filter it at the
  // screen's own resolution, or the plain 2D canvas stretched by CSS, which is what is left when
  // the browser has no WebGL or loses its context. Both canvases are in the stage; one shows.
  // ?present=2d or ?present=webgl1 forces the others, for checks.
  const glCanvas = part("gl") as HTMLCanvasElement;
  const aidCanvas = part("aid") as HTMLCanvasElement;
  const presentWanted = query.get("present");
  const present = presentWanted === "2d" ? null : GlPresenter.create(glCanvas, presentWanted !== "webgl1");
  const presentMode = (): PresentMode => (present && !present.lost ? "gl" : "css");
  /** The canvas showing now: the one that takes the focus and the clicks. */
  const surface = () => (presentMode() === "gl" ? glCanvas : canvas);
  const focusPicture = () => surface().focus();
  log(`picture drawn with ${present ? present.kind : "the plain 2D canvas (no WebGL)"}`);
  // What the renderer leaves for the graphics chip in a "map" wide view (Advanced > Wide view
  // on GPU; wideview/chipmap.ts, presentchip.ts).
  const chipMap = new ChipMap();
  /** May the next frame's map pixels be left to the GPU? Only through WebGL2, and never for a picture wanted as pixels. */
  const chipWanted = (): boolean => settings.gpu === "on" && !!present && !present.lost && present.chipReady();
  /** True when the picture the renderer last made has map pixels left for the GPU. */
  const chipFrame = (): boolean =>
    !!state.machine && wideRenderer(state.machine)?.chip === chipMap && chipMap.active && wideRenderer(state.machine)!.mapDrawn;
  /** Drawing with the GPU waited for (ms and frames): [0] frames whose map the GPU drew, [1] the others. Only counted while the setting is on. */
  const waitedMs = [0, 0];
  const waitedFrames = [0, 0];
  const chipLine = (): string =>
    settings.gpu !== "on"
      ? "off"
      : !present
        ? "on, but not used: no WebGL"
        : !present.gl2
          ? "on, but not used: needs WebGL2"
          : present.lost
            ? "on, but not used: the WebGL context is lost"
            : present.chipReady()
              ? "on"
              : "on, but not used: the shader was refused (see the log)";
  if (present && query.get("glfinish") === "1") present.finishEachDraw = true; // for measuring: each draw waits for the GPU
  {
    const bridge = reportBridge();
    let version = "PC page (no app version)";
    try {
      if (bridge && typeof bridge.appVersion === "function") version = `Android app ${bridge.appVersion()}`;
    } catch {
      /* an older app: no version to give */
    }
    report.set("App", version);
    report.set("Game", game.title);
    report.set("Browser", navigator.userAgent);
    report.set(
      "Screen",
      `${screen.width} x ${screen.height} CSS pixels, devicePixelRatio ${devicePixelRatio}, window ${innerWidth} x ${innerHeight}`,
    );
    // Is this a handheld: the page's mark, what the pointer says (a Deck's trackpads count as a
    // mouse), and the PC program's word on Steam's SteamDeck variable.
    const desk = (globalThis as { desktop?: { steamDeck?: unknown } }).desktop;
    const steamDeck = !desk ? "not known (not the PC program)" : typeof desk.steamDeck === "string" ? desk.steamDeck : "not set";
    const media = (q: string) => (matchMedia(q).matches ? "yes" : "no");
    report.set(
      "Handheld",
      `marked ${document.documentElement.dataset.defaults === "handheld" ? "yes" : "no"}, fine pointer ${media("(any-pointer: fine)")}, coarse pointer ${media("(any-pointer: coarse)")}, hover ${media("(any-hover: hover)")}, touch points ${navigator.maxTouchPoints}, SteamDeck variable ${steamDeck}`,
    );
    let second = "not known (not in the Android app)";
    try {
      if (bridge && typeof bridge.secondScreenStatus === "function") second = String(bridge.secondScreenStatus() || "no status");
    } catch {
      /* the app could not say */
    }
    report.set("Second screen", second);
    let renderer = "";
    if (present) {
      try {
        const info = present.gl.getExtension("WEBGL_debug_renderer_info");
        renderer = info
          ? String(present.gl.getParameter(info.UNMASKED_RENDERER_WEBGL))
          : String(present.gl.getParameter(present.gl.RENDERER));
      } catch {
        /* not given */
      }
    }
    report.set(
      "WebGL",
      present
        ? `${present.kind}${renderer ? `, ${renderer}` : ""}${presentWanted ? ` (forced by ?present=${presentWanted})` : ""}`
        : `none: the plain 2D canvas${presentWanted === "2d" ? " (forced by ?present=2d)" : ""}`,
    );
    report.set("Presenter fell back to 2D", present ? "no" : "yes");
    report.set("Map drawn by the graphics chip", chipLine());
  }
  /** The space the picture has, in real screen pixels (zoom is counted in those, not CSS pixels). */
  const stageDevice = () => {
    const dpr = window.devicePixelRatio || 1;
    return { width: Math.round(stage.clientWidth * dpr), height: Math.round(stage.clientHeight * dpr) };
  };
  /** Width of the console's own picture now: 320, or 256 in the VDP's narrower mode. */
  const consoleWidth = () => (state.machine && state.machine.renderer ? state.machine.renderer.width : SCREEN_WIDTH);
  /** Rows in the console's own picture now: 224, or 240 when a PAL game has asked for the taller picture. */
  const consoleHeight = () => (state.machine && state.machine.renderer ? state.machine.renderer.pictureHeight : SCREEN_HEIGHT);
  /** The zoom the bigger picture was last sized for (screen pixels per row of game pixels), or 0. */
  let fillZoom = 0;
  /** The zoom the page's layout asks for in place of Auto (layouts.ts: the column a third wide), or 0. */
  let layoutZoom = 0;
  /** In Fill, the largest zoom at which the console's own picture still fits the space (filters.ts, largestZoom), or 0. */
  let fillMostZoom = 0;
  /** Offers a bigger zoom when Fill at this one runs below full speed (filters.ts, ZoomAdvisor). */
  const zoomAdvisor = new ZoomAdvisor();
  /** Automatic zoom on the world map (filters.ts, WorldZoom), for games that expose `onWorldMap`. */
  const worldZoom = new WorldZoom();
  const hasWorldMap = (v: WideViewRules | null): v is WideViewRules & { onWorldMap: boolean } =>
    !!v && typeof (v as { onWorldMap?: unknown }).onWorldMap === "boolean";
  const effectiveZoom = () => (worldZoom.active ? Number(settings.worldZoomLevel) : Number(settings.zoom));
  const syncWorldZoom = (immediate = false): boolean => {
    const v = state.wideView;
    const can = hasWorldMap(v);
    return worldZoom.step(can && v.onWorldMap, can && settings.worldZoom === "on", immediate);
  };

  /** Tells the runtime how big a picture we would like; what it can fill of it depends on the scene. */
  function wantView(): void {
    if (state.machine && state.machine.renderer) state.machine.renderer.spriteLimit = settings.sprites !== "all";
    if (!state.wideView) return;
    const least = consoleWidth();
    const rows = consoleHeight();
    let width = least;
    // Original view stays the height the wide view already measures its margins from. Fill and a
    // fixed size are counted from the picture's real height, so a 240-line picture is not sized
    // as 224.
    let height = rows;
    fillZoom = 0;
    fillMostZoom = 0;
    const fixed = /^(\d+)x(\d+)$/.exec(settings.view);
    if (fixed) {
      width = Number(fixed[1]);
      height = Number(fixed[2]);
    } else if (settings.view === "fill") {
      // As many game pixels as fill the space at that many screen pixels a row, each as wide as
      // the pixel shape makes it (filters.ts, autoZoom).
      const space = stageDevice();
      const aspect = pixelAspect(settings.shape, least);
      fillMostZoom = largestZoom(space.width, space.height, least, rows, aspect);
      fillZoom = effectiveZoom() || Math.min(layoutZoom, fillMostZoom) || autoZoom(space.width, space.height, least, rows, aspect);
      const size = viewSize(space.width, space.height, fillZoom, aspect);
      width = size.width;
      height = size.height;
    } else height = SCREEN_HEIGHT;
    state.wideView.viewWidth = Math.min(MAX_VIEW_WIDTH, Math.max(least, width));
    // Original view: margins stay as they were (the renderer itself adds a 240-line picture's
    // extra rows). Fill and a fixed size are at least as tall as the picture.
    const floor = settings.view === "original" ? SCREEN_HEIGHT : rows;
    state.wideView.viewHeight = Math.min(MAX_VIEW_HEIGHT, Math.max(floor, height));
    // A zoom too big for the screen shows only the middle of the picture (the stage centres it and
    // cuts the rest): the renderer keeps the status displays it moves inside what is shown.
    const renderer = state.machine ? wideRenderer(state.machine) : null;
    if (renderer) {
      const shown = settings.view === "fill" ? fillZoom : settings.view === "original" ? effectiveZoom() : 0;
      const space = stageDevice();
      renderer.seenWidth = shown > 0 ? space.width / (shown * pixelAspect(settings.shape, least)) : Infinity;
      renderer.seenHeight = shown > 0 ? space.height / shown : Infinity;
    }
    state.wideView.panelsAtEdges = settings.panels !== "middle";
    if (state.wideView.showUnexplored !== undefined) state.wideView.showUnexplored = settings.unexplored === "on";
    if (state.wideView.panelAtRight !== undefined) state.wideView.panelAtRight = settings.panelright === "on";
    if (state.wideView.aid) state.wideView.aidOn = houseSettingOn(settings, state.wideView.aid.id);
  }

  /** Makes the canvas the size of the picture the runtime is producing now. */
  function syncCanvas(): void {
    if (!state.machine) return;
    const renderer = state.machine.renderer!;
    if (
      state.image &&
      canvas.width === renderer.outWidth &&
      canvas.height === renderer.outHeight &&
      state.image.data.buffer === renderer.pixels.buffer &&
      state.image.data.byteOffset === renderer.pixels.byteOffset
    )
      return;
    canvas.width = renderer.outWidth;
    canvas.height = renderer.outHeight;
    state.image = new ImageData(
      new Uint8ClampedArray(renderer.pixels.buffer, renderer.pixels.byteOffset, renderer.pixels.byteLength),
      renderer.outWidth,
      renderer.outHeight,
    );
    wantView(); // the console's picture may have changed width, and the bigger picture is counted from it
    fit();
  }
  /**
   * Sizes the picture on the page: the chosen zoom for the original view, else as big as fits
   * (Fit) or the largest whole number of screen pixels (Whole pixels); see placePicture. The
   * WebGL surface is also given that size in real screen pixels, and drawn again, because
   * resizing it clears it and the game may be paused.
   */
  let placed = { cssWidth: 320, cssHeight: 224, deviceWidth: 320, deviceHeight: 224, exact: true };
  /**
   * The zoom the picture is shown at, in screen pixels per row of game pixels: the one chosen for
   * the Original view, or the one a bigger picture was sized for (so that it is shown at exactly
   * that, not stretched by a hair where the screen is not a multiple of it). 0 when the picture
   * is simply made to fit: every picture of the console's own size outside the Original view.
   */
  const chosenZoom = () => {
    if (settings.view === "original") return effectiveZoom();
    return canvas.height > consoleHeight() || canvas.width > consoleWidth() ? fillZoom : 0;
  };
  function fit(): void {
    placed = placePicture({
      stageWidth: stage.clientWidth,
      stageHeight: stage.clientHeight,
      srcWidth: canvas.width,
      srcHeight: canvas.height,
      dpr: window.devicePixelRatio || 1,
      scaling: settings.scaling,
      chosenZoom: chosenZoom(),
      // How wide a game pixel is shown, for its height: the console's two modes differ (filters.ts).
      pixelAspect: pixelAspect(settings.shape, state.machine && state.machine.renderer ? state.machine.renderer.width : SCREEN_WIDTH),
    });
    const shown = surface();
    shown.style.width = `${placed.cssWidth}px`;
    shown.style.height = `${placed.cssHeight}px`;
    if (presentMode() === "gl") {
      const size = deviceSize();
      present!.resize(size.width, size.height);
      redraw();
    }
    drawAid();
    placeTouch();
  }
  /** What the browser last said the surface's box covers in screen pixels, and for which CSS size. */
  let observed = { css: "", width: 0, height: 0 };
  /**
   * The drawing surface's size in screen pixels: as computed, or as the browser measured the box
   * (which also knows how the box was rounded to the screen's pixels), if it measured this size.
   * Whole pixels keeps its exact multiple.
   */
  function deviceSize(): { width: number; height: number } {
    const whole = placed.exact; // Whole pixels, a zoom, or a Fit that came out whole: the computed size is the exact multiple
    const near = Math.abs(observed.width - placed.deviceWidth) <= 2 && Math.abs(observed.height - placed.deviceHeight) <= 2;
    if (!whole && near && observed.css === `${placed.cssWidth}x${placed.cssHeight}`)
      return { width: observed.width, height: observed.height };
    return { width: placed.deviceWidth, height: placed.deviceHeight };
  }
  /** Draws the current picture again without running the game (after a resize or a change of filter). */
  function redraw(): void {
    if (!state.machine || !state.image) return;
    if (presentMode() === "gl") {
      const r = state.machine.renderer!;
      // the picture last shown: the renderer's own buffer, unless a hidden console-sized frame replaced it
      if (
        state.image.data.buffer === r.pixels.buffer &&
        state.image.data.byteOffset === r.pixels.byteOffset &&
        state.image.data.byteLength === r.pixels.byteLength
      ) {
        if (chipFrame()) present!.uploadChip(r.pixels, r.outWidth, r.outHeight, chipMap, r.left, r.top, r.width, r.pictureHeight);
        else present!.upload(r.pixels, state.image.width, state.image.height);
      }
      present!.draw();
    } else ctx.putImageData(state.image, 0, 0);
  }
  /** Draws the picture aid on its own canvas, over the game, or hides it. Never touches the game's pixels. */
  function drawAid(): void {
    const rules = state.wideView;
    if (!rules || !rules.aid || rules.aidOn !== true || !rules.pointer) {
      aidCanvas.hidden = true;
      return;
    }
    const targets = rules.pointer();
    if (targets.length === 0) {
      aidCanvas.hidden = true;
      return;
    }
    const shown = surface();
    aidCanvas.width = canvas.width;
    aidCanvas.height = canvas.height;
    aidCanvas.style.width = shown.style.width;
    aidCanvas.style.height = shown.style.height;
    aidCanvas.style.left = `${shown.offsetLeft}px`;
    aidCanvas.style.top = `${shown.offsetTop}px`;
    aidCanvas.hidden = false;
    const layer = aidCanvas.getContext("2d");
    if (!layer) return;
    layer.clearRect(0, 0, aidCanvas.width, aidCanvas.height);
    for (const mark of aidPlacement(aidCanvas.width, aidCanvas.height, targets)) {
      const target = targets.find((one) => one.kind === mark.kind);
      if (!target) continue;
      const dx = target.x - mark.x;
      const dy = target.y - mark.y;
      const len = Math.hypot(dx, dy) || 1;
      const ux = mark.inside ? 0 : dx / len;
      const uy = mark.inside ? -1 : dy / len;
      layer.save();
      layer.translate(mark.x, mark.y);
      layer.fillStyle = mark.kind === "exit" ? "#ffe14a" : "#5ce1ff";
      layer.strokeStyle = "#000";
      layer.lineWidth = 1;
      layer.beginPath();
      if (mark.inside) {
        layer.moveTo(0, -4);
        layer.lineTo(4, 0);
        layer.lineTo(0, 4);
        layer.lineTo(-4, 0);
      } else {
        layer.moveTo(ux * 6, uy * 6);
        layer.lineTo(-uy * 3 - ux * 3, ux * 3 - uy * 3);
        layer.lineTo(uy * 3 - ux * 3, -ux * 3 - uy * 3);
      }
      layer.closePath();
      layer.fill();
      layer.stroke();
      layer.restore();
    }
  }

  /** Shows the frame the game has just drawn. */
  function showFrame(): void {
    if (presentMode() === "gl") {
      const r = state.machine!.renderer!;
      const byChip = chipFrame();
      // While the setting is on, one frame in RENDER_SAMPLE_EVERY is waited for, so the report can say
      // what drawing really costs the GPU.
      const waited = settings.gpu === "on" && state.machine!.frame % RENDER_SAMPLE_EVERY === 0;
      const t = waited ? performance.now() : 0;
      if (byChip) present!.uploadChip(r.pixels, r.outWidth, r.outHeight, chipMap, r.left, r.top, r.width, r.pictureHeight);
      else present!.upload(r.pixels, r.outWidth, r.outHeight);
      present!.draw();
      if (waited) {
        present!.finish();
        const k = byChip ? 0 : 1;
        waitedMs[k] += performance.now() - t;
        waitedFrames[k]++;
      }
    } else ctx.putImageData(state.image!, 0, 0);
    drawAid();
  }
  /** Puts the Filter, Screen effect and Strength settings into effect, on whichever canvas shows. */
  function applyPicture(): void {
    const mode = presentMode();
    if (present) {
      present.filter = effectiveFilter(settings.filter, "gl");
      present.effect = effectiveEffect(settings.effect, "gl");
      present.strength = settings.strength;
    }
    // Without WebGL, CSS can only choose between nearest neighbour and the browser's smoothing.
    canvas.style.imageRendering = mode === "css" && effectiveFilter(settings.filter, "css") === "bilinear" ? "auto" : "";
    const gl = mode === "gl";
    if (glCanvas.hidden === gl || canvas.hidden !== gl) {
      const hadFocus = document.activeElement === canvas || document.activeElement === glCanvas;
      glCanvas.hidden = !gl;
      canvas.hidden = gl;
      if (hadFocus) focusPicture();
    }
    fit();
    if (!gl) redraw();
  }
  if (present) {
    present.onLog = log;
    // Context lost: the plain canvas takes over at once (and the menu offers only what it can do);
    // restored: WebGL again.
    present.onChange = () => {
      report.event(present.lost ? "WebGL context lost" : "WebGL context restored");
      report.set("Presenter fell back to 2D", present.lost ? "yes, the WebGL context was lost (see events)" : "no");
      applyPicture();
      if (menuOpen()) renderMenu();
    };
  }
  // The surface must match the screen pixels its box covers exactly, or the browser stretches it
  // once more. Where the browser reports that size, it is used (Fit only: Whole pixels sets an
  // exact multiple itself).
  if (present && typeof ResizeObserver !== "undefined") {
    const watcher = new ResizeObserver((entries) => {
      const box = entries[0].devicePixelContentBoxSize;
      if (!box || !box[0]) return;
      observed = { css: `${placed.cssWidth}x${placed.cssHeight}`, width: box[0].inlineSize, height: box[0].blockSize };
      const size = deviceSize();
      if (presentMode() === "gl" && present.resize(size.width, size.height)) redraw();
    });
    try {
      watcher.observe(glCanvas, { box: "device-pixel-content-box" });
    } catch {
      watcher.observe(glCanvas); // older browsers: no device-pixel box, the computed size stands
    }
  }
  const layoutChanged = () => {
    wantView();
    fit();
  };
  window.addEventListener("resize", layoutChanged);
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(layoutChanged).observe(stage);
  // A window moved to a screen of another scaling keeps its CSS size, so the ratio is watched too (as the panels do).
  const watchRatio = () =>
    window
      .matchMedia?.(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
      .addEventListener("change", () => (layoutChanged(), watchRatio()), { once: true });
  watchRatio();
  return {
    glCanvas,
    present,
    presentMode,
    surface,
    focusPicture,
    chipMap,
    chipWanted,
    chipFrame,
    chipLine,
    waitedMs,
    waitedFrames,
    zoomAdvisor,
    worldZoom,
    hasWorldMap,
    effectiveZoom,
    syncWorldZoom,
    /** The zoom the bigger picture was last sized for, or 0. */
    fillZoom: () => fillZoom,
    /** In Fill, the largest zoom at which the console's own picture still fits, or 0. */
    fillMostZoom: () => fillMostZoom,
    wantView,
    syncCanvas,
    fit,
    showFrame,
    applyPicture,
    layoutChanged,
    /** The page's layout asks for this zoom in place of Auto (0: Auto). */
    setLayoutZoom(zoom: number) {
      const next = zoom > 0 ? Math.floor(zoom) : 0;
      if (next === layoutZoom) return;
      layoutZoom = next;
      layoutChanged();
    },
  };
}
