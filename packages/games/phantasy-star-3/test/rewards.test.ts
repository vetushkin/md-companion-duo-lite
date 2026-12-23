// Battle rewards (houserules.ts) in a battle won by buttons, and objects beyond the console's
// picture drawn in the wide view's margins (sprites.ts, wideview.ts). Both need the ROM and the
// saved positions, and are skipped without them.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Genesis, buttonMask } from "../../../machine/src/genesis.ts";
import type { MachineState } from "../../../machine/src/genesis.ts";
import type { RomPatch } from "../../../machine/src/patch.ts";
import { decodeState } from "../../../machine/src/state.ts";
import { masksPerFrame } from "../../../machine/src/script.ts";
import { drawWide } from "../../../wideview/render.ts";
import { findGames } from "../../library.ts";
import { localPath } from "../../shared/localdata.ts";
import { u16, u32 } from "../../shared/bytes.ts";
import { REWARDS_X15, REWARDS_X2, REWARDS_X3 } from "../houserules.ts";
import { wideView } from "../wideview.ts";

const found = findGames().find((g) => g.known.game.id === "phantasy-star-3");
const rom = found ? new Uint8Array(readFileSync(found.path)) : null;
const statePath = (name: string) => localPath(`states/phantasy-star-3/${name}.state`);
const noState = (name: string) =>
  !found ? "no Phantasy Star III ROM found" : existsSync(statePath(name)) ? false : `no saved position ${name}`;
const load = (name: string) => decodeState(new Uint8Array(readFileSync(statePath(name)))) as MachineState;

const SCENE = 0xd022;
const BATTLE = 562;
const ROUTINE = 0xd284;
const COMMAND_CROSS = 0x24;
const CURSOR = 0xd28c;
const MONEY = 0xc040;
const LEADER_EXP = 0xc0bc;

test("a battle won by buttons pays Normal times the multiplier", { skip: noState("battle-knife-held") }, () => {
  const start = load("battle-knife-held");
  const C = buttonMask("C");
  const run = (patch: RomPatch | null) => {
    const m = new Genesis(rom!, {});
    m.restore(start);
    if (patch) assert.equal(m.applyPatch(patch), "done");
    const exp0 = u16(m.ram, LEADER_EXP);
    const money0 = u32(m.ram, MONEY);
    // Fight (the cursor's first place) each round, and C now and then to move the text on, until the field is back.
    while (m.frame < start.frame + 3000 && !(u16(m.ram, SCENE) !== BATTLE && u16(m.ram, ROUTINE) >= 0xff00)) {
      const cross = u16(m.ram, ROUTINE) === COMMAND_CROSS && m.ram[CURSOR] === 1;
      m.setButtons(0, (cross ? m.frame % 16 < 4 : m.frame % 30 < 3) ? C : 0);
      m.runFrame();
    }
    assert.equal(u16(m.ram, SCENE), 0, `${patch?.id ?? "normal"}: back on the open field`);
    assert.ok(u16(m.ram, 0xc0b2) > 0, `${patch?.id ?? "normal"}: the leader still stands`);
    return { exp: u16(m.ram, LEADER_EXP) - exp0, money: u32(m.ram, MONEY) - money0 };
  };
  const normal = run(null);
  assert.deepEqual(normal, { exp: 2, money: 2 });
  for (const [patch, times] of [
    [REWARDS_X15, 1.5],
    [REWARDS_X2, 2],
    [REWARDS_X3, 3],
  ] as const) {
    assert.deepEqual(run(patch), { exp: Math.floor(normal.exp * times), money: Math.floor(normal.money * times) }, patch.id);
  }
});

test("people beyond the console's picture in the first town are drawn in the margins, each in its own place", {
  skip: noState("town-people-in-margins"),
}, () => {
  const start = load("town-people-in-margins");
  const masks = masksPerFrame(JSON.parse(readFileSync(resolve(import.meta.dirname, "../scripts/field.script.json"), "utf8")));
  const make = (withObjects: boolean) => {
    const m = new Genesis(rom!, { render: drawWide });
    m.restore(start);
    const rules = wideView(m);
    rules.viewWidth = 640;
    rules.viewHeight = 360;
    if (!withObjects) rules.extra!.take = () => {};
    return { m, rules };
  };
  const a = make(true);
  const b = make(false);
  let drawnFrames = 0;
  for (let i = 0; i < 120; i++) {
    for (const t of [a, b]) {
      t.rules.beforeFrame();
      t.m.setButtons(0, masks[t.m.frame] ?? 0);
      t.m.runFrame();
    }
    const ra = a.m.renderer!;
    const rb = b.m.renderer!;
    assert.equal(u16(a.m.ram, SCENE), 118);
    assert.ok(ra.left + ra.right > 0, `the town is shown wider at frame ${a.m.frame}`);
    assert.equal(ra.outWidth, rb.outWidth);
    const W = ra.outWidth;
    const pa = new Uint32Array(ra.pixels.buffer, ra.pixels.byteOffset, W * ra.outHeight);
    const pb = new Uint32Array(rb.pixels.buffer, rb.pixels.byteOffset, W * ra.outHeight);
    const n = a.rules.extraCount;
    const e = a.rules.extraEntry;
    let diff = 0;
    for (let p = 0; p < pa.length; p++) {
      if (pa[p] === pb[p]) continue;
      diff++;
      const x = (p % W) - ra.left;
      const y = Math.floor(p / W) - ra.top;
      assert.ok(x < 0 || x >= 320 || y < 0 || y >= 224, `an added pixel inside the console's picture at ${x},${y}`);
      let inPiece = false;
      for (let k = 0; k < n && !inPiece; k++) {
        const [sx, sy, size] = [e[k * 4], e[k * 4 + 1], e[k * 4 + 2]];
        inPiece = x >= sx && x < sx + (((size >> 2) & 3) + 1) * 8 && y >= sy && y < sy + ((size & 3) + 1) * 8;
      }
      assert.ok(inPiece, `an added pixel at ${x},${y} belongs to no far object`);
    }
    if (diff) drawnFrames++;
  }
  assert.ok(drawnFrames > 100, `far objects drawn on ${drawnFrames} of 120 frames`);
});
