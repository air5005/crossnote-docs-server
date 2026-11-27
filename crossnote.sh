#!/bin/sh
set -eu

app_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
runtime="$app_dir/runtime/node"
if [ ! -x "$runtime" ]; then
  runtime=node
fi
exec "$runtime" "$app_dir/scripts/linux-service.mjs" "$@"
