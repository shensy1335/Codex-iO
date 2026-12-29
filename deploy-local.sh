#!/bin/zsh
set -eu
umask 077
cd "${0:A:h}"
COD=$(command -v codex)
test -x "$COD"
mkdir -p "$HOME/Library/LaunchAgents"
R="$HOME/Library/Application Support/Codex-iO"
L=local.codexio.codex-io-mac
P="$HOME/Library/LaunchAgents/$L.plist"
if [[ -e "$P" || -e "$R" ]] || launchctl print "gui/$(id -u)/$L" >/dev/null 2>&1; then echo '已存在，停止'; exit 2; fi
test -x sensevoice/recognize
[[ -f .bridge/network.json ]] || node configure.mjs
mkdir -p "$HOME/Library/Application Support"
mkdir "$R"
cp -R sensevoice "$R/"
mkdir "$R/.bridge"
cp .bridge/network.json "$R/.bridge/"
cp -p "$(realpath "$(command -v node)")" "$R/node"
codesign --verify "$R/node"
cp windows-host.mjs shared-codex.mjs mac-outbox.mjs question-replies.mjs request-input.mjs one-page.mjs network.mjs configure.mjs bridge.mjs sensevoice.mjs bridge-server.mjs manifest.json new-chats.mjs operation-store.mjs task-status.mjs mac-identity.mjs wetype-speech.mjs "$R/"
cp -R node_modules "$R/"
chmod -R go-rwx "$R"
"$R/node" -v
python3 - "$R" "$P" "$L" "$COD" <<'PY'
import sys,os,plistlib
r,p,label,codex=sys.argv[1:]
h=os.environ['HOME']
d=dict(Label=label,ProgramArguments=['/usr/bin/caffeinate','-i',r+'/node',r+'/bridge.mjs','--follow','--port','7446','--qr','--sensevoice','--codex-bin',codex],WorkingDirectory=r,RunAtLoad=True,KeepAlive=True,ThrottleInterval=12,ProcessType='Background',ExitTimeOut=10,Umask=63,EnvironmentVariables={'HOME':h,'PATH':r+':'+os.path.dirname(codex)+':'+h+'/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'},StandardOutPath=r+'/.bridge/service.log',StandardErrorPath=r+'/.bridge/error.log')
with open(p,'xb') as f:plistlib.dump(d,f)
PY
plutil -lint "$P"
launchctl bootstrap "gui/$(id -u)" "$P"
