#!/usr/bin/env bash
# Status line command (runs inside srt). usage: statusline.sh <pace-file>; stdin = status line JSON.
PACE=$1; IN=$(cat); TS=$(date +%FT%T)
CWD=$(printf '%s' "$IN" | python3 -I -c 'import json,sys; d=json.load(sys.stdin); print(d.get("cwd") or d.get("workspace",{}).get("current_dir",""))')
mkdir -p "$CWD/.maromflow"; printf '%s\n' "$IN" > "$CWD/.maromflow/statusline-last.json"
RL=$(printf '%s' "$IN" | python3 -I -c 'import json,sys; print(json.dumps(json.load(sys.stdin).get("rate_limits")))')
if [ "$RL" != "null" ]; then printf '{"ts":"%s","writer":"statusline","rate_limits":%s}\n' "$TS" "$RL" > "$PACE"; fi
echo "worker $TS rate_limits=$( [ "$RL" = null ] && echo none || echo yes )"
