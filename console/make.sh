#!/bin/zsh
set -eu
cd "${0:A:h}"
umask 077
out="../build/Codex iO.app"
art="${1:-../build}"
mkdir -p "$out/Contents/MacOS" "$out/Contents/Resources" ../build/App.iconset
if [[ ! -f ../build/App.icns || icon.swift -nt ../build/App.icns ]];then
 swift icon.swift ../build/App.iconset
 iconutil -c icns ../build/App.iconset -o ../build/App.icns
fi
hash=$(shasum -a 256 "$art/Codex-iO-Mac-0.2.12.rpk" | cut -d' ' -f1)
sed "s/__RPK_SHA256__/$hash/" share.cjs > "$out/Contents/Resources/share.cjs"
# Do not bundle stale install packages left by earlier console builds.
for stale in "$out"/Contents/Resources/Codex-iO-Mac-*.rpk(N); do
  [[ "${stale:t}" == Codex-iO-Mac-0.2.12.rpk ]] || rm -f -- "$stale"
done
cp ../build/App.icns "$art/Codex-iO-Mac-0.2.12.rpk" "$out/Contents/Resources/"
if [[ ! -f "$art/HeadGuide.mp4" || ../film/main.swift -nt "$art/HeadGuide.mp4" || ../film/Figure.swift -nt "$art/HeadGuide.mp4" ]]; then
 swiftc -O ../film/Figure.swift ../film/main.swift -o ../build/film
 tmp="$(mktemp -d ../build/render.XXXXXXXX)"
 ../build/film "$tmp/HeadGuide.mp4"
 mv "$tmp/HeadGuide.mp4" "$art/HeadGuide.mp4"
 rm -f -- "$tmp"/HeadGuide.mp4.sb-*(N)
 rmdir "$tmp"
fi
cp "$art/HeadGuide.mp4" "$out/Contents/Resources/HeadGuide.mp4"
cp Info.plist "$out/Contents/"
swiftc -swift-version 5 -target arm64-apple-macos14.0 -O -module-name CodexIO Service.swift Console.swift main.swift -o "$out/Contents/MacOS/CodexIO" -framework Cocoa -framework SwiftUI
codesign --force --sign - --timestamp=none "$out"
codesign --verify --deep --strict "$out"
