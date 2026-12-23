// What the menu's rows do: a setting changed (put into effect at once and remembered) and an
// action chosen (save, load, power cycle, close the game, reset the controls and the rest).

import { effectiveEffect, effectiveFilter } from "./filters.ts";
import type { PresentMode } from "./filters.ts";
import type { Keymap } from "./keymap.ts";
import { CLOSE_GAME_CONFIRM, PANELS_PLACE, QUIT_APP_CONFIRM, quitAction, SECOND_SCREEN_KEY } from "./menu.ts";
import type { MenuNav } from "./menu.ts";
import type { TestReport } from "./report.ts";
import { REWIND_CHOICES, rewindCapacity } from "./rewind.ts";
import type { RewindHistory } from "./rewind.ts";
import type { AutoInfo } from "./autosave.ts";
import type { PlayerState, SpeedState } from "./state.ts";
import type { ExtraSetting, PageLayout } from "./types.ts";
import { LAYOUT_PREFIX, LAYOUT_RESET, LAYOUT_ROW } from "./layoutpage.ts";
import type { BindState } from "./bindings.ts";
import { SLOT_NAME } from "./states.ts";
import { runFolderAction } from "./folders.ts";

export interface ActionParts {
  state: PlayerState;
  fastForward: SpeedState;
  settings: Record<string, string>;
  extraSettings: ExtraSetting[];
  /** Display > Layout's own rows, on a page that docks the panels (PlayerPlace.layout). */
  layout?: PageLayout;
  history: RewindHistory;
  keyMap: Keymap;
  padMap: Keymap;
  nav: MenuNav;
  /** The Controls page's focus and its line of explanation (bindings.ts). */
  bind: BindState;
  logView: HTMLElement;
  report: TestReport;
  remember: (key: string, value: string) => void;
  keepMaps: () => void;
  lendQuickKey: () => void;
  // the menu
  ask: (title: string, body: string, yes: string, run: () => void, no?: string) => void;
  confirmYes: () => void;
  renderMenu: () => void;
  closeMenu: () => void;
  menuBack: () => void;
  // what the settings put into effect
  applyVolume: () => void;
  applyPicture: () => void;
  presentMode: () => PresentMode;
  chipLine: () => string;
  layoutChanged: () => void;
  syncWorldZoom: (immediate?: boolean) => boolean;
  syncTouch: () => void;
  syncMarkButton: () => void;
  refreshInputLine: () => void;
  showLog: () => void;
  setStep: (speed: number) => void;
  showBadge: () => void;
  toggleFullscreen: () => void;
  applyCompanion: (mode: string, fromUser: boolean) => void;
  closePanels: () => void;
  // the game and its saves
  powerOn: () => Promise<void>;
  startFailed: (e: unknown) => void;
  flushSaves: () => Promise<void>;
  saveFailed?: () => boolean;
  willSaveExit: () => boolean;
  saveState: (slot: string) => Promise<boolean>;
  loadState: (slot: string) => Promise<boolean>;
  /** Loads the Exit state (saves.ts). */
  loadExitState: () => Promise<"none" | "loaded" | "bad">;
  undoLoadState: () => Promise<boolean>;
  undoSaveState: () => Promise<boolean>;
  loadAuto: (n: number) => Promise<boolean>;
  chooseSlot: (slot: string) => void;
  slotWhen: (slot: string | number) => string | null;
  autos: () => AutoInfo[];
  markNow: () => void;
  saveReport: () => void;
  say: (text: string, ms?: number) => void;
  log: (text: string) => void;
}

export function menuActions(parts: ActionParts) {
  const {
    state,
    fastForward,
    settings,
    extraSettings,
    layout,
    history,
    keyMap,
    padMap,
    nav,
    bind,
    logView,
    report,
    remember,
    keepMaps,
    lendQuickKey,
  } = parts;
  const {
    ask,
    confirmYes,
    renderMenu,
    closeMenu,
    menuBack,
    applyVolume,
    applyPicture,
    presentMode,
    chipLine,
    layoutChanged,
    syncWorldZoom,
  } = parts;
  const { syncTouch, syncMarkButton, refreshInputLine, showLog, setStep, showBadge, toggleFullscreen, applyCompanion, closePanels } = parts;
  const { powerOn, startFailed, saveState, loadState, undoLoadState, undoSaveState, loadAuto, chooseSlot, slotWhen, autos } = parts;
  const { loadExitState } = parts;
  const { markNow, saveReport, say, log } = parts;
  /** Changes a setting from the menu, puts it into effect and remembers it. */
  const setSetting = (key: string, value: string) => {
    if (key === "fullscreen") {
      toggleFullscreen();
      return;
    }
    // The Panels row: the companion's place on this page, and the Android app's second screen where there is one.
    if (key === PANELS_PLACE) {
      if (extraSettings.some((e) => e.key === SECOND_SCREEN_KEY)) setSetting(SECOND_SCREEN_KEY, value === "second" ? "auto" : "off");
      if (state.companion) applyCompanion(value === "second" ? "hidden" : value, true);
      return;
    }
    // Display > Layout: the Layout row is the companion's place, put on screen at once behind the menu;
    // its other rows (places, side, letters) are the page's own.
    if (key === LAYOUT_ROW) {
      if (state.companion) applyCompanion(value, true);
      return;
    }
    if (key.startsWith(LAYOUT_PREFIX) && layout) {
      layout.set(key, value);
      report.event(`layout ${key.slice(LAYOUT_PREFIX.length)} = ${value}`);
      return;
    }
    const previous = settings[key];
    settings[key] = value;
    if (value !== previous) report.event(`setting ${key} = ${value}`);
    if (!/^\d+x\d+$/.test(value)) remember(key, value); // a fixed size from the address is not remembered
    const extra = extraSettings.find((e) => e.key === key);
    if (extra) extra.changed(value);
    else if (key === "volume") applyVolume();
    else if (key === "cpuSpeed") {
      if (state.machine) state.machine.cpuSpeed = Number(value);
    } else if (key === "console") {
      if (value !== previous) void powerOn().catch(startFailed);
    } else if (key === "rewind") {
      // Longer keeps what there is; shorter drops the oldest; Off drops everything (and costs nothing).
      history.capacity = rewindCapacity(Number(value));
      if (history.capacity === 0) history.clear();
      else history.trim();
      log(`rewind: ${REWIND_CHOICES.find((c) => c.value === value)?.label ?? value}`);
    } else if (key === "menuinput" || key === "typebar") {
      state.menuSession?.cancel();
    } else if (key === "fastButton") {
      setStep(1);
      fastForward.fastToggle = false;
      fastForward.stepPressAt = 0;
      showBadge();
    } else if (
      key === "fastSpeed" ||
      key === "gameSpeed" ||
      key === "skipOpening" ||
      key === "autosave" ||
      key === "slowdown" ||
      key.startsWith("house.")
    ) {
      // read by the main loop every frame; nothing to redo now
    } else if (key === "filter" || key === "effect" || key === "strength") {
      applyPicture();
      log(
        `picture: filter ${effectiveFilter(settings.filter, presentMode())}, effect ${effectiveEffect(settings.effect, presentMode())} (${settings.strength})`,
      );
    } else if (key === "markbutton") {
      syncMarkButton();
    } else if (key === "compiledRaster") {
      if (state.machine?.vdp.raster) state.machine.vdp.raster.enabled = value === "on";
      log(`compiled raster: ${value}`);
    } else if (key === "expRaster") {
      state.machine?.renderer?.experimentalRaster(value === "on");
    } else if (key === "expCpu") {
      if (state.machine) state.machine.cpu.fastDecode = value === "on";
    } else if (key === "expGpu") {
      // Read at the next frame boundary.
    } else if (key === "gpu") {
      report.set("Map drawn by the graphics chip", chipLine());
      log(`map on the graphics chip: ${chipLine()}`);
    } else if (key === "log") {
      logView.hidden = value !== "on";
      if (value === "on") showLog();
      layoutChanged();
    } else if (key === "touch") {
      syncTouch();
      log(`touch buttons: ${value}`);
    } else if (key === "input" || key === "fps") {
      refreshInputLine();
    } else if (key === "worldZoom" || key === "worldZoomLevel") {
      syncWorldZoom(true);
      layoutChanged();
    } else layoutChanged();
  };
  const leave = (finish: () => void) => {
    let failed = false;
    const flushSaves = () =>
      parts.flushSaves().catch(() => {
        failed = true;
      });
    const close = () => {
      closePanels();
      finish();
    };
    const quit = () => {
      if (failed || parts.saveFailed?.())
        ask("Couldn't save", "Check free space and try again, or leave without saving.", "Leave without saving", close, "Stay");
      else close();
    };
    void flushSaves().finally(() => quit());
  };
  const runItem = (id: string) => {
    const slot = id.startsWith("slot") ? id.slice(4) : "";
    const auto = /^auto(\d)$/.exec(id);
    const mode = /^companion-(\w+)$/.exec(id);
    if (id === "resume") closeMenu();
    else if (id === LAYOUT_RESET && layout) {
      layout.reset();
      if (state.companion) applyCompanion(layout.normal, false);
      say("This game's layout is back to its own.");
      renderMenu();
    } else if (id === "mark") {
      markNow();
      renderMenu();
    } else if (id === "savereport") saveReport();
    else if (runFolderAction(id, say, renderMenu)) return;
    else if (id === "closegame") {
      ask(
        CLOSE_GAME_CONFIRM.title,
        parts.willSaveExit() ? CLOSE_GAME_CONFIRM.kept : CLOSE_GAME_CONFIRM.body,
        CLOSE_GAME_CONFIRM.yes,
        () => leave(() => (location.href = "/?choose=1")),
        CLOSE_GAME_CONFIRM.no,
      );
    } else if (id === "quitapp") {
      const quit = quitAction();
      if (quit) {
        ask(
          QUIT_APP_CONFIRM.title,
          parts.willSaveExit() ? QUIT_APP_CONFIRM.kept : QUIT_APP_CONFIRM.body,
          QUIT_APP_CONFIRM.yes,
          () => leave(quit),
          QUIT_APP_CONFIRM.no,
        );
      }
    } else if (id === "savesio") leave(() => (location.href = "/?saves=1"));
    else if (id === "back" || id === "cancel") menuBack();
    else if (id === "yes") confirmYes();
    else if (id === "reset") {
      ask("Reset game?", "Restart the game. Unsaved progress will be lost.", "Reset game", () => {
        closeMenu();
        void powerOn().then(() => say("Game reset."), startFailed);
      });
    } else if (id === "save") {
      closeMenu();
      void saveState(settings.slot);
    } else if (id === "load") {
      closeMenu();
      void loadState(settings.slot);
    } else if (id === "undoload") {
      closeMenu();
      void undoLoadState();
    } else if (id === "undosave") {
      closeMenu();
      void undoSaveState();
    } else if (nav.page === "states" && SLOT_NAME.test(slot)) {
      chooseSlot(slot);
      nav.push("slotpage", slotWhen(slot) ? "load" : "save");
      renderMenu();
    } else if (id === "continue" && autos().length) {
      // On the title screen nothing is lost by loading, so there is no question first.
      const n = autos()[0].auto;
      closeMenu();
      void loadAuto(n);
    } else if (id === "exitstate") {
      closeMenu();
      void loadExitState().then((r) => r === "none" && say("There is no Exit state."));
    } else if (auto && nav.page === "autos") {
      closeMenu();
      void loadAuto(Number(auto[1]));
    } else if (mode) {
      applyCompanion(mode[1], true);
      renderMenu();
    } else if (id === "reset-keys") {
      ask(
        "Reset to defaults?",
        "Every key and controller button goes back to what it was at first. The other settings stay as they are.",
        "Reset",
        () => {
          keyMap.reset();
          padMap.reset();
          lendQuickKey();
          keepMaps();
          log("controls: keys and buttons reset to the defaults");
          nav.back();
          bind.note = "Keys and buttons are back to what they were at first.";
          renderMenu();
        },
      );
    }
  };
  return { setSetting, runItem };
}
