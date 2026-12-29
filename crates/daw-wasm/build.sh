#!/usr/bin/env bash
# Builds both WASM crates in release and writes the browser artifacts:
#   web/public/wasm/daw_worklet.wasm   raw C-ABI module for the AudioWorklet
#   web/src/wasm/daw_client/           wasm-bindgen output (--target web)
# Uses CARGO_TARGET_DIR when set. The wasm-bindgen CLI is installed under target/tools.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
target_dir="${CARGO_TARGET_DIR:-target}"
tools_dir="target/tools"
release_dir="$target_dir/wasm32-unknown-unknown/release"

# The CLI must match the wasm-bindgen crate exactly.
version="$(awk '$0 == "name = \"wasm-bindgen\"" { getline; gsub(/version = |"/, ""); print }' Cargo.lock)"
bindgen="$tools_dir/bin/wasm-bindgen"
if [[ "$("$bindgen" --version 2>/dev/null || true)" != "wasm-bindgen $version" ]]; then
  cargo install wasm-bindgen-cli --version "$version" --locked --root "$tools_dir"
fi

cargo build -p daw-worklet -p daw-client -p daw-export --target wasm32-unknown-unknown --release

mkdir -p web/public/wasm web/src/wasm/daw_client web/src/wasm/daw_export
cp "$release_dir/daw_worklet.wasm" web/public/wasm/daw_worklet.wasm
"$bindgen" --target web --out-dir web/src/wasm/daw_client --out-name daw_client \
  "$release_dir/daw_client.wasm"
"$bindgen" --target web --out-dir web/src/wasm/daw_export --out-name daw_export \
  "$release_dir/daw_export.wasm"

# The MIT license wants its notice next to every copy, and the site serves copies.
cp THIRD_PARTY_NOTICES.md web/public/wasm/THIRD_PARTY_NOTICES.txt
