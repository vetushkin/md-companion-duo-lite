# Duo Lite performance improvements — 0.5 Experimental

Modified 2026-12-23. This is an independent fork of MD Companion 0.70, not an official release or a GammaOS component. The upstream project and its GPL-3.0-only licensing and third-party credits are retained.

## Changes

- Optimized whole-plane tile drawing, sprite clipping and software map composition.
- Compiled WebAssembly (WASM) raster paths for tile spans, sprite scanlines, collision flags and priority composition, with scalar/JavaScript fallbacks.
- Compiled integer YM2612 FM operator mixing, preserving chip state and output in differential tests.
- Experimental SIMD priority composition and direct shared frame buffers, with a scalar fallback for unsupported modes.
- Specialized common Motorola 68000 polling and branch instruction dispatch and a normal-speed scheduler shortcut that preserve instruction timing, interrupts and bus semantics. This is **not** a dynamic recompiler.
- Extended GPU map coverage for supported HUD layouts and partial dirty-tile uploads. Unsupported layouts fall back to software rendering.
- Android WebView allows WASM compilation specifically; the existing local asset origin and other content-security restrictions remain in place.
- Three independent experimental switches under **Advanced**; Android defaults to enabled while other platforms retain conservative defaults. Disable a switch if you encounter a problem.

## Measured results on one Duo Lite

Short, controlled action sequences at 4× zoom, compared against the already optimized Duo 0.4-equivalent baseline with the experimental switches off. These are sample means from repeated profiling runs, not guarantees for every game or device. Both screens were active.

| Game | Baseline frame work | Experimental frame work | Change |
| --- | ---: | ---: | ---: |
| Sonic the Hedgehog 2 | 15.04–15.50 ms | 14.12–14.14 ms | approx. 8% less work |
| Beyond Oasis | 12.89–13.08 ms | 12.20–12.23 ms | approx. 6% less work |

Sonic 2 averaged approximately 59.9 FPS with both applicable toggles on; its slowest sampled second was approximately 59.1 FPS (baseline low: 55.1–58.2 FPS). Beyond Oasis also averaged approximately 59.9 FPS. GPU map acceleration is not used by the tested Sonic 2 scene; it is available for supported map layouts. Game pacing and performance still depend on scene complexity, zoom, device, WebView and power mode.

Deterministic comparisons during development verified matching video, audio and emulated state on selected sequences in Aladdin, Sonic 2 and Beyond Oasis. Additional synthetic unit tests cover raster kernels, FM mixing, 68000 dispatch and GPU dirty tiles. This does not constitute a complete playthrough or exhaustive compatibility test. Publication validation: type checking, linting and formatting passed; the machine/wideview suite had 304 passes and 3 skips; all 8 Android tests passed after configuring a JDK. The full suite initially had six Android failures caused by the absent Java runtime and three other failures. The six Android tests passed on rerun; the two Sonic 2 ROM-dependent assertions (unsupported local revision and ring mismatch) and the first-start wording assertion (an absolute path containing `local/`) reproduced with the same setup on unmodified upstream commit `6591e09`. Many ROM-dependent tests skip when the required fixtures are absent. These results do not prove all game/ROM combinations are compatible.

## Build and test

Requirements: Node.js 24.24+ (development tested with 26.14), npm, JDK 17+ and Android SDK platform 35 for Android. The project already includes the upstream Gradle wrapper.

```sh
npm ci
npm run check
npm test
npm run android
```

The debug APK is written to `dist/MDCompanion-debug.apk`. Use the original build and install instructions for your environment. The debug package is distinct from the original upstream production package; export your saves before migrating between package IDs. The local Duo 0.5 testing APK used a separate private signature and package ID; this fork does not publish that key or promise in-place update compatibility with it.

The WASM byte arrays and corresponding binaries are included. To regenerate them, install LLVM Clang with a WebAssembly target (including `wasm-ld`), and Python 3, then run:

```sh
CLANG=/path/to/clang sh packages/machine/native/build-raster.sh
CLANG=/path/to/clang sh packages/machine/native/build-fm.sh
npm run format
npm run check
```

Only use ROMs you own or are authorized to use. No copyrighted game ROMs, save data, credentials, signing keys, or device-specific private files are included. Preserve [upstream credits](THIRD_PARTY.md) and [GPL-3.0 license](../LICENSE) when redistributing.
