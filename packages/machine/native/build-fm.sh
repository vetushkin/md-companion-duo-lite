#!/bin/sh
set -eu
cd "$(dirname "$0")"
: "${CLANG:=clang}"
"$CLANG" --target=wasm32 -O3 -nostdlib -fno-builtin -Wl,--no-entry -Wl,--export-all -Wl,--initial-memory=131072 -Wl,--max-memory=131072 -Wl,--strip-all fm.c -o fm.wasm
python3 - <<'PY'
from pathlib import Path
b=Path('fm.wasm').read_bytes()
Path('../src/fm-wasm-bytes.ts').write_text('// Generated from ../native/fm.c; see native/build-fm.sh.\nexport const FM_WASM = new Uint8Array([\n'+'\n'.join('  '+', '.join(map(str,b[i:i+32]))+',' for i in range(0,len(b),32))+'\n]);\n')
PY
