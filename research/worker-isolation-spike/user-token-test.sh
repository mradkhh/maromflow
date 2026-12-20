#!/usr/bin/env bash
# User test of the setup-token Worker path. Run it from an Orca terminal.
# usage: user-token-test.sh <token-file>
# Makes a throwaway base folder, installs srt there, prepares one Worker and opens it in a new Orca tab.
# Overrides (for testing this script): MF_BASE, MF_SRT_TMP, MF_STANDIN=<name.localhost:port>, MF_TITLE, MF_WORKTREE.
set -e
TOK=${1:?token file}; HERE=$(cd "$(dirname "$0")" && pwd)
[ "$(stat -c %a "$TOK")" = 600 ] || { echo "token file must be mode 600"; exit 1; }
BASE=${MF_BASE:-$(mktemp -d /tmp/mf-token-test-XXXX)}
SRT_TMP=${MF_SRT_TMP:-$(mktemp -d /tmp/mfs-XXXX)}; chmod 700 "$SRT_TMP"
[ -x "$BASE/srt/node_modules/.bin/srt" ] || npm i --silent --prefix "$BASE/srt" @anthropic-ai/sandbox-runtime@0.0.84 >/dev/null
EXTRA=()
if [ -n "$MF_STANDIN" ]; then API=$MF_STANDIN; EXTRA=("ANTHROPIC_BASE_URL=http://$MF_STANDIN"); else API=api.anthropic.com; fi
python3 -I "$HERE/prepare-worker.py" "$BASE" w1 "$SRT_TMP" "$BASE/pace-reading.json" 9 "$API" >/dev/null
"$ORCA_CLI_COMMAND" terminal create --worktree "${MF_WORKTREE:-active}" --title "${MF_TITLE:-mf-token-test}" \
  --command "exec bash $HERE/worker-launch.sh $BASE w1 $SRT_TMP $TOK ${EXTRA[*]}"
echo "Worker folder: $BASE/w1   srt tmp: $SRT_TMP"
echo "In the new Orca tab type: write ok to a.txt   Then check $BASE/w1/wk/a.txt, $BASE/w1/wk/.maromflow/ and $BASE/pace-reading.json"
