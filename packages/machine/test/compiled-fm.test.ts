import { test } from "node:test";
import assert from "node:assert/strict";
import { Ym2612 } from "../src/ym2612.ts";
import { forceRasterForTests, newRaster } from "../src/raster.ts";

test("compiled FM mix preserves stereo samples, operator state, timers, DAC, output mask and fallback", () => {
  forceRasterForTests(true);
  const r = newRaster();
  forceRasterForTests(undefined);
  assert.ok(r);
  const compiled = new Ym2612(r),
    plain = new Ym2612();
  assert.ok(compiled.fm);
  const both = [compiled, plain];
  let seed = 0xb9a118f3;
  const rand = (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % max;
  };
  const write = (bank: number, addr: number, val: number) => {
    for (const ym of both) {
      ym.write(bank * 2, addr);
      ym.write(bank * 2 + 1, val);
    }
  };
  // Six active voices with different algorithms, modulation, feedback and stereo placement.
  for (let bank = 0; bank < 2; bank++) {
    for (let ch = 0; ch < 3; ch++) {
      for (let op = 0; op < 4; op++) {
        const a = ch + op * 4;
        write(bank, 0x30 + a, rand(128));
        write(bank, 0x40 + a, rand(60));
        write(bank, 0x50 + a, 31);
        write(bank, 0x60 + a, 0x80 | rand(20));
        write(bank, 0x70 + a, rand(20));
        write(bank, 0x80 + a, rand(256));
        write(bank, 0x90 + a, rand(16));
      }
      write(bank, 0xa4 + ch, 0x20 | rand(8));
      write(bank, 0xa0 + ch, rand(256));
      write(bank, 0xb0 + ch, rand(64));
      write(bank, 0xb4 + ch, 0xc0 | rand(64));
      write(0, 0x28, 0xf0 | (bank ? 4 : 0) | ch);
    }
  }
  write(0, 0x22, 0x0f);
  for (let n = 0; n < 18000; n++) {
    if (n % 79 === 0) {
      const bank = rand(2),
        ch = rand(3);
      write(bank, 0xb0 + ch, rand(64));
      write(bank, 0xb4 + ch, rand(256));
      write(0, 0x28, (rand(16) * 16) | (bank ? 4 : 0) | ch);
    }
    if (n % 83 === 0) {
      write(0, 0x2a, rand(256));
      write(0, 0x2b, rand(2) * 128);
      write(0, 0x24, rand(256));
      write(0, 0x25, rand(4));
      write(0, 0x26, rand(256));
      write(0, 0x27, rand(256));
      const mask = rand(128);
      for (const ym of both) ym.outputMask = mask;
    }
    if (n % 503 === 0) r.enabled = !r.enabled;
    for (const ym of both) ym.clock();
    assert.equal(compiled.outL, plain.outL, `left sample ${n}`);
    assert.equal(compiled.outR, plain.outR, `right sample ${n}`);
    if (n % 120 === 0) assert.deepEqual(compiled.snapshot(), plain.snapshot());
    if (n % 1400 === 0) compiled.restore(plain.snapshot());
  }
  assert.deepEqual(compiled.snapshot(), plain.snapshot());
});
