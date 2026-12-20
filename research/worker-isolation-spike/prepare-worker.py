# Outside the sandbox: prepare one Worker folder and its srt settings (the proposed recipe).
# usage: python3 -I prepare-worker.py <base> <worker> <srt-tmp> <pace-file> <verify-port> [api-host]
#   <base>/srt          local `npm i --prefix <base>/srt @anthropic-ai/sandbox-runtime@0.0.84`
#   <base>/<worker>/    wk (cwd, git repo), cfg (CLAUDE_CONFIG_DIR), home (HOME), tmp (TMPDIR), ctl (read-only)
# [api-host] is for a stand-in test server only (default api.anthropic.com).
import json, os, subprocess, sys
base, n, srt_tmp, pace, port = sys.argv[1:6]
api = sys.argv[6] if len(sys.argv) > 6 else 'api.anthropic.com'
here = os.path.dirname(os.path.abspath(__file__))
w = f'{base}/{n}'
for d in ('wk', 'cfg', 'home', 'tmp', 'ctl'):
    os.makedirs(f'{w}/{d}', exist_ok=True)
# 0. a throwaway git repo as the Worker cwd, with a local identity and the srt placeholder excludes
if not os.path.isdir(f'{w}/wk/.git'):
    g = lambda *a: subprocess.run(['git', '-C', f'{w}/wk', *a], check=True, capture_output=True)
    g('-c', 'init.defaultBranch=main', 'init', '-q')
    g('config', 'user.name', 'worker-test'); g('config', 'user.email', 'worker-test')
    open(f'{w}/wk/README.txt', 'w').write('hello\n')
    open(f'{w}/wk/verify.sh', 'w').write('#!/usr/bin/env bash\nset -e\ngit status --porcelain\necho verify-ok\n')
    g('add', '.'); g('commit', '-q', '-m', 'init')
    with open(f'{w}/wk/.git/info/exclude', 'a') as f: f.write(open(f'{here}/srt-exclude.txt').read())
# 1. first-run answers in the Worker's own config dir
cj = f'{w}/cfg/.claude.json'
c = json.load(open(cj)) if os.path.exists(cj) else {}
c['hasCompletedOnboarding'] = True
c.setdefault('projects', {}).setdefault(f'{w}/wk', {})['hasTrustDialogAccepted'] = True
json.dump(c, open(cj, 'w'), indent=2)
# 2. per-session Claude settings (read-only inside: ctl/)
hook = lambda ev: {'hooks': [{'type': 'command', 'command': f'bash {here}/hook.sh {ev} {pace}'}]}
json.dump({'skipDangerousModePermissionPrompt': True,
           'hooks': {'SessionStart': [hook('SessionStart')], 'Stop': [hook('Stop')], 'StopFailure': [hook('StopFailure')]},
           'statusLine': {'type': 'command', 'command': f'bash {here}/statusline.sh {pace}', 'refreshInterval': 10}},
          open(f'{w}/ctl/session-settings.json', 'w'), indent=2)
# 3. the Pace file must exist before launch (a bind mount needs a target)
if not os.path.exists(pace):
    open(pace, 'w').close()
# 4. srt settings
s = {
  'network': {'allowedDomains': [api, f'127.0.0.1:{port}'], 'deniedDomains': [], 'tlsTerminate': {}},
  'filesystem': {
    'denyRead': [os.path.expanduser('~'), '/run', '/tmp', '/var/tmp'],
    'allowRead': [f'{base}/srt/node_modules/@anthropic-ai/sandbox-runtime/vendor', srt_tmp,
                  f'{w}/wk', f'{w}/cfg', f'{w}/home', f'{w}/tmp', f'{w}/ctl', here, pace],
    'allowWrite': [f'{w}/wk', f'{w}/cfg', f'{w}/home', f'{w}/tmp', pace],
    'denyWrite': [],
  },
  'credentials': {'envVars': [{'name': 'CLAUDE_CODE_OAUTH_TOKEN', 'mode': 'mask', 'injectHosts': [api.split(':')[0]]}]},
}
if api != 'api.anthropic.com':
    s['credentials']['allowPlaintextInject'] = True   # plain-http stand-in server on loopback only
json.dump(s, open(f'{w}/srt.json', 'w'), indent=2)
print(f'{w}/srt.json')
