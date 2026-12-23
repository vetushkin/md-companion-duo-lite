// Wide views start at Fill. Query overrides apply only to the current run.

import type { GameModule } from "../machine/src/game.ts";
import { AUTOSAVE_CHOICES, AUTOSAVE_DEFAULT } from "./autosave.ts";
import { SLOT_COUNT } from "./states.ts";
import {
  CONSOLE_CHOICES,
  OFF_ON,
  PANELS,
  SCALING,
  SPRITES,
  TOUCH,
  values,
  VIEW,
  VOLUME,
  WORLD_ZOOM_DEFAULT,
  ZOOM,
  ZOOM_STEPS,
} from "./choices.ts";
import { EFFECT_DEFAULT, EFFECTS, FILTER_DEFAULT, FILTERS, SHAPE_DEFAULT, SHAPES, STRENGTH_DEFAULT, STRENGTHS } from "./filters.ts";
import { oneOf } from "./menu.ts";
import { REWIND_CHOICES, REWIND_DEFAULT, rewindStored } from "./rewind.ts";
import { CPU_DEFAULT, CPU_SPEEDS, FAST_BUTTON, FAST_DEFAULT, FAST_SPEEDS, GAME_DEFAULT, GAME_SPEEDS } from "./speed.ts";
import { loadedHouseValue, PER_GAME_SETTINGS } from "./tweaks.ts";
import type { PlayerPlace } from "./types.ts";

export interface SettingsParts {
  game: GameModule;
  place: PlayerPlace;
  /** The page's address: some settings can be named there for checks. */
  query: URLSearchParams;
}

export function playerSettings({ game, place, query }: SettingsParts) {
  const experimentalDefault = typeof navigator !== "undefined" && /Android/.test(navigator.userAgent) ? "on" : "off";
  const storageKey = (key: string) => (PER_GAME_SETTINGS.has(key) || key.startsWith("house.") ? (place.storagePrefix ?? "") + key : key);
  // A row of the page around the player may be kept under that page's own key (ExtraSetting.stored).
  // The companion's place on a page that docks its panels is kept per game and per shape of screen (PlayerPlace.layout).
  const storedAs = (key: string) =>
    (key === "companion" ? place.layout?.stored : undefined) ??
    place.extraSettings?.find((e) => e.key === key)?.stored ??
    "sfp." + storageKey(key);
  const remembered = (key: string): string | null => {
    try {
      return localStorage.getItem(storedAs(key));
    } catch {
      return null;
    }
  };
  const sharedZoom = (): string | null => {
    try {
      return localStorage.getItem("sfp.zoom");
    } catch {
      return null;
    }
  };
  const remember = (key: string, value: string) => {
    try {
      localStorage.setItem(storedAs(key), value);
    } catch {
      // Storage can be blocked even when reading worked.
    }
  };
  const forget = (key: string) => {
    try {
      localStorage.removeItem(storedAs(key));
    } catch {
      // Storage may be read-only.
    }
  };
  const wideAvailable = !!game.wideView;
  const fixedView = wideAvailable ? /^(\d+)x(\d+)$/.exec(query.get("view") ?? "") : null;
  const unexploredChosen = query.get("unexplored") ?? remembered("unexplored");
  const panelRightChosen = query.get("panelright") ?? remembered("panelright");
  // Older versions stored one zoom value for every game.
  const zoomChosen = remembered("zoom") ?? sharedZoom();
  const settings: Record<string, string> = {
    view: !wideAvailable ? "original" : fixedView ? fixedView[0] : oneOf(query.get("view") ?? remembered("view"), values(VIEW), "fill"),
    zoom: !wideAvailable ? "0" : oneOf(zoomChosen, values(ZOOM), "0"),
    worldZoom: !wideAvailable ? "off" : oneOf(query.get("worldzoom") ?? remembered("worldZoom"), values(OFF_ON), "off"),
    worldZoomLevel: !wideAvailable
      ? WORLD_ZOOM_DEFAULT
      : oneOf(query.get("worldzoomlevel") ?? remembered("worldZoomLevel"), values(ZOOM_STEPS), WORLD_ZOOM_DEFAULT),
    scaling: oneOf(remembered("scaling"), values(SCALING), "fit"),
    shape: oneOf(query.get("shape") ?? remembered("shape"), values(SHAPES), SHAPE_DEFAULT),
    panels: oneOf(remembered("panels"), values(PANELS), "edges"),
    // Unexplored areas start visible unless the game's rules set unexploredShownByDefault to false.
    unexplored: oneOf(unexploredChosen, values(OFF_ON), "on"),
    panelright: oneOf(panelRightChosen, values(OFF_ON), "off"),
    sprites: oneOf(remembered("sprites"), values(SPRITES), "console"),
    filter: oneOf(remembered("filter"), values(FILTERS), FILTER_DEFAULT),
    effect: oneOf(remembered("effect"), values(EFFECTS), EFFECT_DEFAULT),
    strength: oneOf(remembered("strength"), values(STRENGTHS), STRENGTH_DEFAULT),
    volume: oneOf(query.get("volume") ?? remembered("volume"), values(VOLUME), "0.5"),
    fastSpeed: oneOf(remembered("fastSpeed"), values(FAST_SPEEDS), FAST_DEFAULT),
    fastButton: oneOf(remembered("fastButton"), values(FAST_BUTTON), game.speedSteps ? "steps" : "hold"),
    slowdown: oneOf(remembered("slowdown"), values(OFF_ON), "on"),
    gameSpeed: oneOf(remembered("gameSpeed"), values(GAME_SPEEDS), GAME_DEFAULT),
    cpuSpeed: oneOf(remembered("cpuSpeed"), values(CPU_SPEEDS), CPU_DEFAULT),
    console: oneOf(query.get("console") ?? remembered("console"), values(CONSOLE_CHOICES), "auto"),
    touch: oneOf(query.get("touch") ?? remembered("touch"), values(TOUCH), "auto"),
    skipOpening: oneOf(remembered("skipOpening"), values(OFF_ON), "off"),
    // A touchscreen alone is insufficient on a PC with a mouse as its primary pointer.
    menuinput: oneOf(
      query.get("menuinput") ?? remembered("menuinput"),
      values(OFF_ON),
      game.menuInput?.typingOnly ||
        (game.menuInput?.onWithTouch && typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches)
        ? "on"
        : "off",
    ),
    typebar: oneOf(query.get("typebar") ?? remembered("typebar"), values(OFF_ON), "on"),
    rewind: oneOf(rewindStored(remembered("rewind")), values(REWIND_CHOICES), REWIND_DEFAULT),
    // Autosaves default on because their rotation never replaces a numbered slot.
    autosave: oneOf(remembered("autosave"), values(AUTOSAVE_CHOICES), AUTOSAVE_DEFAULT),
    // Leave both off to preserve the cartridge's normal startup and shutdown.
    exitsave: oneOf(remembered("exitsave"), values(OFF_ON), "off"),
    exitload: oneOf(remembered("exitload"), values(OFF_ON), "off"),
    // F5 and F8 share the last slot saved or loaded.
    slot: oneOf(
      remembered("slot"),
      Array.from({ length: SLOT_COUNT }, (_, n) => String(n)),
      "0",
    ),
    companion: "hidden",
    log: oneOf(remembered("log"), values(OFF_ON), "off"),
    input: oneOf(remembered("input"), values(OFF_ON), "off"),
    fps: oneOf(remembered("fps"), values(OFF_ON), "off"),
    compiledRaster: oneOf(remembered("compiledRaster"), values(OFF_ON), "on"),
    expRaster: oneOf(remembered("expRaster"), values(OFF_ON), experimentalDefault),
    expCpu: oneOf(remembered("expCpu"), values(OFF_ON), experimentalDefault),
    expGpu: oneOf(remembered("expGpu"), values(OFF_ON), experimentalDefault),
    markbutton: oneOf(remembered("markbutton"), values(OFF_ON), "off"),
    // On by default: at a small zoom the software renderer would work out some two million pixels a frame.
    // Use software if WebGL2 is unavailable or its context is lost.
    gpu: oneOf(query.get("gpu") === "1" ? "on" : query.get("gpu") === "0" ? "off" : remembered("gpu"), values(OFF_ON), "on"),
  };
  // A Tweak and its sub-options share one storage key.
  const houseRules = game.houseRules ?? [];
  for (const rule of houseRules) {
    const allowed = ["off", "on", ...(rule.more ?? []).map((m) => m.value)];
    settings[`house.${rule.id}`] = loadedHouseValue(query.get(`house.${rule.id}`), remembered(`house.${rule.id}`), allowed);
  }
  // A game's own defaults (GameModule.settingDefaults) for what the player has not chosen; ?key= for checks still wins.
  for (const [key, value] of Object.entries(game.settingDefaults ?? {}))
    if (key in settings && (key === "zoom" ? zoomChosen : remembered(key)) === null && query.get(key) === null) settings[key] = value;
  // Settings owned by the page around the player (PlayerPlace.extraSettings): kept here, told there.
  const extraSettings = (place.extraSettings ?? []).filter((extra) => !(extra.key in settings));
  for (const extra of extraSettings) {
    settings[extra.key] = oneOf(remembered(extra.key), values(extra.choices), extra.normal);
    extra.changed(settings[extra.key]);
  }
  const viewChoices = fixedView ? [...VIEW, { value: fixedView[0], label: fixedView[0] }] : VIEW;
  return {
    remembered,
    remember,
    forget,
    settings,
    wideAvailable,
    unexploredChosen,
    panelRightChosen,
    houseRules,
    extraSettings,
    viewChoices,
  };
}
