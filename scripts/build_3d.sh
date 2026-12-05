#!/usr/bin/env bash
# Rebuild ui/vt3d.bundle.js from ui/src3d/vt3d.js (bundles three.js so the UI stays offline).
# Needs node + npm once:  npm install --no-save three@0.170.0 esbuild@0.24.0
set -euo pipefail
cd "$(dirname "$0")/.."
npx esbuild ui/src3d/vt3d.js --bundle --minify --format=iife --target=es2019 \
  --banner:js="/* VoltTwin 3D playback. Includes three.js r170 (MIT, (c) 2010-2024 three.js authors, see ui/src3d/THREE_LICENSE). */" \
  --outfile=ui/vt3d.bundle.js
