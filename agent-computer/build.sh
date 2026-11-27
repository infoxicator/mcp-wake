#!/bin/sh
# Run from this directory after npm ci in ../core and ../t3.
set -eu
mkdir -p package
../t3/node_modules/.bin/esbuild bridge.mjs --bundle --platform=node --format=esm --target=node20 --minify \
  '--banner:js=import {createRequire} from "node:module";const require=createRequire(import.meta.url);' \
  --outfile=package/bridge.mjs
node ../../../tools/bundle-notices.mjs ../t3 --plugin ../agent-computer/package --entry ../agent-computer/bridge.mjs --bundle bridge.mjs
tar -czf "${1:-mcp-wake.tar.gz}" -C package bridge.mjs THIRD_PARTY_LICENSES.txt -C .. README.md config.example.json -C ../../.. LICENSE
