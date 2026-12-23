// Fixed memory for the integer FM mixer. The arrays also back all JS chip state
// that the kernel reads or changes; no per-sample copy, no new save format.
import { FM_WASM } from "./fm-wasm-bytes.ts";
interface Exports {
  memory: WebAssembly.Memory;
  op_ptr(i: number): number;
  ch_ptr(i: number): number;
  sin_ptr(): number;
  pow_ptr(): number;
  out_ptr(): number;
  mix(lfoAm: number, dacEnable: number, dac: number, outputMask: number): void;
}
let module: WebAssembly.Module | null = null;
export function newFmMixer(sin: Uint16Array, pow: Int16Array): FmMixer | null {
  try {
    module ??= new WebAssembly.Module(FM_WASM);
    return new FmMixer(new WebAssembly.Instance(module).exports as unknown as Exports, sin, pow);
  } catch {
    return null;
  }
}
export class FmMixer {
  enabled = true;
  readonly ops: Int32Array<ArrayBuffer>[];
  readonly channels: Int32Array<ArrayBuffer>[];
  readonly output: Int32Array<ArrayBuffer>;
  readonly wasm: Exports;
  constructor(wasm: Exports, sin: Uint16Array, pow: Int16Array) {
    this.wasm = wasm;
    const mem = wasm.memory.buffer;
    this.ops = Array.from({ length: 6 }, (_, i) => new Int32Array(mem, wasm.op_ptr(i), 24));
    this.channels = Array.from({ length: 7 }, (_, i) => new Int32Array(mem, wasm.ch_ptr(i), 6));
    this.output = new Int32Array(mem, wasm.out_ptr(), 2);
    new Uint16Array(mem, wasm.sin_ptr(), 512).set(sin);
    new Int16Array(mem, wasm.pow_ptr(), 8192).set(pow);
  }
}
