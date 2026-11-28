#!/bin/zsh
# 無限音楽機関の解説スライドを開く。ダブルクリックで起動。
# 開いたウインドウを外部ディスプレイへ動かし、F キーで全画面にする。
# この窓を開いている間は、Mac もディスプレイも眠らない（閉じると解除）。
URL="https://matsuo-koya.github.io/satie-infinity/booth/?auto=1"
open -na "Google Chrome" --args --app="$URL" --user-data-dir="$HOME/.booth-chrome" --no-first-run --autoplay-policy=no-user-gesture-required
echo "スライドを開きました。この窓は開いたままにしてください（スリープ防止中）。"
exec caffeinate -dims
