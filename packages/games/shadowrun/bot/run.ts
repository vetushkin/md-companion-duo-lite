// Follows the opening route (default) or the runners' route (`--route runners`) of route.ts headless from
// a saved position. Buttons only.
//
//   node packages/games/shadowrun/bot/run.ts [--route opening|runners] [--from <state>] [--to <step>]
//
// --route  which route to follow: opening (default) or runners (hires Ricky, saves runner-hired.state)
// --from a saved position on the first district's street (default
//          local/states/shadowrun/sr_o2.state: your own save there; none is supplied)
// --to     the last step to follow on the opening route (default 10)
// Output (gitignored, game data): local/bot/shadowrun/<name>.state and route.log.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Genesis } from "../../../machine/src/genesis.ts";
import type { MachineState } from "../../../machine/src/genesis.ts";
import { decodeState, encodeState } from "../../../machine/src/state.ts";
import { candidateFiles, findGamesIn, readConfig } from "../../library.ts";
import { cartridgeImage } from "../../romfile.ts";
import { Follower } from "./follow.ts";
import { encodePng } from "../../../machine/src/cli/png.ts";
import { REDMOND } from "./follow.ts";
import { TOUR, collectBelongings, earnBackRent, enterJackalsLantern, hireRicky, takeTaxi, taxiTo } from "./route.ts";
import { localPath, MAIN as LOCAL_MAIN } from "../../shared/localdata.ts";
import { drawWide } from "../../../wideview/render.ts";

export const ROOT = resolve(import.meta.dirname, "../../../..");
/** The checkout that holds the local folder: this one, or the main one above a worktree. */
export const MAIN = LOCAL_MAIN;

/** The Shadowrun ROM in the library, from this checkout's ROM folders or the main checkout's. */
export function shadowrunRom(): Uint8Array | null {
  for (const root of [ROOT, MAIN]) {
    const found = findGamesIn(candidateFiles(readConfig(root), root)).find((g) => g.known.game.id === "shadowrun");
    if (found) return cartridgeImage(new Uint8Array(readFileSync(found.path)));
  }
  return null;
}

/** A saved position by file name, from $SHADOWRUN_STATES, this checkout's local/states/shadowrun or the main one's. */
export function stateFile(file: string): string | undefined {
  return [process.env.SHADOWRUN_STATES, localPath("states/shadowrun")]
    .filter((d): d is string => !!d)
    .map((d) => join(d, file))
    .find((f) => existsSync(f));
}

export function startAt(rom: Uint8Array, file: string): Genesis {
  const machine = new Genesis(rom, { render: drawWide, sound: false, battery: true });
  machine.restore(decodeState(new Uint8Array(readFileSync(file))) as MachineState);
  return machine;
}

function option(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (import.meta.main) {
  const rom = shadowrunRom();
  const from = option("--from") ?? stateFile("sr_o2.state");
  if (!rom || !from) {
    console.log(!rom ? "no Shadowrun ROM found" : "no saved position (sr_o2.state)");
    process.exit(1);
  }
  const to = Number(option("--to") ?? 10);
  const route = option("--route") ?? "opening";
  const out = resolve(ROOT, "local/bot/shadowrun");
  mkdirSync(out, { recursive: true });
  const fw = new Follower(startAt(rom, from));
  const save = (name: string) => {
    writeFileSync(join(out, `${name}.state`), encodeState(fw.machine.snapshot()));
    fw.note(`saved ${name}.state`);
  };
  // The city map's district name as the taxi is called (the strip under the map), for the log.
  let ride = 0;
  const look = () => {
    const r = fw.machine.renderer!;
    const [x0, y0, w, h] = [50, 152, 220, 18];
    const px = new Uint8Array(r.pixels.buffer, r.pixels.byteOffset, r.pixels.byteLength);
    const crop = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) crop.set(px.subarray(((y0 + y) * r.outWidth + x0) * 4, ((y0 + y) * r.outWidth + x0 + w) * 4), y * w * 4);
    writeFileSync(join(out, `ride_${++ride}.png`), encodePng({ width: w, height: h, rgba: crop }));
  };
  const seen = new Set<number>([fw.area()]);
  const arrived = () => {
    fw.readOn();
    fw.wait(60);
    if (!seen.has(fw.area())) save(`district_${fw.area()}`);
    seen.add(fw.area());
  };
  // Steps 7 and 8 only while the back rent is unpaid (a start in another district skips them).
  const street = fw.area() === REDMOND;
  let ok = !street || ((to < 7 || earnBackRent(fw)) && (to < 8 || collectBelongings(fw)));
  if (route === "runners") {
    ok = ok && enterJackalsLantern(fw) && hireRicky(fw);
    if (ok) save("runner-hired");
  } else {
    // Step 9: Redmond to the next district on the city map; step 10: each other district in turn.
    if (ok && to >= 9) {
      ok = takeTaxi(fw, ["Left"], "9", look);
      if (ok) arrived();
    }
    for (const district of TOUR) {
      if (!ok || to < 10) break;
      ok = taxiTo(fw, district, look);
      if (ok) arrived();
    }
  }
  if (!ok) {
    save("stopped");
    if (fw.marked) writeFileSync(join(out, "stopped-step-start.state"), encodeState(fw.marked));
  }
  writeFileSync(join(out, "route.log"), fw.log.join("\n") + "\n");
  console.log(fw.log.join("\n"));
  process.exit(ok ? 0 : 2);
}
