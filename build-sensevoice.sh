#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")"
out="${1:-build/sensevoice}"
test ! -e "$out" || { echo '输出目录已存在，请另选空目录';exit 1; }
mkdir -p "$out"
lib="${SENSE_LIB_DIR:-$HOME/Applications/MyRemote.app/Contents/MacOS}"
model="${SENSE_MODEL_DIR:-$HOME/Library/Application Support/MyRemote/Models/sensevoice}"
for f in libsherpa-onnx-c-api.dylib libonnxruntime.dylib;do cp "$lib/$f" "$out/";done
for f in model.int8.onnx tokens.txt;do cp "$model/$f" "$out/";done
(cd "$out"; shasum -a 256 -c -) <sensevoice-assets.sha256
clang -std=c11 -Wall -Wextra -O2 sensevoice.c -L"$out" -lsherpa-onnx-c-api -Wl,-rpath,@executable_path -o "$out/recognize"
