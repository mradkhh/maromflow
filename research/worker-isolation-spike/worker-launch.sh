#!/usr/bin/env bash
# Proposed Worker launch (runs OUTSIDE srt, e.g. as an Orca terminal --command).
# usage: worker-launch.sh <base> <worker> <srt-tmp> <token-file> [NAME=VALUE ...non-secret env for inside]
BASE=$1; W=$1/$2; SRT_TMP=$3; TOKFILE=$4; shift 4
cd "$W/wk" || exit 1
exec /usr/bin/env -i \
  PATH=/usr/bin:/bin HOME="$HOME" TERM="${TERM:-xterm-256color}" LANG=C.UTF-8 TMPDIR="$SRT_TMP" \
  CLAUDE_CODE_OAUTH_TOKEN="$(cat "$TOKFILE")" \
  "$BASE/srt/node_modules/.bin/srt" --settings "$W/srt.json" -- \
  /usr/bin/env -u NO_PROXY -u no_proxy \
    HOME="$W/home" CLAUDE_CONFIG_DIR="$W/cfg" TMPDIR="$W/tmp" CLAUDE_CODE_TMPDIR="$W/tmp" "$@" \
  /usr/bin/claude --permission-mode bypassPermissions --settings "$W/ctl/session-settings.json"
