// The frame loop: once per display frame it reads the controllers, then runs as many frames of
// the game as real time and the speed ask for (or rewinds, or skips the opening), feeds the
// companion, shows the picture, and once a second writes the frame-rate line, the title hint
// and the test report's figures.

import type { GameModule, MenuInputSession } from "../machine/src/game.ts";
import type { Genesis } from "../machine/src/genesis.ts";
import { wideRenderer } from "../wideview/render.ts";
import type { AudioOutput } from "./audio.ts";
import type { companionLink } from "./companionlink.ts";
import { titleHint } from "./controls.ts";
import type { playerDisplay } from "./display.ts";
import { pixelAspect, slowZoomMessage } from "./filters.ts";
import { controllerFirst } from "./touch.ts";
import type { Keymap } from "./keymap.ts";
import type { MenuNav } from "./menu.ts";
import { RENDER_SAMPLE_EVERY } from "./report.ts";
import type { TestReport } from "./report.ts";
import { REWIND_EVERY, rewindLabel } from "./rewind.ts";
import type { RewindHistory } from "./rewind.ts";
import { currentSpeed, OPENING_GIVE_UP_FRAMES, soundPlays } from "./speed.ts";
import type { FramePacer } from "./speed.ts";
import type { AutosaveClock, InputState, LoopState, PlayerState, RewindKeys, SpeedState } from "./state.ts";
import { houseSettingOn } from "./tweaks.ts";

/** Work RAM goes to the companion every this many frames. */
const SNAPSHOT_EVERY = 4;
/** How long the message offering a bigger zoom stays (it has a menu path to read). */
const SLOW_ZOOM_NOTE_MS = 12000;
/** The machine's count of controller reads (port 1), used to tell when the title screen listens. */
const PAD_READS = "pad: data port 1 read";
/** Skipping the opening uses at most this much of each display frame, so the page stays responsive. */
const SKIP_SLICE_MS = 12;
/** Above the console's speed, at most this much time per display frame goes to running the game. */
const FAST_SLICE_MS = 40;

export interface LoopParts {
  game: GameModule;
  state: PlayerState;
  input: InputState;
  clock: AutosaveClock;
  loop: LoopState;
  fastForward: SpeedState;
  rewindKeys: RewindKeys;
  settings: Record<string, string>;
  keyMap: Keymap;
  padMap: Keymap;
  history: RewindHistory;
  pacer: FramePacer;
  nav: MenuNav;
  /** A timer drives the frames instead of the display (?bg=1). */
  timed: boolean;
  /** The picture's drawing and sizing (display.ts). */
  display: ReturnType<typeof playerDisplay>;
  canvas: HTMLCanvasElement;
  stage: HTMLElement;
  statusEl: HTMLElement;
  hintEl: HTMLElement;
  audio: AudioOutput;
  audioL: Float32Array;
  audioR: Float32Array;
  /** What goes to the companion (companionlink.ts). */
  link: ReturnType<typeof companionLink>;
  /** The console buttons that answer the game's title screen. */
  titleButtons: string[];
  pollPads: (now: number) => void;
  buttonsForFrame: () => number;
  syncTouch: () => void;
  menuInputOn: () => MenuInputSession | null;
  typeBarOn: () => boolean;
  companionFast: () => boolean;
  atTitle: () => boolean;
  autosave: (reason: "timer") => void;
  syncHouseRules: (m: Genesis) => void;
  showBadge: () => void;
  refreshBadge: () => void;
  heldFast: () => boolean;
  setStep: (speed: number) => void;
  stepHeld: () => void;
  startRewind: () => void;
  rewindStep: (m: Genesis, elapsed: number) => boolean;
  finishRewind: () => void;
  log: (text: string) => void;
  say: (text: string, ms?: number) => void;
  notice: (text: string) => void;
  report: TestReport;
}

export function frameLoop(parts: LoopParts) {
  const { game, state, input, clock, loop, fastForward, rewindKeys, settings, keyMap, padMap, history, pacer, nav, timed, display } = parts;
  const { canvas, stage, statusEl, hintEl, audio, audioL, audioR, link, titleButtons, pollPads, buttonsForFrame, syncTouch } = parts;
  const { menuInputOn, typeBarOn, companionFast, atTitle, autosave, syncHouseRules, showBadge, refreshBadge, heldFast, setStep, stepHeld } =
    parts;
  const { startRewind, rewindStep, finishRewind, log, say, notice, report } = parts;
  // A hidden page runs no ticks, so the hold is set here; the next tick after it shows again decides.
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) audio.hold(true);
  });
  const { glCanvas, present, presentMode, surface, chipFrame, chipMap, chipWanted, waitedMs, waitedFrames, zoomAdvisor } = display;
  const { effectiveZoom, fillZoom, fillMostZoom, syncWorldZoom, wantView, syncCanvas, fit, showFrame } = display;

  let lastPicture = "";
  let lastView = "";
  let lastViewFeed: unknown = null;
  let lastSlowLog = -1e9;
  /** Set when the game stood still for part of this second (paused, menu), so that it is not logged as running slow. */
  let stoodStill = false;
  let last = performance.now();
  let framesThisSecond = 0;
  let msThisSecond = 0;
  /** Time spent handing frames to the screen (upload and draw call, as seen by the page), for the frame-rate line. */
  let drawMsThisSecond = 0;
  let drawsThisSecond = 0;
  let secondStart = last;
  /** What fast forward was at the start of this second (for the speed reached, below). */
  let fastWas = "";
  let soundHintDue = true;
  /** For the test report (report.ts): the slowest frame this second (work and drawing), and the renderer alone on the frames timed. */
  let worstThisSecond = 0;
  let renderMsThisSecond = 0;
  let renderFramesThisSecond = 0;
  // The renderer is timed on one frame in RENDER_SAMPLE_EVERY by putting a timing wrapper round
  // the video chip's line hook for that frame only; made once per machine, so nothing is allocated per frame.
  let timedFor: Genesis | null = null;
  let plainOnLine: ((line: number) => void) | null = null;
  let timedOnLine: ((line: number) => void) | null = null;
  let renderAcc = 0;
  const timingFor = (m: Genesis): ((line: number) => void) | null => {
    if (timedFor !== m) {
      timedFor = m;
      const inner = m.vdp.onLine;
      plainOnLine = inner;
      timedOnLine = inner
        ? (line: number) => {
            const t = performance.now();
            inner(line);
            renderAcc += performance.now() - t;
          }
        : null;
    }
    return timedOnLine;
  };

  const tick = (now: number) => {
    if (!timed) requestAnimationFrame(tick);
    syncTouch();
    const elapsed = Math.min(now - last, 250);
    last = now;
    pollPads(now);
    showBadge();
    // While nothing plays (paused, the menu, the panels pausing, no game), the sound thread stops (audio.ts hold).
    audio.hold(document.hidden || !state.machine || state.superseded || nav.isOpen || state.paused);
    if (!state.machine || !state.image || !state.feed || state.paused || nav.isOpen || state.superseded) {
      stoodStill = true;
      return;
    }
    const m = state.machine;
    const experimentalRaster = settings.expRaster === "on";
    if (m.vdp.raster && m.vdp.raster.sharedFrameEnabled !== experimentalRaster) m.renderer?.experimentalRaster(experimentalRaster);
    m.cpu.fastDecode = settings.expCpu === "on";
    chipMap.experimental = settings.expGpu === "on";
    const started = performance.now();
    let ran = 0;
    let plainFrame = false;
    let worldZoomChanged = false;
    /** Runs one frame of the game; its sound is played or thrown away. */
    const runOne = (playSound: boolean) => {
      plainFrame = link.wantsPlain();
      if (loop.betweenFrames) {
        try {
          loop.betweenFrames(m);
        } catch (error) {
          loop.betweenFrames = null; // a companion's fault never stops the game
          log(`between-frames hook removed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (state.wideView) {
        state.wideView.forceConsole = plainFrame;
        if (state.wideView.aid) state.wideView.aidOn = houseSettingOn(settings, state.wideView.aid.id);
        state.wideView.beforeFrame();
        if (syncWorldZoom(loop.worldZoomJump)) {
          worldZoomChanged = true;
          wantView();
        }
        loop.worldZoomJump = false;
      }
      syncHouseRules(m);
      let buttons = buttonsForFrame();
      // The menu session's presses: while its setting is on, or for what was typed in the typing box.
      const menuPad = menuInputOn() ?? (typeBarOn() ? state.menuSession : null);
      if (menuPad) {
        try {
          buttons |=
            menuPad.pad(m, { buttons, any: buttons !== 0 || input.keysDown.size > 0 || input.padRaw.size > 0 }, wideRenderer(m)) & 0xfff;
          for (const line of menuPad.takeNotes()) say(line);
        } catch (error) {
          state.menuSession = null; // a module's fault never stops the game
          log(`menu input removed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (loop.autoPad) {
        try {
          buttons |= loop.autoPad(m, { buttons, any: buttons !== 0 || input.keysDown.size > 0 || input.padRaw.size > 0 }) & 0xfff;
        } catch (error) {
          loop.autoPad = null; // a companion's fault never stops the game
          loop.autoFast = null; // nor leaves it running fast
          log(`auto pad removed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      m.setButtons(0, buttons);
      // The map's surroundings are left to the GPU, when asked and possible; never for a
      // picture wanted as pixels.
      const wr = wideRenderer(m);
      if (wr) wr.chip = !plainFrame && chipWanted() ? chipMap : null;
      const readsBefore = m.counts.get(PAD_READS) ?? 0;
      const lineTimer = m.frame % RENDER_SAMPLE_EVERY === 0 ? timingFor(m) : null;
      if (lineTimer) {
        renderAcc = 0;
        m.vdp.onLine = lineTimer;
      }
      m.runFrame();
      if (lineTimer) {
        m.vdp.onLine = plainOnLine;
        renderMsThisSecond += renderAcc;
        renderFramesThisSecond++;
      }
      // Whether the title screen is listening for its button is the game module's to say.
      loop.titleReady = !!game.titleReady && game.titleReady(m, (m.counts.get(PAD_READS) ?? 0) - readsBefore);
      if (m.sound) {
        // Take the samples every frame; when they cannot be played they are thrown away.
        const count = m.sound.drain(audioL, audioR);
        if (playSound) audio.push(audioL, audioR, count);
      }
      if (plainFrame) {
        const r = m.renderer!;
        const copy = new Uint8ClampedArray(r.pixels.buffer, r.pixels.byteOffset, r.pixels.byteLength).slice();
        const plain = r.outWidth === r.width && r.outHeight === r.pictureHeight && copy.length === r.outWidth * r.outHeight * 4;
        link.givePlain(() => (plain ? new ImageData(copy, r.outWidth, r.outHeight) : null));
      }
      ran++;
      if (state.companion) {
        if (state.watch) state.watch.afterFrame();
        const events = state.feed!.afterFrame();
        if (!plainFrame && m.renderer && !state.feed!.settling) {
          const r = m.renderer;
          const aspect = pixelAspect(settings.shape, r.width);
          const viewKey = `${r.left},${r.top},${r.outWidth},${r.outHeight},${aspect}`;
          if (viewKey !== lastView || state.feed !== lastViewFeed || events.some((e) => e.kind === "campaign")) {
            lastView = viewKey;
            lastViewFeed = state.feed;
            events.push({
              frame: m.frame,
              kind: "picture_view",
              fields: {
                left: String(r.left),
                top: String(r.top),
                width: String(r.outWidth),
                height: String(r.outHeight),
                aspect: String(aspect),
              },
              data: new Uint8Array(0),
            });
          }
        }
        if (events.length) link.queue(events);
        const refresh = events.some((event) => event.kind === "panel_refresh");
        if ((refresh || m.frame % SNAPSHOT_EVERY === 0) && !state.feed!.settling && !link.busy()) void link.push(m.frame, m.ram.slice());
      }
      // Rewind history (when on): every few frames of play. Not while the opening is skipped, nor
      // in the moment after a game starts while its playthrough is not yet known, so a rewind
      // can never end there and leave the companion guessing.
      if (history.capacity > 0 && m.frame % REWIND_EVERY === 0 && !state.skippingOpening && !state.feed!.settling)
        history.push(m.snapshot(), m.frame, state.feed!.tag);
    };
    // Rewind: while its key or button is held, the picture runs backwards (rewindStep); when it
    // is let go, the game carries on from there.
    const wantRewind = (rewindKeys.rewindKey || rewindKeys.padRewind) && settings.rewind !== "0" && !state.skippingOpening && !m.cpu.halted;
    if (!wantRewind && state.rewinding) finishRewind();
    if (wantRewind) {
      stoodStill = true; // not "running slow"
      if (!state.rewinding) startRewind();
      if (rewindStep(m, elapsed)) {
        syncCanvas();
        showFrame();
      }
    } else if (state.skippingOpening) {
      // As many frames as fit in a slice of this display frame, silently, until the title
      // screen listens (or, if it never does, after a while: then the game simply plays on).
      while (performance.now() - started < SKIP_SLICE_MS && !m.cpu.halted) {
        runOne(false);
        if (loop.titleReady || m.frame > OPENING_GIVE_UP_FRAMES) {
          state.skippingOpening = false;
          pacer.reset();
          log(`opening skipped: ${loop.titleReady ? "title screen ready" : "no title screen, gave up"} at frame ${m.frame}`);
          break;
        }
      }
    } else {
      if (settings.fastButton === "steps" && fastForward.padFast) stepHeld();
      const ownFast = fastForward.fastToggle || heldFast();
      const askedFast = !ownFast && companionFast();
      const speed = currentSpeed(
        ownFast || askedFast,
        Number(settings.fastSpeed),
        fastForward.fastStep > 1 ? fastForward.fastStep : Number(settings.gameSpeed),
      );
      const due = pacer.due(elapsed, speed, loop.frameMs);
      const playSound = soundPlays(speed);
      for (let i = 0; i < due; i++) {
        runOne(playSound);
        if (m.cpu.halted) break;
        // Fast only because a companion asked: back to the player's speed the moment it is done.
        if (askedFast && !companionFast()) {
          pacer.reset();
          break;
        }
        // Faster than the console, the page must stay responsive even when it cannot keep up:
        // frames that do not fit in the display frame are dropped (the pacer forgets them).
        if (speed > 1 && performance.now() - started > FAST_SLICE_MS) {
          pacer.reset();
          break;
        }
      }
    }
    if (worldZoomChanged) fit();
    // Slow down on danger (GameModule.slowDown): the watch looks once a display frame whatever the
    // speed, so what was already there when the player sped up never counts; a new danger while
    // running fast goes back to normal speed.
    if (ran && loop.slowWatch && !wantRewind) {
      try {
        const why = loop.slowWatch.update(m.ram);
        if (why && settings.slowdown === "on" && (fastForward.fastStep > 1 || fastForward.fastToggle || heldFast())) {
          if (fastForward.fastStep > 1) setStep(1);
          fastForward.fastToggle = false;
          if (fastForward.fastHeld || fastForward.padFast) fastForward.heldStopped = true;
          pacer.reset();
          say(`${why}: back to normal speed.`);
          log(`slow down on danger: ${why}`);
          showBadge();
        }
      } catch (error) {
        loop.slowWatch = null; // a module's fault never stops the game
        log(`slow down on danger removed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!wantRewind) {
      // Autosave's clock runs only while the game does (not paused, not in the menu, not rewinding).
      clock.playMs += elapsed;
      clock.frames += ran;
      if (ran) autosave("timer");
    }
    if (ran) {
      msThisSecond += performance.now() - started;
      framesThisSecond += ran;
      if (!plainFrame) {
        const drawStart = performance.now();
        syncCanvas();
        showFrame();
        drawMsThisSecond += performance.now() - drawStart;
        drawsThisSecond++;
      }
      const tickPerFrame = (performance.now() - started) / ran;
      if (tickPerFrame > worstThisSecond) worstThisSecond = tickPerFrame;
    }
    if (now - secondStart >= 1000) {
      const perFrame = framesThisSecond ? msThisSecond / framesThisSecond : 0;
      const framesThisSecondWas = framesThisSecond;
      // How fast the game really ran while fast (the badge says so when the device falls short).
      // Only over a whole second at one speed, and not while paused or hidden.
      const fastNow =
        fastForward.fastStep > 1 || fastForward.fastToggle || heldFast()
          ? `${fastForward.fastStep} ${fastForward.fastToggle} ${heldFast()} ${settings.fastSpeed}`
          : "";
      const sameSpeed = fastNow === fastWas;
      fastWas = fastNow;
      if (fastNow && !sameSpeed) fastForward.reachedSpeed = NaN;
      else if (fastNow && !state.paused && !document.hidden && !nav.isOpen) {
        const was = fastForward.reachedSpeed;
        fastForward.reachedSpeed = (framesThisSecondWas * loop.frameMs) / (now - secondStart);
        if (Number.isNaN(was) !== Number.isNaN(fastForward.reachedSpeed) || Math.round(was) !== Math.round(fastForward.reachedSpeed)) {
          refreshBadge();
        }
      } else fastForward.reachedSpeed = NaN;
      const perDraw = drawsThisSecond ? drawMsThisSecond / drawsThisSecond : 0;
      const busyMs = msThisSecond + drawMsThisSecond;
      const kept = history.capacity > 0 ? history.stats() : null;
      {
        // One second for the test report (report.ts): its bucket, and the ring a mark copies.
        const r = state.machine.renderer;
        const vdp = state.machine.vdp;
        const hs = (vdp.reg[13] & 0x3f) << 10;
        const word = (a: number) => ((vdp.vram[a & 0xffff] << 8) | vdp.vram[(a + 1) & 0xffff]) & 0x3ff;
        report.second({
          game: game.title,
          view: settings.view,
          zoom: settings.view === "fill" ? `${effectiveZoom() === 0 ? "Auto " : ""}${fillZoom()}x` : "-",
          size: r ? `${r.outWidth} x ${r.outHeight}${chipFrame() ? " (map by the chip)" : ""}` : "-",
          frames: framesThisSecond,
          workMs: msThisSecond,
          drawMs: drawMsThisSecond,
          draws: drawsThisSecond,
          renderMs: renderMsThisSecond,
          renderFrames: renderFramesThisSecond,
          worstMs: worstThisSecond,
          frame: state.machine.frame,
          place: `${state.wideView ? `scene ${state.wideView.scene}, ` : ""}scroll A ${word(hs)},${vdp.vsram[0] & 0x3ff} B ${word(hs + 2)},${vdp.vsram[1] & 0x3ff}`,
          stood:
            stoodStill ||
            state.skippingOpening ||
            document.hidden ||
            fastForward.fastToggle ||
            fastForward.fastHeld ||
            fastForward.padFast ||
            fastForward.fastStep > 1 ||
            companionFast() ||
            Number(settings.gameSpeed) !== 1,
        });
        if (waitedFrames[0] + waitedFrames[1] > 0) {
          const mean = (k: number) =>
            waitedFrames[k] ? `${(waitedMs[k] / waitedFrames[k]).toFixed(2)} ms (${waitedFrames[k]} frames)` : "none";
          report.set(
            "Drawing, waited for the chip (sampled; upload, shaders and the screen)",
            `map by the chip ${mean(0)}; other frames ${mean(1)}`,
          );
        }
        worstThisSecond = 0;
        renderMsThisSecond = 0;
        renderFramesThisSecond = 0;
      }
      statusEl.textContent = `${canvas.width} x ${canvas.height} (${presentMode() === "gl" ? `${present!.kind} ${glCanvas.width} x ${glCanvas.height}` : "2D canvas"}), ${framesThisSecond} frames/s, ${perFrame.toFixed(2)} ms each, drawing ${perDraw.toFixed(2)} ms${kept ? `, rewind ${rewindLabel((kept.newestFrame ?? 0) - (kept.oldestFrame ?? 0)).slice(1)} in ${(kept.bytes / 1048576).toFixed(1)} MB` : ""}`;
      drawMsThisSecond = 0;
      drawsThisSecond = 0;
      if (state.machine.cpu.halted) notice(`The game has stopped: ${state.machine.cpu.haltReason}. Reset it in Game > Reset game.`);
      framesThisSecond = 0;
      msThisSecond = 0;
      secondStart = now;
      wantView(); // in case a change of layout went unnoticed
      if (!state.superseded) {
        // The title screen gives no clue which button it wants.
        // It goes once the screen has been answered, and returns after a power cycle or on
        // coming back to the title.
        if (!atTitle() || state.machine.frame < loop.titleFrame) loop.titleAnswered = false;
        loop.titleFrame = state.machine.frame;
        const hint = loop.titleReady && !loop.titleAnswered && !state.skippingOpening;
        if (hint) {
          // The keys that give the buttons the title screen answers to (controls.ts), and the buttons themselves.
          hintEl.innerHTML = titleHint(titleButtons, !!input.padName, keyMap, padMap, controllerFirst());
        }
        hintEl.hidden = !hint;
        // Sound cannot start by itself; say so once if the game has been running silent for a while.
        if (soundHintDue && state.machine.frame > 600) {
          soundHintDue = false;
          if (settings.volume !== "0" && !audio.status().running)
            say(
              controllerFirst()
                ? "Sound starts with your first button press or tap."
                : "Sound starts with your first key press, button press or click.",
              6000,
            );
        }
      }
      const pic = `${state.wideView ? state.wideView.scene : "console"} scene, picture ${canvas.width} x ${canvas.height} game pixels shown at ${surface().style.width} x ${surface().style.height} (${presentMode() === "gl" ? `${present!.kind}, ${glCanvas.width} x ${glCanvas.height} screen pixels` : "2D canvas"}) in a ${stage.clientWidth} x ${stage.clientHeight} space`;
      if (pic !== lastPicture) {
        lastPicture = pic;
        log(pic);
      }
      // Running slow is worth a line, but not one every second.
      // (Expected: the console's own rate times the steady game speed; fast forward never counts as slow.)
      if (
        perFrame &&
        framesThisSecondWas < loop.slowBelow * Math.min(1, Number(settings.gameSpeed)) &&
        !stoodStill &&
        !document.hidden &&
        now - lastSlowLog > 15000
      ) {
        lastSlowLog = now;
        log(
          `slow: ${framesThisSecondWas} frames/s, ${perFrame.toFixed(2)} ms of work per frame (if the work is small, the browser is holding the page back)`,
        );
      }
      // Fill at a zoom too small for this device: say so once, and name a zoom that should keep up.
      if (fillZoom() > 0) {
        const r = state.machine.renderer!;
        const offer = zoomAdvisor.second({
          zoom: fillZoom(),
          mostZoom: fillMostZoom(),
          big: r.outWidth > r.width || r.outHeight > r.pictureHeight,
          frames: framesThisSecondWas,
          expected: (1000 / loop.frameMs) * Math.min(1, Number(settings.gameSpeed)),
          busyMs,
          counts: !stoodStill && !document.hidden,
        });
        if (offer) {
          const text = slowZoomMessage(fillZoom(), effectiveZoom() === 0, r.outWidth, r.outHeight, framesThisSecondWas, offer);
          log(`zoom too small: ${perFrame.toFixed(2)} ms per frame, drawing ${perDraw.toFixed(2)} ms`);
          say(text, SLOW_ZOOM_NOTE_MS);
          report.event(`slow-zoom notice: ${text}`);
        }
      }
      stoodStill = false;
    }
  };
  return tick;
}
