#!/bin/sh
# Downloads the pinned libraries into ./lib (not committed). Run once, before `forge test`.
set -e
cd "$(dirname "$0")"
get() { # folder, repository, tag, expected commit
  [ -d "lib/$1" ] || git clone -q -c advice.detachedHead=false --depth 1 -b "$3" "$2" "lib/$1"
  [ "$(git -C "lib/$1" rev-parse HEAD)" = "$4" ] || { echo "lib/$1 is not the expected version"; exit 1; }
}
get v4-core https://github.com/Uniswap/v4-core v4.0.0 e50237c43811bd9b526eff40f26772152a42daba
get forge-std https://github.com/foundry-rs/forge-std v1.9.7 77041d2ce690e692d6e03cc812b57d1ddaa4d505
git -C lib/v4-core submodule update -q --init --depth 1 lib/solmate
echo "Libraries ready."
