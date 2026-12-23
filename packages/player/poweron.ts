// Power-on: fetches the cartridge once (and says what it is, refusing an unsupported one),
// reads what is kept beside its saves, and makes the machine (`build`), from its save memory or a
// saved game. A power cycle starts again from the save memory the old machine holds.

import { CompanionFeed } from "../companion-kit/src/feed.ts";
import { readCartridge } from "../machine/src/cartridge.ts";
import { resolveConsole, versionRegister } from "../machine/src/game.ts";
import type { GameModule } from "../machine/src/game.ts";
import { Genesis } from "../machine/src/genesis.ts";
import type { MachineState } from "../machine/src/genesis.ts";
import { MASTER_CLOCK, PAL_MASTER_CLOCK } from "../machine/src/sound.ts";
import { decodeState } from "../machine/src/state.ts";
import { LINES_PER_FRAME, MCLK_PER_LINE, PAL_LINES_PER_FRAME } from "../machine/src/vdp.ts";
import { drawWide } from "../wideview/render.ts";
import type { AudioOutput } from "./audio.ts";
import { OFF_ON, values } from "./choices.ts";
import type { playerDisplay } from "./display.ts";
import { oneOf } from "./menu.ts";
import type { TestReport } from "./report.ts";
import type { RewindHistory } from "./rewind.ts";
import { newTag } from "./session.ts";
import type { AutosaveClock, LoopState, PlayerState, SaveRecords } from "./state.ts";
import type { PlayerPlace, SavedGame, Transport } from "./types.ts";

/** NTSC frame time: 53,693,175 Hz master clock / 3420 per line / 262 lines. PAL is the other. */
export const FRAME_MS = 1000 / (MASTER_CLOCK / MCLK_PER_LINE / LINES_PER_FRAME);
const PAL_FRAME_MS = 1000 / (PAL_MASTER_CLOCK / MCLK_PER_LINE / PAL_LINES_PER_FRAME);

export interface PowerParts {
  game: GameModule;
  place: PlayerPlace;
  state: PlayerState;
  records: SaveRecords;
  clock: AutosaveClock;
  loop: LoopState;
  history: RewindHistory;
  settings: Record<string, string>;
  query: URLSearchParams;
  /** A timer drives the frames (?bg=1): automated checks, which never get the welcome. */
  timed: boolean;
  /** The page's parts on `window` at a test address, or null. */
  debug: Record<string, unknown> | null;
  audio: AudioOutput;
  /** The picture's sizing (display.ts). */
  display: ReturnType<typeof playerDisplay>;
  remembered: (key: string) => string | null;
  /** What the player chose for "Unexplored areas" and "Status panel" (address or remembered), or null. */
  unexploredChosen: string | null;
  panelRightChosen: string | null;
  request: Transport;
  fetchBytes: (url: string) => Promise<Uint8Array<ArrayBuffer> | null>;
  readSave: (url: string) => Promise<Uint8Array | null>;
  setOwner: (token: string) => void;
  saveBattery: () => Promise<void>;
  /** A game's save slot was written or read (records.ts). */
  slotEvent: (fields: Record<string, string>) => void;
  applyCompanion: (mode: string, fromUser: boolean) => void;
  refreshAutos: () => Promise<void>;
  finishRewind: () => void;
  welcome: () => void;
  notice: (text: string) => void;
  say: (text: string, ms?: number) => void;
  log: (text: string) => void;
  report: TestReport;
}

export function powerControl(parts: PowerParts) {
  const { game, place, state, records, clock, loop, history, settings, query, timed, debug, audio, display, remembered } = parts;
  const { unexploredChosen, panelRightChosen, request, fetchBytes, readSave, setOwner, saveBattery, slotEvent } = parts;
  const { applyCompanion, refreshAutos, finishRewind, welcome, notice, say, log, report } = parts;
  const { worldZoom, wantView, syncCanvas } = display;
  /** True once "Unexplored areas" has been given the rules' default (see build). */
  let unexploredDefaulted = false;
  /** True once "Status panel" has been given the rules' default (see build). */
  let panelRightDefaulted = false;
  /** Makes the machine and optionally puts a saved game into it. */
  const build = (battery: Uint8Array | true, saved: SavedGame | null) => {
    const tag = saved ? saved.tag : state.feed ? state.feed.tag : "";
    const cartridge = readCartridge(state.rom!, game.cartridge);
    const region = resolveConsole(game.region?.(state.rom!), cartridge.regions, settings.console);
    loop.frameMs = region === "europe" ? PAL_FRAME_MS : FRAME_MS;
    loop.slowBelow = region === "europe" ? 42 : 50;
    state.machine = new Genesis(state.rom!, {
      render: drawWide,
      battery,
      sound: { sampleRate: audio.sampleRate },
      cartridge,
      sixButton: game.sixButton,
      version: versionRegister(region),
    });
    if (state.machine.vdp.raster) state.machine.vdp.raster.enabled = settings.compiledRaster === "on";
    state.machine.renderer?.experimentalRaster(settings.expRaster === "on");
    state.machine.cpu.fastDecode = settings.expCpu === "on";
    if (saved) state.machine.restore(saved.machine);
    state.menuSession = game.menuInput ? game.menuInput.open(state.machine.rom) : null;
    loop.slowWatch = game.slowDown ? game.slowDown.open(state.machine.rom) : null;
    state.machine.cpuSpeed = Number(settings.cpuSpeed); // a setting of the player: saved states do not carry it
    loop.titleReady = false;
    audio.clear();
    state.feed = new CompanionFeed(state.machine, newTag, game.atTitle ? (m) => game.atTitle!(m) : undefined);
    const made = state.feed;
    state.watch = game.watch
      ? game.watch(state.machine, {
          push: (kind, fields, data) =>
            kind === "save_slot" ? (slotEvent(fields), made.push(kind, fields, data)) : made.push(kind, fields, data),
          get holding() {
            return made.holding;
          },
          get tag() {
            return made.tag;
          },
          adopt: (own) => made.adopt(own),
        })
      : null;
    state.feed.tag = tag;
    // What the old rules kept beside the cartridge's save memory goes on to the new machine's.
    if (state.wideView && state.wideView.cartridgeSave) {
      if (state.wideView.cartridgeDirty) records.viewCartDirty = true;
      records.viewCartText = state.wideView.cartridgeSave();
    }
    state.wideView = game.wideView ? game.wideView(state.machine) : null;
    if (state.wideView && state.wideView.aid) {
      const key = `house.${state.wideView.aid.id}`;
      settings[key] = oneOf(settings[key] ?? query.get(key) ?? remembered(key), values(OFF_ON), "off");
    }
    if (state.wideView && state.wideView.cartridgeLoad) state.wideView.cartridgeLoad(records.viewCartText);
    // Until the player has chosen, "Unexplored areas" starts where the game's rules say (once:
    // a choice made since in the menu stands).
    if (!unexploredDefaulted && state.wideView && state.wideView.showUnexplored !== undefined) {
      unexploredDefaulted = true;
      if (oneOf(unexploredChosen, values(OFF_ON), "") === "")
        settings.unexplored = state.wideView.unexploredShownByDefault === false ? "off" : "on";
    }
    // The same for "Status panel", for rules whose own default is the right edge.
    if (!panelRightDefaulted && state.wideView && state.wideView.panelAtRight !== undefined) {
      panelRightDefaulted = true;
      if (oneOf(panelRightChosen, values(OFF_ON), "") === "" && state.wideView.panelAtRightByDefault) settings.panelright = "on";
    }
    // A new machine (power-on, power cycle): there is nothing to rewind to, and nothing played yet.
    history.clear();
    state.rewinding = false;
    clock.playMs = 0;
    clock.frames = 0;
    clock.touched = false;
    worldZoom.reset();
    loop.worldZoomJump = true;
    if (debug) debug.machine = state.machine;
    wantView();
    syncCanvas();
  };

  let firstStart = true;
  const powerOn = async () => {
    if (state.refused) return;
    // The old machine's newest save of the game's own is written before it is replaced.
    if (state.machine && state.machine.batteryDirty) {
      if (state.rewinding) finishRewind();
      await saveBattery();
    }
    if (!state.rom) {
      state.rom = await fetchBytes("/rom");
      if (!state.rom) {
        notice(place.noRom || "No games found yet. Put your Mega Drive ROM files in the genesis-roms folder, then reload this page.");
        return;
      }
      // Which cartridge is this? A bad dump, a hack or a translation is not run blindly: the
      // page says what it is and stops, unless the address says to run it anyway (?force=1).
      const identity = game.identify(state.rom);
      log(
        `rom loaded (${state.rom.length} bytes): ${identity.support}${identity.version ? `, ${identity.version}` : ""}${identity.crc32 ? `, CRC ${identity.crc32}` : ""}`,
      );
      if (identity.support === "unsupported" && query.get("force") !== "1") {
        state.rom = null;
        state.refused = `${identity.message} Nothing was started.`;
        notice(state.refused);
        return;
      }
      report.set(
        "Game",
        `${game.title}${identity.version ? `, ${identity.version}` : ""} (${identity.support}${identity.crc32 ? `, CRC ${identity.crc32}` : ""})`,
      );
      if (identity.support === "known-unverified" || identity.support === "unsupported") say(identity.message, 9000);
      const hello = await request("/native/hello")
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      state.companion = !!(hello && hello.companion);
      setOwner((hello && hello.owner) || "");
      log(`companion ${state.companion ? "present" : "absent"}`);
      if (state.companion)
        applyCompanion(query.get("game") === "1" ? "hidden" : (remembered("companion") ?? place.layout?.normal ?? "hidden"), false);
      const tags = await readSave("/save/tags");
      try {
        const list = tags ? JSON.parse(new TextDecoder().decode(tags)) : [];
        records.slotTags = Array.isArray(list)
          ? list.map((t) => (typeof t === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(t) ? t : null))
          : [];
      } catch {
        records.slotTags = [];
      }
      // The wide view's records for the game's own save slots, if its rules keep any (/save/viewcart).
      if (game.wideView) {
        const cart = await readSave("/save/viewcart");
        records.viewCartText = cart ? new TextDecoder().decode(cart) : null;
      }
    }
    // A power cycle starts from the save memory the old machine holds (its newest saves, even if the file write failed); the first power-on reads the file.
    const battery = state.machine && state.machine.battery ? state.machine.battery.slice() : await readSave("/save/battery");
    state.feed = null;
    build(battery ?? true, null);
    // Developer shortcut (?dev=name): start from a prepared test position.
    const dev = query.get("dev");
    report.event(`game started: ${game.title}, power on${dev ? ` at test position ${dev}` : ""}`);
    // Skip the opening: from power-on to a title screen that listens, run as fast as the page
    // can and without sound (see the main loop). Not when starting from a test position.
    state.skippingOpening = settings.skipOpening === "on" && !dev && !!game.titleReady;
    if (dev && /^[a-z0-9_]+$/.test(dev)) {
      const bytes = await fetchBytes(`/dev-state/${dev}`);
      if (bytes && state.machine && state.feed) {
        state.machine.restore(decodeState(bytes) as MachineState);
        if (state.wideView && state.wideView.stateLoad) state.wideView.stateLoad(null); // a test position carries no record of its own
        // One log per test position, used again each time, instead of a new one per load.
        let h = 0x811c9dc5;
        for (const ch of dev) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
        if (state.watch) state.watch.reset();
        state.feed.loaded("dev" + h.toString(16).padStart(8, "0") + "000");
      }
    }
    void refreshAutos(); // for "Continue from autosave" on the title screen
    if (firstStart) {
      firstStart = false;
      // The first visit opens with the controls, once. (Not in automated checks: ?bg=1.)
      if (!remembered("welcomed") && !timed && query.get("welcome") !== "0") {
        welcome();
      }
    }
  };
  return powerOn;
}
