import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, openSync, readFileSync, readSync, closeSync, statSync } from "node:fs";
import { buildScript, buttonMask, Genesis, masksPerFrame, namesPerFrame } from "../src/index.ts";
import type { InputScript } from "../src/index.ts";

/** A 64 KB cartridge of our own: vectors, then `words` at $200. Handlers default to an endless loop. */
function cart(words: number[], vectors: Record<number, number> = {}): Uint8Array {
  const rom = new Uint8Array(0x10000);
  const w16 = (a: number, v: number) => {
    rom[a] = (v >> 8) & 0xff;
    rom[a + 1] = v & 0xff;
  };
  const w32 = (a: number, v: number) => {
    w16(a, v >>> 16);
    w16(a + 2, v & 0xffff);
  };
  w32(0, 0xffffff00);
  w32(4, 0x200);
  w16(0x1f0, 0x60fe); // bra.s to itself
  for (let v = 2; v < 64; v++) w32(v * 4, vectors[v] ?? 0x1f0);
  words.forEach((w, i) => {
    w16(0x200 + i * 2, w);
  });
  return rom;
}

const r16 = (m: Genesis, a: number) => (m.ram[a & 0xffff] << 8) | m.ram[(a + 1) & 0xffff];

test("work RAM is mirrored through $E00000-$FFFFFF and the cartridge is read-only", () => {
  const m = new Genesis(cart([0x60fe]));
  m.write16(0xe00010, 0x1234);
  assert.equal(m.read16(0xff0010), 0x1234);
  assert.equal(m.read8(0xf80011), 0x34);
  m.write16(0x000200, 0xffff);
  assert.equal(m.read16(0x000200), 0x60fe);
});

test("a pending line interrupt waits for the higher priority vertical interrupt", () => {
  const { cpu, vdp } = new Genesis(cart([0x60fe]));
  vdp.writeControl(0x8010); // enable line interrupts
  vdp.writeControl(0x8164); // enable vertical interrupts
  vdp.writeControl(0x8a00); // line interrupt every active line
  vdp.startLine(224, 0);
  vdp.raiseVint();
  vdp.startLine(0, 3420);
  assert.equal(cpu.irqLevel, 6);
  vdp.irqAck();
  assert.equal(cpu.irqLevel, 4);
  vdp.irqAck();
  assert.equal(cpu.irqLevel, 0);
});

test("the vertical interrupt arrives once per frame", () => {
  // Main: enable the interrupt in the video chip, lower the CPU mask, idle.
  // Handler at $300: addq.w #1,$FF8000 ; rte
  const rom = cart([0x33fc, 0x8164, 0x00c0, 0x0004, 0x46fc, 0x2000, 0x60fe], { 30: 0x300 });
  rom.set([0x52, 0x78, 0x80, 0x00, 0x4e, 0x73], 0x300);
  const m = new Genesis(rom);
  for (let f = 0; f < 6; f++) m.runFrame();
  assert.equal(r16(m, 0x8000), 6);
  assert.equal(m.cpu.halted, false);
});

test("a tight loop loses about 1.5% of its time to memory-refresh pauses, as in the reference", () => {
  // moveq #0,d0 ; movea.l #$FFFF8000,a6 ; loop: move.l d0,-(a6) ; addq.l #1,d7 ; bra.s loop  (30 cycles)
  const words = [0x7000, 0x2c7c, 0xffff, 0x8000, 0x2d00, 0x5287, 0x60fa];
  const count = (refresh: boolean) => {
    const m = new Genesis(cart(words), { refresh });
    m.runFrame();
    const before = m.cpu.r[7];
    m.runFrame();
    return m.cpu.r[7] - before;
  };
  const without = count(false);
  const withPauses = count(true);
  // One frame is 262 lines of 3420 master clocks, 7 per CPU cycle: 128,005.7 cycles.
  assert.ok(Math.abs(without - 128005.7 / 30) <= 1, `without pauses: ${without}`);
  // A pause of 2 cycles falls due every 128 cycles, at the next instruction boundary.
  const ratio = without / withPauses;
  assert.ok(ratio > 1.0145 && ratio < 1.016, `slow-down ${ratio}`);
});

test("the Z80 bus is granted only when it is requested and the Z80 is out of reset", () => {
  const m = new Genesis(cart([0x60fe]));
  assert.equal(m.read8(0xa11100) & 1, 1);
  m.write16(0xa11100, 0x0100);
  assert.equal(m.read8(0xa11100) & 1, 1); // still held in reset
  m.write16(0xa11200, 0x0100);
  assert.equal(m.read8(0xa11100) & 1, 0);
  m.write8(0xa00010, 0x5a);
  assert.equal(m.read8(0xa00010), 0x5a);
  m.write16(0xa11100, 0x0000);
  assert.equal(m.read8(0xa11100) & 1, 1);
});

test("a 3-button pad answers both halves of its select line, active low", () => {
  const m = new Genesis(cart([0x60fe]));
  assert.equal(m.read8(0xa10001), 0xa0); // version: overseas, 60 Hz, no expansion
  m.write8(0xa10009, 0x40); // select line is an output
  m.write8(0xa10003, 0x40);
  assert.equal(m.read8(0xa10003) & 0x7f, 0x7f); // nothing held
  m.setButtons(0, buttonMask("A+Right+C"));
  assert.equal(m.read8(0xa10003) & 0x3f, 0x3f & ~0x28); // C and Right
  m.write8(0xa10003, 0x00);
  assert.equal(m.read8(0xa10003) & 0x30, 0x20); // A held (bit 4 low), Start not
  assert.equal(m.read8(0xa10005) & 0x7f, 0x7f); // second pad idle
});

test("the video chip stores registers, video memory, palette and scroll memory", () => {
  const m = new Genesis(cart([0x60fe]));
  m.write16(0xc00004, 0x8104); // mode 5
  m.write16(0xc00004, 0x8f02); // step 2 per access
  m.write16(0xc00004, 0x4000 | 0x1234);
  m.write16(0xc00004, 0x0000); // write video memory at $1234
  m.write16(0xc00000, 0xcafe);
  m.write16(0xc00000, 0xbeef);
  assert.deepEqual([...m.vdp.vram.slice(0x1234, 0x1238)], [0xca, 0xfe, 0xbe, 0xef]);
  m.write16(0xc00004, 0x1234);
  m.write16(0xc00004, 0x0000); // read video memory at $1234
  assert.equal(m.read16(0xc00000), 0xcafe);
  m.write16(0xc00004, 0xc002);
  m.write16(0xc00004, 0x0000); // palette entry 1
  m.write16(0xc00000, 0xffff);
  assert.equal(m.vdp.cram[1], 0x0eee);
  assert.equal(m.vdp.reg[15], 2);
});

test("DMA fill and DMA from RAM put the right bytes in video memory", () => {
  const m = new Genesis(cart([0x60fe]));
  for (const w of [0x8114, 0x8f01, 0x9310, 0x9400, 0x9780]) m.write16(0xc00004, w); // DMA on, step 1, length 16, fill
  m.write16(0xc00004, 0x4000 | 0x2000);
  m.write16(0xc00004, 0x0080);
  m.write16(0xc00000, 0xab00);
  // Step 1: the first word lands on the even pair, then 16 fill bytes follow, each written to
  // the other byte of its pair (address XOR 1), so the run ends at $2011.
  assert.equal(m.vdp.vram[0x2003], 0xab);
  assert.equal(m.vdp.vram[0x2011], 0xab);
  assert.equal(m.vdp.vram[0x2010], 0x00);
  assert.equal(m.vdp.vram[0x2013], 0x00);
  // Copy 4 words from RAM $FF9000 to video memory $3000.
  for (let i = 0; i < 8; i++) m.ram[0x9000 + i] = 0x10 + i;
  for (const w of [
    0x8f02,
    0x9304,
    0x9400,
    0x9500 | ((0xff9000 >> 1) & 0xff),
    0x9600 | ((0xff9000 >> 9) & 0xff),
    0x9700 | ((0xff9000 >> 17) & 0x7f),
  ])
    m.write16(0xc00004, w);
  m.write16(0xc00004, 0x4000 | 0x3000);
  m.write16(0xc00004, 0x0080);
  assert.deepEqual([...m.vdp.vram.slice(0x3000, 0x3008)], [0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17]);
});

test("writes to video memory while the picture is drawn are limited by the write queue", () => {
  // Enable or disable the display, then: loop: move.l d0,($C00000).l ; addq.l #1,d7 ; bra.s loop
  const program = (reg1: number) => [
    0x33fc,
    reg1,
    0x00c0,
    0x0004,
    0x33fc,
    0x8c81,
    0x00c0,
    0x0004,
    0x23fc,
    0x4000,
    0x0000,
    0x00c0,
    0x0004,
    0x7000,
    0x23c0,
    0x00c0,
    0x0000,
    0x5287,
    0x60f6,
  ];
  const loops = (reg1: number) => {
    const m = new Genesis(cart(program(reg1)));
    m.runFrame();
    const before = m.cpu.r[7];
    m.runFrame();
    return m.cpu.r[7] - before;
  };
  const displayOff = loops(0x8104);
  const displayOn = loops(0x8144);
  assert.ok(displayOff > 3000, `display off: ${displayOff}`);
  // 18 access slots per line, two per word, two words per loop: about 4.5 loops per picture line.
  assert.ok(displayOn < displayOff / 2 && displayOn > 1200, `display on: ${displayOn}`);
});

test("button scripts expand to per-frame masks and names", () => {
  const script = buildScript(
    [
      { wait: 5, buttons: "A" },
      { wait: 2, buttons: "Up+A", hold: 2 },
    ],
    3,
  );
  assert.equal(script.frames, 5 + 3 + 2 + 2 + 3);
  const masks = masksPerFrame(script);
  assert.equal(masks[4], 0);
  assert.equal(masks[5], buttonMask("A"));
  assert.equal(masks[7], buttonMask("A"));
  assert.equal(masks[8], 0);
  assert.equal(masks[10], buttonMask(["Up", "A"]));
  const names = namesPerFrame(script);
  assert.equal(names[5], "A");
  assert.equal(names[10], "Up+A");
  assert.equal(names[12], "");
  assert.throws(() => buttonMask("Select"));
});

// Golden check against BizHawk, only where the user's ROM and a recorded reference exist
// (both are local and gitignored; the "boot" script records one).
test("work RAM matches the recorded BizHawk reference frame for frame", (t) => {
  const refPath = localPath("runtime/boot.ref.bin");
  const scriptPath = localPath("runtime/boot.script.json");
  const cfgPath = localPath("config.json");
  if (!existsSync(refPath) || !existsSync(scriptPath) || !existsSync(cfgPath)) {
    t.skip("no local reference recording");
    return;
  }
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  if (!cfg.romPath || !existsSync(cfg.romPath)) {
    t.skip("no local ROM");
    return;
  }
  const script: InputScript = JSON.parse(readFileSync(scriptPath, "utf8"));
  const masks = masksPerFrame(script);
  // With sound: the Z80's use of the cartridge's bus costs the 68000 time, so the 68000 side
  // matches the reference only when the Z80 and the FM chip's timers run too.
  const m = new Genesis(new Uint8Array(readFileSync(cfg.romPath)), { sound: true });
  const fd = openSync(refPath, "r");
  const ref = new Uint8Array(0x10000);
  const frames = Math.min(script.frames, Math.floor(statSync(refPath).size / 0x10000), 3000);
  try {
    for (let f = 0; f < frames; f++) {
      m.setButtons(0, masks[f]);
      m.runFrame();
      if (f % 25 === 24 || f === frames - 1) {
        readSync(fd, ref, 0, 0x10000, f * 0x10000);
        let differing = 0;
        for (let i = 0; i < 0x10000; i++) if (ref[i] !== m.ram[i]) differing++;
        assert.equal(differing, 0, `frame ${f}: ${differing} bytes differ`);
      }
    }
  } finally {
    closeSync(fd);
  }
});

import { createHash } from "node:crypto";
import { decodeState, encodeState, headerSaveMemory, readCartridge, type Renderer, saveMemorySize, SCREEN_WIDTH } from "../src/index.ts";
import type { MachineState } from "../src/index.ts";
import { decodePng, encodePng } from "../src/cli/png.ts";
import { localPath } from "../../games/shared/localdata.ts";

const digest = (m: Genesis) => createHash("sha256").update(m.ram).update(m.vdp.vram).digest("hex");

/** A program that keeps changing RAM and video memory: interrupt counter plus a write loop. */
function busyCart(): Uint8Array {
  const rom = cart(
    [
      0x33fc,
      0x8164,
      0x00c0,
      0x0004, // display and vertical interrupt on
      0x33fc,
      0x8f02,
      0x00c0,
      0x0004, // step 2
      0x46fc,
      0x2000, // interrupts on
      0x23fc,
      0x4000,
      0x0000,
      0x00c0,
      0x0004, // write video memory from 0
      0x5240,
      0x33c0,
      0x00c0,
      0x0000,
      0x31c0,
      0x9000,
      0x60f2, // loop: addq #1,d0 ; move d0,data ; move d0,$9000 ; bra
    ],
    { 30: 0x300 },
  );
  rom.set([0x52, 0x78, 0x80, 0x00, 0x4e, 0x73], 0x300);
  return rom;
}

test("a snapshot restores the machine exactly, also through bytes and into a new machine", () => {
  const rom = busyCart();
  const m = new Genesis(rom);
  for (let f = 0; f < 4; f++) m.runFrame();
  const state = m.snapshot();
  const bytes = encodeState(state);
  for (let f = 0; f < 5; f++) m.runFrame();
  const later = digest(m);
  const laterRegs = [...m.cpu.r, m.cpu.pc, m.cpu.getSR(), m.cpu.cycles].join(",");

  m.restore(state);
  for (let f = 0; f < 5; f++) m.runFrame();
  assert.equal(digest(m), later);
  assert.equal([...m.cpu.r, m.cpu.pc, m.cpu.getSR(), m.cpu.cycles].join(","), laterRegs);

  const fresh = new Genesis(rom);
  fresh.restore(decodeState(bytes) as MachineState);
  for (let f = 0; f < 5; f++) fresh.runFrame();
  assert.equal(digest(fresh), later);
  assert.throws(() => decodeState(new Uint8Array(16)));
  assert.throws(() => decodeState(bytes.subarray(0, bytes.length - 1)), /cut short/);
});

/** Writes a save-memory declaration into a test cartridge's header: "RA", type, $20, first and last address. */
function declareSave(rom: Uint8Array, type: number, start: number, end: number): Uint8Array {
  rom.set([0x52, 0x41, type, 0x20], 0x1b0);
  new DataView(rom.buffer).setUint32(0x1b4, start);
  new DataView(rom.buffer).setUint32(0x1b8, end);
  return rom;
}

test("the header's save-memory declaration is read: range, which bytes answer, battery", () => {
  assert.equal(headerSaveMemory(cart([0x60fe])), null);
  assert.deepEqual(headerSaveMemory(declareSave(cart([0x60fe]), 0xf8, 0x200001, 0x203fff)), {
    start: 0x200001,
    end: 0x203fff,
    lane: "odd",
    battery: true,
  });
  assert.deepEqual(headerSaveMemory(declareSave(cart([0x60fe]), 0xf0, 0x200000, 0x20fffe)), {
    start: 0x200000,
    end: 0x20fffe,
    lane: "even",
    battery: true,
  });
  assert.deepEqual(headerSaveMemory(declareSave(cart([0x60fe]), 0xa0, 0x200000, 0x2003ff)), {
    start: 0x200000,
    end: 0x2003ff,
    lane: "both",
    battery: false,
  });
  // 8 KB on one lane of 16 KB of addresses; 64 KB on every byte.
  assert.equal(saveMemorySize({ start: 0x200001, end: 0x203fff, lane: "odd", battery: true }), 0x2000);
  assert.equal(saveMemorySize({ start: 0x200000, end: 0x20ffff, lane: "both", battery: true }), 0x10000);
  // A declaration that cannot be true is taken as none: backwards, on the wrong lane, too big.
  assert.equal(headerSaveMemory(declareSave(cart([0x60fe]), 0xf8, 0x203fff, 0x200001)), null);
  assert.equal(headerSaveMemory(declareSave(cart([0x60fe]), 0xf8, 0x200000, 0x203fff)), null);
  assert.equal(headerSaveMemory(declareSave(cart([0x60fe]), 0xe0, 0x200000, 0x3fffff)), null);
  const described = readCartridge(declareSave(cart([0x60fe]), 0xf8, 0x200001, 0x203fff));
  assert.equal(described.save!.lane, "odd");
  // A game module can overrule the header, either way.
  assert.equal(readCartridge(declareSave(cart([0x60fe]), 0xf8, 0x200001, 0x203fff), { save: null }).save, null);
  assert.equal(
    readCartridge(cart([0x60fe]), { save: { start: 0x200001, end: 0x203fff, lane: "odd", battery: true } }).save!.start,
    0x200001,
  );
});

test("save memory on odd bytes answers there only, starts as $FF, and comes back from earlier contents", () => {
  const plainRom = cart([0x60fe]);
  const plain = new Genesis(plainRom);
  plain.write8(0x200001, 0x77);
  assert.equal(plain.read8(0x200001), plainRom[1]); // no save memory declared: the cartridge image repeats there
  assert.equal(plain.battery, null);
  assert.equal(plain.cartridge.save, null);

  const rom = declareSave(cart([0x60fe]), 0xf8, 0x200001, 0x203fff);
  const m = new Genesis(rom);
  assert.equal(m.battery!.length, 0x2000);
  assert.equal(m.read8(0x200001), 0xff);
  assert.equal(m.batteryDirty, false);
  m.write8(0x200001, 0x77);
  m.write8(0x200002, 0x55); // even address: not wired
  m.write16(0x203ffe, 0x1234); // low byte goes to $203FFF
  assert.equal(m.read8(0x200001), 0x77);
  assert.equal(m.read8(0x200002), 0xff);
  assert.equal(m.read16(0x200000), 0xff77); // the byte that is not wired reads $FF
  assert.equal(m.read8(0x200000), 0xff); // read alone too: the cartridge sees no A0, so a byte read selects the whole word
  assert.equal(m.battery![0], 0x77);
  assert.equal(m.battery![0x1fff], 0x34);
  assert.equal(m.batteryDirty, true);
  assert.equal(m.batteryWrites, 2);
  // Just past the end of the chip the cartridge image answers again.
  assert.equal(m.read8(0x204001), rom[0x4001]);
  const again = new Genesis(rom, { battery: m.battery! });
  assert.equal(again.read8(0x203fff), 0x34);
  // Left unconnected on request (how a run is compared with a reference that has none).
  assert.equal(new Genesis(rom, { battery: false }).battery, null);
});

test("save memory on even bytes, and on every byte, follows its declaration", () => {
  const even = new Genesis(declareSave(cart([0x60fe]), 0xf0, 0x200000, 0x2007fe));
  assert.equal(even.battery!.length, 0x400);
  even.write16(0x200010, 0xabcd); // high byte is the even one
  assert.equal(even.battery![8], 0xab);
  assert.equal(even.read16(0x200010), 0xabff);
  even.write8(0x200011, 0x99);
  assert.equal(even.read8(0x200011), 0xff);
  assert.equal(even.read8(0x2007ff), 0xff); // the odd byte of the chip's last word, as read16 gives it

  const both = new Genesis(declareSave(cart([0x60fe]), 0xe0, 0x200000, 0x2003ff));
  assert.equal(both.battery!.length, 0x400);
  both.write16(0x200020, 0xbeef);
  both.write8(0x2003ff, 0x42);
  assert.equal(both.read16(0x200020), 0xbeef);
  assert.equal(both.battery![0x3ff], 0x42);
});

test("save memory is part of a saved state, and a cartridge whose ROM covers its addresses has it behind a switch", () => {
  const rom = declareSave(cart([0x60fe]), 0xf8, 0x200001, 0x203fff);
  const m = new Genesis(rom);
  m.write8(0x200101, 0x5a);
  const state = decodeState(encodeState(m.snapshot())) as MachineState;
  m.write8(0x200101, 0x00);
  m.restore(state);
  assert.equal(m.read8(0x200101), 0x5a);

  const big = new Uint8Array(0x400000);
  big.set(declareSave(cart([0x60fe]), 0xf8, 0x200001, 0x203fff));
  const overlapped = new Genesis(big);
  // The ROM is in place until the game sets the switch (test/saveswitch.test.ts has the rest).
  assert.equal(overlapped.saveSwitch, true);
  assert.equal(overlapped.battery!.length, 0x2000);
  assert.equal(overlapped.read8(0x200101), big[0x200101]);
});

test("the renderer draws planes, scroll, sprites and priority", () => {
  const m = new Genesis(cart([0x60fe]), { render: true });
  const r = m.renderer as Renderer;
  const ctl = (w: number) => m.write16(0xc00004, w);
  const at = (addr: number, code: number) => {
    ctl(code | (addr & 0x3fff));
    ctl(addr >> 14);
  };
  // Mode 5, display on, 40 columns, step 2, plane A at $C000, plane B at $E000, sprites at $F800, scroll table at $FC00.
  for (const w of [0x8004, 0x8144, 0x8c81, 0x8f02, 0x8230, 0x8407, 0x857c, 0x8d3f, 0x9001, 0x8700]) ctl(w);
  // Palette 0: colour 1 red, colour 2 green. Palette 1: colour 1 blue.
  at(0x0002, 0xc000);
  m.write16(0xc00000, 0x000e);
  m.write16(0xc00000, 0x00e0);
  at(0x0022, 0xc000);
  m.write16(0xc00000, 0x0e00);
  // Tile 1: all colour 1. Tile 2: all colour 2.
  at(32, 0x4000);
  for (let i = 0; i < 16; i++) m.write16(0xc00000, 0x1111);
  for (let i = 0; i < 16; i++) m.write16(0xc00000, 0x2222);
  // Plane B, cell (0,0): tile 2 (green). Plane A, cell (1,0): tile 1 (red).
  at(0xe000, 0x4000);
  m.write16(0xc00000, 0x0002);
  at(0xc002, 0x4000);
  m.write16(0xc00000, 0x0001);
  // One 8x8 sprite at screen (4,4): tile 1 with palette 1 (blue), low priority, end of list.
  at(0xf800, 0x4000);
  for (const w of [128 + 4, 0x0000, 0x2001, 128 + 4]) m.write16(0xc00000, w);

  const px = (x: number, y: number) => {
    const v = r.pixels[y * SCREEN_WIDTH + x];
    return [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff].join(",");
  };
  r.renderLine(0);
  r.renderLine(5);
  assert.equal(px(0, 0), "0,238,0"); // plane B
  assert.equal(px(8, 0), "238,0,0"); // plane A
  assert.equal(px(16, 0), "0,0,0"); // backdrop
  assert.equal(px(5, 5), "0,0,238"); // sprite over plane B
  assert.equal(px(2, 5), "0,238,0");
  // Give plane B's tile priority: it now covers the low-priority sprite.
  at(0xe000, 0x4000);
  m.write16(0xc00000, 0x8002);
  r.renderLine(5);
  assert.equal(px(5, 5), "0,238,0");
  // Scroll plane A right by 4 pixels: its tile now starts at x = 12.
  at(0xfc00, 0x4000);
  m.write16(0xc00000, 0x0004);
  r.renderLine(0);
  assert.equal(px(8, 0), "0,0,0");
  assert.equal(px(12, 0), "238,0,0");
});

test("PNG files written by the tools read back unchanged", () => {
  const rgba = new Uint8Array(4 * 6 * 3);
  for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 37) & 0xff;
  const back = decodePng(encodePng({ width: 6, height: 3, rgba }));
  assert.equal(back.width, 6);
  assert.deepEqual([...back.rgba], [...rgba]);
});

test("the picture matches a BizHawk screenshot pixel for pixel", (t) => {
  const shot = localPath("shots/boot_ref_900.png");
  const cfgPath = localPath("config.json");
  if (!existsSync(shot) || !existsSync(cfgPath)) {
    t.skip("no local screenshot");
    return;
  }
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  if (!cfg.romPath || !existsSync(cfg.romPath)) {
    t.skip("no local ROM");
    return;
  }
  // The screenshot is BizHawk's picture of frame 900 of the "boot" button script (taken with
  // record-ref.ts --shots 900). The Z80 runs too: the 68000's timing depends on it.
  const scriptPath = localPath("runtime/boot.script.json");
  if (!existsSync(scriptPath)) {
    t.skip("no local button script");
    return;
  }
  const masks = masksPerFrame(JSON.parse(readFileSync(scriptPath, "utf8")) as InputScript);
  const m = new Genesis(new Uint8Array(readFileSync(cfg.romPath)), { render: true, sound: true });
  for (let f = 0; f <= 900; f++) {
    m.setButtons(0, masks[f] ?? 0);
    m.runFrame();
  }
  const ref = decodePng(new Uint8Array(readFileSync(shot)));
  // The picture is as wide as the video mode: 256 or 320.
  assert.deepEqual([m.renderer!.outWidth, m.renderer!.outHeight], [ref.width, ref.height]);
  const ours = new Uint8Array(m.renderer!.pixels.buffer, m.renderer!.pixels.byteOffset, m.renderer!.pixels.byteLength);
  let differing = 0;
  for (let i = 0; i < ref.width * ref.height; i++) {
    if (ours[i * 4] !== ref.rgba[i * 4] || ours[i * 4 + 1] !== ref.rgba[i * 4 + 1] || ours[i * 4 + 2] !== ref.rgba[i * 4 + 2]) differing++;
  }
  assert.equal(differing, 0);
});

test("the per-line sprite limit can be turned off", () => {
  const m = new Genesis(cart([0x60fe]), { render: true });
  const r = m.renderer as Renderer;
  const ctl = (w: number) => m.write16(0xc00004, w);
  const at = (addr: number, code: number) => {
    ctl(code | (addr & 0x3fff));
    ctl(addr >> 14);
  };
  // Mode 5, display on, 40 columns, step 2, sprites at $F800.
  for (const w of [0x8004, 0x8144, 0x8c81, 0x8f02, 0x8230, 0x8407, 0x857c, 0x8d3f, 0x9001, 0x8700]) ctl(w);
  // Palette 1, colour 1: blue. Tile 1: all colour 1.
  at(0x0022, 0xc000);
  m.write16(0xc00000, 0x0e00);
  at(32, 0x4000);
  for (let i = 0; i < 16; i++) m.write16(0xc00000, 0x1111);
  // 21 sprites of 8 by 8 on the top line, side by side, each linked to the next.
  at(0xf800, 0x4000);
  for (let n = 0; n < 21; n++) for (const w of [128, n === 20 ? 0 : n + 1, 0x2001, 128 + n * 8]) m.write16(0xc00000, w);

  const blue = (x: number) => ((r.pixels[x] >> 16) & 0xff) === 238;
  r.renderLine(0);
  assert.equal(blue(19 * 8), true); // the 20th is drawn
  assert.equal(blue(20 * 8), false); // the 21st is dropped, as on the console
  r.spriteLimit = false;
  r.renderLine(0);
  assert.equal(blue(20 * 8), true);
});

test("processor speed: more instructions per frame when raised, none of it in saved state", () => {
  // Main: addq.l #1,$FF8000 ; bra.s back. Counts loop turns; nothing else runs.
  const program = [0x52b9, 0x00ff, 0x8000, 0x60f8];
  const turns = (speed: number) => {
    const m = new Genesis(cart(program));
    m.cpuSpeed = speed;
    for (let f = 0; f < 10; f++) m.runFrame();
    return { count: ((m.ram[0x8000] << 24) | (m.ram[0x8001] << 16) | (m.ram[0x8002] << 8) | m.ram[0x8003]) >>> 0, state: m.snapshot() };
  };
  const one = turns(1);
  const two = turns(2);
  const half = turns(1.5);
  // Twice the speed: very nearly twice the turns (the refresh pauses are not shortened).
  assert.ok(two.count > one.count * 1.95 && two.count < one.count * 2.05, `${one.count} vs ${two.count}`);
  assert.ok(half.count > one.count * 1.45 && half.count < one.count * 1.55, `${one.count} vs ${half.count}`);
  // The setting is the player's, not the console's: a snapshot does not hold it.
  assert.equal("cpuSpeed" in one.state, false);
  assert.equal(JSON.stringify(Object.keys(one.state)), JSON.stringify(Object.keys(two.state)));
  // Left at 1, the machine is the same as one that never heard of the setting.
  const plain = new Genesis(cart(program));
  for (let f = 0; f < 10; f++) plain.runFrame();
  assert.deepEqual(plain.snapshot(), one.state);
});
