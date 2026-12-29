#!/usr/bin/env bash
# Builds the sorograft engine for the browser and puts it, with the example
# contracts, where Vite serves static files (web/public/). Both outputs are
# generated and ignored by git.
set -euo pipefail
cd "$(dirname "$0")/.."
# The sorograft commit engine/Cargo.toml pins, shown by sg_version().
SOROGRAFT_REV=$(sed -n 's/^sorograft = .*rev = "\([0-9a-f]\{7\}\).*/\1/p' engine/Cargo.toml)
export SOROGRAFT_REV
cargo build --manifest-path engine/Cargo.toml --release --locked --target wasm32-unknown-unknown
mkdir -p web/public/examples
cp engine/target/wasm32-unknown-unknown/release/sorograft_engine.wasm web/public/sorograft.wasm
cp fixtures/*.wasm web/public/examples/
ls -l web/public/sorograft.wasm
