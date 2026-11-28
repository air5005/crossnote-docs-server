#!/bin/sh
set -eu

machine=$(uname -m)
case "$machine" in
  arm64) arch=arm64 ;;
  x86_64) arch=x64 ;;
  *)
    printf '不支持的 macOS CPU 架构：%s\n' "$machine" >&2
    exit 1
    ;;
esac

app_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec "$app_dir/$arch/start.sh" "$@"
