import { test } from "node:test";
import assert from "node:assert/strict";
import { M68k } from "../src/m68k.ts";
import type { Bus } from "../src/m68k.ts";
import { Genesis } from "../src/genesis.ts";
import { encodeState } from "../src/state.ts";

class TraceBus implements Bus {
  readonly mem = new Uint8Array(0x10000);
  readonly trace: number[][] = [];
  read8(a: number) {
    this.trace.push([0, a]);
    return this.mem[a & 0xffff];
  }
  read16(a: number) {
    this.trace.push([1, a]);
    return (this.mem[a & 0xffff] << 8) | this.mem[(a + 1) & 0xffff];
  }
  write8(a: number, v: number) {
    this.trace.push([2, a, v]);
    this.mem[a & 0xffff] = v;
  }
  write16(a: number, v: number) {
    this.trace.push([3, a, v]);
    this.mem[a & 0xffff] = v >>> 8;
    this.mem[(a + 1) & 0xffff] = v;
  }
  setup(words: number[], value: number) {
    this.write16(2, 0x8000);
    this.write16(6, 0x1000);
    for (let vector = 2; vector < 64; vector++) this.write16(vector * 4 + 2, 0x2000);
    words.forEach((word, i) => {
      this.write16(0x1000 + i * 2, word);
    });
    this.write16(0x9000, value);
  }
}

test("specialized instructions match all state, extension bus reads, odd-address errors and writes", () => {
  const cases: number[][] = [];
  for (const address of [0x9000, 0x9001]) {
    cases.push([0x4a38, address], [0x4a39, 0xffff, address], [0x4a78, address], [0x4a79, 0xffff, address]);
    for (const imm of [0, 1, 0x7fff, 0x8000, 0xffff]) cases.push([0x0c78, imm, address], [0x0c79, imm, 0xffff, address]);
  }
  for (const opcode of [0x6602, 0x66ff, 0x66fe, 0x6702, 0x67ff, 0x67fe, 0x6600, 0x6700]) cases.push([opcode, 4]);
  for (let i = 0; i < 8; i++) cases.push([0x51c8 + i, 4], [0x51c8 + i, 3], [0x51c8 + i, 0xfffe]);

  for (const words of cases) {
    for (const value of [0, 1, 0x7f, 0x80, 0xff, 0x7fff, 0x8000, 0xffff]) {
      for (const ccr of [0, 0x1f]) {
        const run = (fast: boolean) => {
          const bus = new TraceBus();
          bus.setup(words, value);
          const cpu = new M68k(bus);
          cpu.fastDecode = fast;
          cpu.reset();
          for (let r = 0; r < 8; r++) cpu.r[r] = (0x1234 << 16) | value;
          cpu.setCCR(ccr);
          bus.trace.length = 0;
          cpu.step();
          return { state: cpu.snapshot(), trace: bus.trace, halted: cpu.halted, reason: cpu.haltReason, mid: cpu.midInstruction };
        };
        assert.deepEqual(run(true), run(false), `opcode ${words[0].toString(16)}, data ${value.toString(16)}, ccr ${ccr}`);
      }
    }
  }
});

test("specialized scheduler preserves video IRQs, refresh and exec hooks, with tracer and cpuSpeed fallback", () => {
  const rom = new Uint8Array(0x10000);
  const w16 = (a: number, v: number) => {
    rom[a] = v >> 8;
    rom[a + 1] = v;
  };
  w16(0, 0xffff);
  w16(2, 0xff00);
  w16(6, 0x200);
  for (let v = 2; v < 64; v++) w16(v * 4 + 2, v === 30 ? 0x300 : 0x1f0);
  w16(0x1f0, 0x60fe);
  // Enable VInt, lower mask; TST.W $FFFF8000 ; BEQ.S test ; DBF D0,test
  // then BRA.S test. The interrupt changes the tested value via ADDQ.
  [0x33fc, 0x8164, 0x00c0, 0x0004, 0x46fc, 0x2000, 0x4a78, 0x8000, 0x67fa, 0x51c8, 0xfff8, 0x60f4].forEach((w, i) => {
    w16(0x200 + i * 2, w);
  });
  [0x5278, 0x8000, 0x4e73].forEach((w, i) => {
    w16(0x300 + i * 2, w);
  });
  for (const trace of [false, true]) {
    for (const cpuSpeed of [1, 2]) {
      const run = (fast: boolean) => {
        const m = new Genesis(rom, { sound: true, render: true, refresh: true });
        m.cpu.fastDecode = fast;
        m.cpuSpeed = cpuSpeed;
        let hookCalls = 0,
          stepCalls = 0;
        m.onExec(0x20c, () => {
          hookCalls++;
        });
        for (let n = 0; n < 4; n++)
          m.runFrame(
            trace
              ? () => {
                  stepCalls++;
                }
              : undefined,
          );
        return { state: encodeState(m.snapshot()), pixels: m.renderer!.pixels, hookCalls, stepCalls, halted: m.cpu.halted };
      };
      const a = run(false),
        b = run(true);
      assert.ok(a.hookCalls > 0);
      assert.equal(a.halted, false);
      assert.deepEqual(b, a, `trace ${trace}, speed ${cpuSpeed}`);
    }
  }
});
