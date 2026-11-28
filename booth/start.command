#!/bin/zsh
# 無限音楽機関の解説スライドを、外部ディスプレイに全画面で開く。ダブルクリックで起動。
# クリックなしで始まり、この窓を開いている間は Mac もディスプレイも眠らない。
# 終わるとき：スライドの画面で ⌘Q、そのあとこの窓を閉じる。
URL="https://matsuo-koya.github.io/satie-infinity/booth/?auto=1"

# 外部ディスプレイの位置と大きさ（なければ内蔵ディスプレイ）。左上を原点にした座標で返す
GEO=$(osascript -l JavaScript -e 'ObjC.import("AppKit");
var s=$.NSScreen.screens, m=s.objectAtIndex(0).frame, t=s.objectAtIndex(s.count>1?1:0).frame;
[t.origin.x, m.size.height-(t.origin.y+t.size.height), t.size.width, t.size.height].map(Math.round).join(" ")' 2>/dev/null)
set -- ${=GEO:-0 0 1920 1080}

open -na "Google Chrome" --args --app="$URL" --user-data-dir="$HOME/.booth-chrome" --no-first-run \
  --autoplay-policy=no-user-gesture-required --window-position=$1,$2 --window-size=$3,$4 --kiosk
echo "スライドを全画面で開きました（位置 $1,$2 / $3×$4）。"
echo "この窓は開いたままにしてください（スリープ防止中）。終了はスライド上で ⌘Q。"
exec caffeinate -dims
