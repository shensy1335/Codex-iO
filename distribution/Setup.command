#!/bin/zsh
# Codex iO 0.2.40 distribution helper. See LICENSE (MITNC-1.0).
set -eu
umask 077
here="${0:A:h}"
export PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"
fail() { print -u2 -- "$1"; exit 1; }
[[ "$(uname -m)" == arm64 ]] || fail '需要 Apple Silicon Mac。'
mode="${1:-interactive}"
[[ "$mode" == interactive || "$mode" == --build-only ]] || fail '不支持的选项。'
for tool in node npm python3 swiftc; do
  command -v "$tool" >/dev/null || fail "缺少 $tool，请先阅读安装说明。"
done
node -e 'const [a,b]=process.versions.node.split(".").map(Number);if(!(a===22&&b>=18||a===24&&b>=11||a>24))process.exit(1)' || fail '需要 Node 22.18+（22.x）或 24.11+。'
if [[ "$mode" == interactive ]]; then
  if [[ -e "$HOME/Library/Application Support/Codex-iO" ]];then
    print '检测到现有安装，将保留网卡设置。'
    ip=''
  else
  print '以下是这台 Mac 的私网地址。请选择手机可达的地址，后续换地址可重新扫码。'
  node -e 'for(const [name,addrs] of Object.entries(require("node:os").networkInterfaces()))for(const a of addrs)if(a.family==="IPv4"&&/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(a.address))console.log(name,a.address)'
  read -r 'ip?请输入 Mac 私网 IPv4 地址（回车退出） '
  [[ -n "$ip" ]] || exit 0
  node -e 'if(!Object.values(require("node:os").networkInterfaces()).flat().some(x=>x.address===process.argv[1]))process.exit(1)' "$ip" || fail '选定地址当前不在这台 Mac 上。'
  fi
  mkdir -p "$HOME/Downloads"
  out=$(mktemp -d "$HOME/Downloads/Codex-iO-0.2.40.XXXXXX")
else
  ip="${2:?需要私网 IPv4 地址}"
  out="${3:A}"
  [[ $# == 3 && ! -e "$out" ]] || fail '请选择尚不存在的输出目录。'
  mkdir "$out"
fi
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
cd "$tmp"
tar -xzf "$here/Source.tar.gz"
npm ci --ignore-scripts --no-fund --no-audit
if [[ -n "$ip" ]];then node configure.mjs "$ip";fi
rpk=Codex-iO-Mac-0.2.40.rpk
ditto "$here/Codex iO.app" "$out/Codex iO.app"
cp "$out/Codex iO.app/Contents/Resources/$rpk" "$out/"
codesign --verify --deep --strict "$out/Codex iO.app"
cmp "$out/$rpk" "$out/Codex iO.app/Contents/Resources/$rpk"
node node_modules/@rayneo/rapp-pack/packer/cli.mjs verify "$out/$rpk" --json
print -- "匹配的控制台和小程序已保存到 $out"
[[ "$mode" == interactive ]] || exit 0
open "$out"
if [[ -e "$HOME/Library/Application Support/Codex-iO" || -e "$HOME/Library/LaunchAgents/local.codexio.codex-io-mac.plist" ]]; then
  python3 distribution/upgrade.py
  exit 0
fi
print '可选安装会复制本地语音组件，建立当前用户登录启动项，在所选私网地址启动 7446 端口服务，并在服务运行时防止空闲睡眠。请预先安装并登录 Codex CLI。'
read -r 'ok?输入 YES 安装并启动后台服务，直接回车则只保留安装包 '
[[ "$ok" == YES ]] || exit 0
command -v codex >/dev/null || fail '未找到 Codex CLI。'
npm run build:sensevoice || fail '请按说明准备匹配的本地语音资源后重新安装。'
./deploy-local.sh
open "$out/Codex iO.app"
