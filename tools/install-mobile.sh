#!/bin/sh
# wilbot · 手机端一键安装
#
# 用法（在手机的 Termux / dsh-go 终端里跑）：
#   curl -fsSL "http://<电脑IP>:8787/wilbot-install.sh?token=<令牌>" | sh
#
# 它做四件事：
#   ① 下载 wilbot-<版本>.tgz 到本地并解包（官方插件页装的就是同一个包）
#   ② 建工作目录 + 尽量把记忆库联过去（她才会「记得」你）
#   ③ 把包挂进 DSH 的 profile（node_modules + dsh.profile.bundles）
#   ④ 告诉你还差哪一步（重启 DSH）
#
# 为什么不走「插件页填路径」：手机上调出文件选择器、翻到 tgz 所在目录、
# 再确认，是四步；这条命令是一步。两条路都在，README 里都写了。
set -e

HOST="__HOST__"
PORT="__PORT__"
TOKEN="__TOKEN__"
PKG_ID="__PKG_ID__"
PKG_NAME="__PKG_NAME__"
BASE="http://$HOST:$PORT"

echo ""
echo "==============================================="
echo " wilbot · 安装"
echo "==============================================="
echo ""

# ── 0. 检查 node ──
if ! command -v node >/dev/null 2>&1; then
  echo "✗ 没找到 node。请先把 Node.js（≥ 22.5）装好再回来。"
  exit 1
fi
NODE_VER=$(node -p "process.versions.node" 2>/dev/null || echo "0")
echo "Node 版本：$NODE_VER"
MAJOR=$(echo "$NODE_VER" | cut -d. -f1)
MINOR=$(echo "$NODE_VER" | cut -d. -f2)
if [ "$MAJOR" -lt 22 ] || { [ "$MAJOR" -eq 22 ] && [ "$MINOR" -lt 5 ]; }; then
  echo "✗ Node 太旧了，需要 22.5 以上。"
  exit 1
fi
echo "✓ Node 版本够用"
echo ""

# ── 1. 下载并解包 ──
WORK="$HOME/wilbot-install"
mkdir -p "$WORK"
cd "$WORK"
echo "下载 $PKG_NAME …"
curl -fsSL "$BASE/pkg/get?id=$PKG_ID&token=$TOKEN" -o wilbot.tgz
SIZE=$(wc -c < wilbot.tgz | tr -d ' ')
echo "✓ 拿到 $(($SIZE / 1024)) KB"
echo ""

PKG="$WORK/package"
rm -rf "$PKG"
if command -v tar >/dev/null 2>&1; then
  tar -xzf wilbot.tgz
  echo "✓ 解包完成"
elif command -v node >/dev/null 2>&1; then
  # 没有 tar 时用 node 内置的 zlib 兜底（PRoot 里 tar 有时确实不在）
  node -e '
    const fs=require("fs"),zlib=require("zlib");
    // 极简 tar 读取：512 字节一块，文件数据按 size 取，不做任何校验之外的处理。
    // 我们的包是 pnpm 打的普通 tar.gz，没有长文件名（>100）也没有 pax 扩展，
    // 所以这段够用 —— 真遇到扩展头会跳过而不是写错文件。
    const buf=zlib.gunzipSync(fs.readFileSync("wilbot.tgz"));
    const out="package"; fs.mkdirSync(out,{recursive:true});
    for(let off=0; off+512<=buf.length; ){
      const h=buf.subarray(off,off+512);
      if(h[0]===0){ break }
      const name=h.subarray(0,100).toString("utf8").replace(/\0.*$/,"");
      const size=parseInt(h.subarray(124,136).toString("utf8").replace(/\0.*$/,"").trim()||"0",8);
      const type=h[156];
      off+=512;
      if(type===0||type===48){
        const p=out+"/"+name.replace(/^package\//,"");
        fs.mkdirSync(require("path").dirname(p),{recursive:true});
        fs.writeFileSync(p,buf.subarray(off,off+size));
      }
      off+=Math.ceil(size/512)*512;
    }
    console.log("  用 node 解包完成");
  '
else
  echo "✗ 既没有 tar 也没有 node，没法解包。"
  exit 1
fi

if [ ! -f "$PKG/package.json" ]; then
  echo "✗ 解包后没找到 package.json，包可能下坏了。"
  echo "  可以重跑一次，或者手动检查 $WORK/wilbot.tgz"
  exit 1
fi
VER=$(node -p "require('$PKG/package.json').version" 2>/dev/null || echo "?")
echo "✓ wilbot v$VER"
echo ""

# ── 2. 工作目录 + 记忆库 ──
# 插件自己也会做这件事（index.js 的 bootstrapHome），这里提前做一次是为了
# 让用户装完立刻能看到目录在哪，而不是等第一次打开面板才知道。
HOME_DIR="$HOME/wilbot"
mkdir -p "$HOME_DIR"
echo "✓ 工作目录：$HOME_DIR"
if [ ! -e "$HOME_DIR/.dsh-meow" ]; then
  MEOW=""
  for C in "$HOME/.dsh/.dsh-meow" "$HOME/dsh总工作区/.dsh-meow" "$HOME/.dsh-meow"; do
    if [ -f "$C/memory.db" ]; then MEOW="$C"; break; fi
  done
  if [ -n "$MEOW" ]; then
    node -e '
      const fs=require("fs");
      try{ fs.symlinkSync(process.argv[1], process.argv[2], "junction"); console.log("  记忆库已联过去：", process.argv[1]) }
      catch(e){ console.log("  ⚠ 记忆联接没建起来（"+e.code+"），插件首次启动会自己再试一次") }
    ' "$MEOW" "$HOME_DIR/.dsh-meow"
  else
    echo "  附近没有现成的记忆库 —— 按全新环境处理（装好后会从零开始记）"
  fi
fi
echo ""

# ── 3. 挂进 profile ──
echo "找 DSH 的 profile …"
FOUND=""
for CAND in \
  "$HOME/.dsh/profiles/desktop" \
  "$HOME/.dsh/profiles/default" \
  "$HOME/.dsh/profiles" \
  "$HOME/.config/dsh/profiles/default" \
  "$HOME/dsh-go/profiles/desktop"
do
  if [ -f "$CAND/package.json" ]; then FOUND="$CAND"; break; fi
done
if [ -z "$FOUND" ]; then
  FOUND=$(find "$HOME" -maxdepth 5 -name package.json -path "*profile*" 2>/dev/null | head -1 | xargs -r dirname)
fi

if [ -z "$FOUND" ]; then
  echo "✗ 没自动找到 profile 目录。手动做这两步就行："
  echo ""
  echo "  1) ln -s \"$PKG\" \"<profile>/node_modules/wilbot\""
  echo "  2) 在 <profile>/package.json 的 dsh.profile.bundles 末尾加 \"wilbot\""
  echo ""
  echo "  （插件包已经解好在：$PKG）"
  exit 0
fi

echo "✓ profile：$FOUND"
NM="$FOUND/node_modules"
mkdir -p "$NM"
node - "$PKG" "$NM/wilbot" <<'NODE2'
const fs = require('fs')
const path = require('path')
const [target, link] = process.argv.slice(2)
try {
  if (fs.existsSync(link) || fs.lstatSync(link, { throwIfNoEntry: false })) {
    try { fs.rmSync(link, { recursive: true, force: true }) } catch {}
  }
  fs.mkdirSync(path.dirname(link), { recursive: true })
  fs.symlinkSync(target, link, 'junction')
  console.log('  链接 -> ' + fs.realpathSync(link))
} catch (e) {
  // 软链建不了就退成复制：至少能跑，只是以后换版本要重装
  console.log('  ⚠ 软链建不了（' + e.code + '），改用复制')
  fs.cpSync(target, link, { recursive: true })
}
NODE2
echo "✓ 已挂到 $NM/wilbot"

node - "$FOUND/package.json" <<'NODE'
const fs = require('fs')
const p = process.argv[2]
const j = JSON.parse(fs.readFileSync(p, 'utf8'))
j.dsh = j.dsh || {}
j.dsh.profile = j.dsh.profile || {}
j.dsh.profile.bundles = j.dsh.profile.bundles || []
if (!j.dsh.profile.bundles.includes('wilbot')) {
  j.dsh.profile.bundles.push('wilbot')
  fs.writeFileSync(p, JSON.stringify(j, null, 2), 'utf8')
  console.log('  已加进 bundles（现在共 ' + j.dsh.profile.bundles.length + ' 项）')
} else {
  console.log('  bundles 里已经有了')
}
NODE

echo ""
echo "==============================================="
echo " 装完了"
echo "==============================================="
echo ""
echo "最后一步：重启 DSH（重开 app，或在界面里重启引擎）。"
echo ""
echo "重启后打开左侧栏的纸飞机图标，直接说话就行 ——"
echo "工作目录、记忆库、人格都由插件自己接好，不用再配。"
echo ""
echo "想改配置（几乎没人需要）："
echo "  $FOUND/node_modules/wilbot/cordis.patch.yml"
echo "留空 = 用默认值；填了 = 用你的。"
