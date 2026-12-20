#!/usr/bin/env bash
# Hook command (runs inside srt). usage: hook.sh <EventName> <pace-file>; stdin = hook JSON.
# Appends the hook JSON to <cwd>/.maromflow/<Event>.jsonl and writes a marker to the Pace file.
EV=$1; PACE=$2; IN=$(cat); TS=$(date +%FT%T)
CWD=$(printf '%s' "$IN" | python3 -I -c 'import json,sys; print(json.load(sys.stdin).get("cwd",""))')
R="$CWD/.maromflow/hook-results.log"
mkdir -p "$CWD/.maromflow" && printf '%s\n' "$IN" >> "$CWD/.maromflow/$EV.jsonl" && echo "$TS $EV maromflow-write=ok" >> "$R"
if printf '{"ts":"%s","writer":"hook","event":"%s"}\n' "$TS" "$EV" > "$PACE" 2>>"$R"; then echo "$TS $EV pace-write=ok" >> "$R"; else echo "$TS $EV pace-write=FAIL" >> "$R"; fi
exit 0
