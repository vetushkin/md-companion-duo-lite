#!/bin/sh
set -eu
cd "$(dirname "$0")"
: "${CLANG:=clang}"
"$CLANG" --target=wasm32 -O3 -nostdlib -fno-builtin -Wl,--no-entry -Wl,--export-all -Wl,--initial-memory=2359296 -Wl,--max-memory=2359296 -Wl,--strip-all raster.c -o raster.wasm
"$CLANG" --target=wasm32 -msimd128 -fno-vectorize -fno-slp-vectorize -O3 -nostdlib -fno-builtin -Wl,--no-entry -Wl,--export-all -Wl,--initial-memory=2359296 -Wl,--max-memory=2359296 -Wl,--strip-all raster.c -o raster-simd.wasm
python3 - <<'PY'
from pathlib import Path
for name,symbol in [('raster','RASTER_WASM'),('raster-simd','RASTER_SIMD_WASM')]:
    b=Path(name+'.wasm').read_bytes(); p=Path('../src/'+name+'-wasm-bytes.ts')
    p.write_text('// Generated from ../native/raster.c using LLVM clang; see native/build-raster.sh.\nexport const '+symbol+' = new Uint8Array([\n'+'\n'.join('  '+', '.join(map(str,b[i:i+32]))+',' for i in range(0,len(b),32))+'\n]);\n')
PY
