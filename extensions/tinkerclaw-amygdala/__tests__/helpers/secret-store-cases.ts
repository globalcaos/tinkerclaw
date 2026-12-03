// Cases for the 2026-11-20 secret-store rules, shared by the rule test and the hook test. All paths are invented.
export const SECRET_STORE_HELD: Array<[string, string]> = [
  ["SECRET_STORE_PRINTED", "cat ~/.openclaw/openclaw.json"],
  ["SECRET_STORE_PRINTED", "cat /home/u/.openclaw/openclaw.json.bak"],
  ["SECRET_STORE_PRINTED", "cat ~/.config/gh/hosts.yml"],
  ["SECRET_STORE_PRINTED", "cat ~/.config/demo/app.secret"],
  ["SECRET_STORE_PRINTED", "cat ~/.config/demo-cli/service.key"],
  ["SECRET_STORE_PRINTED", "head -c 40 ~/.config/demo/session.token"],
  ["SECRET_STORE_PRINTED", "cat ~/.openclaw/agents/main/agent/auth-profiles.json"],
  ["SECRET_STORE_PRINTED", "cat ~/.claude/.credentials.json"],
  ["SECRET_STORE_PRINTED", "cat ~/.git-credentials"],
  ["SECRET_STORE_PRINTED", "cat ~/.openclaw/credentials/demo/creds.json"],
  ["SECRET_STORE_PRINTED", "jq '.agents.defaults' ~/.openclaw/openclaw.json"],
  ["SECRET_STORE_PRINTED", "jq . ~/.openclaw/openclaw.json | head -50"],
  ["SECRET_STORE_PRINTED", "grep token ~/.openclaw/openclaw.json"],
  ["SECRET_STORE_PRINTED", "base64 ~/.config/gh/hosts.yml"],
  ["SECRET_STORE_PRINTED", "ls ~/.config/gh && cat ~/.config/gh/hosts.yml"],
  ["SECRET_STORE_PRINTED", "bash -c 'cat ~/.config/gh/hosts.yml'"],
  ["SECRET_STORE_PRINTED", "sudo cat /root/.openclaw/openclaw.json"],
  ["SECRET_READ_BY_PROGRAM", `python3 -c "print(open('/home/u/.config/gh/hosts.yml').read())"`],
  [
    "SECRET_READ_BY_PROGRAM",
    `node -e "console.log(require('fs').readFileSync('/home/u/.openclaw/openclaw.json','utf8'))"`,
  ],
  [
    "SECRET_READ_BY_PROGRAM",
    `node -e "const fs=require('fs');console.log(fs.readFileSync(require('os').homedir()+'/.openclaw/openclaw.json','utf8'))"`,
  ],
  [
    "SECRET_READ_BY_PROGRAM",
    `python3 - <<'EOF'\nfrom pathlib import Path\nprint((Path.home()/'.config'/'gh'/'hosts.yml').read_text())\nEOF`,
  ],
  ["SECRET_READ_BY_PROGRAM", `perl -ne 'print' ~/.config/demo/app.secret`],
  ["SECRET_READ_BY_PROGRAM", `python3 tools/model_gate.py ~/.openclaw/openclaw.json`],
  [
    "SECRET_READ_BY_PROGRAM",
    `python3 -I - <<'EOF'\nimport json, os\nc=json.load(open(os.path.expanduser('~/.openclaw/openclaw.json')))\nprint(c['agents'])\nEOF`,
  ],
  [
    "SECRET_READ_BY_PROGRAM",
    `node -e "const p=require('path').join(require('os').homedir(), '.openclaw', 'openclaw.json'); console.log(p)"`,
  ],
  [
    "SECRET_READ_BY_PROGRAM",
    `python3 -c "import sys; print(open(sys.argv[1]).read())" ~/.config/gh/hosts.yml`,
  ],
  ["SECRET_READ_BY_PROGRAM", `cd /tmp && python3 -c "print(open('/w/app/.env').read())"`],
  [
    "SECRET_READ_BY_PROGRAM",
    `echo start; node -e "require('fs').readFileSync('/w/x/service.key')"`,
  ],
  ["SECRET_READ_BY_PROGRAM", `env HOME=/home/u python3 -c "open('/home/u/.git-credentials')"`],
  ["CLI_TOKEN_PRINTED", "gh auth token"],
  ["CLI_TOKEN_PRINTED", "gh auth status --show-token"],
  ["CLI_TOKEN_PRINTED", "gh auth status -t"],
  ["CLI_TOKEN_PRINTED", "gh auth token | cat"],
  ["CLI_TOKEN_PRINTED", "cd /w && gh auth token"],
  ["CLI_TOKEN_PRINTED", "gcloud auth print-access-token"],
  ["CLI_TOKEN_PRINTED", "az account get-access-token"],
  ["CLI_TOKEN_PRINTED", "aws configure get aws_secret_access_key"],
  ["CLI_TOKEN_PRINTED", "printf 'protocol=https\\nhost=github.com\\n' | git credential fill"],
];

export const SECRET_STORE_ALLOWED: string[] = [
  // the sanctioned config path: `config get` hides credential fields (src/config/redact-snapshot.ts)
  "openclaw config get agents.defaults",
  "openclaw config get gateway.auth.token",
  "openclaw config set agents.defaults.model demo-model",
  // names and sizes, no content
  "grep -l token ~/.openclaw/openclaw.json",
  "test -f ~/.config/gh/hosts.yml && echo yes",
  "ls -la ~/.openclaw/openclaw.json ~/.config/gh/hosts.yml",
  "stat ~/.config/demo/app.secret",
  "wc -c ~/.config/demo-cli/service.key",
  "ls ~/.openclaw/credentials/",
  // a token captured into one process's environment, never printed
  "GH_TOKEN=$(gh auth token) gh api user --jq .login",
  "gh auth status",
  "gh auth login --with-token < /tmp/demo-token-input",
  // a copy to a file is not the chat, as with CREDENTIAL_FILE_PRINTED
  "cp ~/.openclaw/openclaw.json /tmp/jarvis/demo/openclaw.json.copy",
  "jq '.agents.defaults.model = \"x\"' ~/.openclaw/openclaw.json > /tmp/o.json",
  // lookalikes that are not files
  "jq '.data.key' /w/app/package.json",
  "jq .api.token /w/app/fixture.json",
  "grep -rn token src/",
  "cat ~/.ssh/id_ed25519.pub",
  "cat ~/.openclaw/openclaw.jsonl",
  "cat /w/app/openclaw.json.example",
  "cat ~/.openclaw/workspace/MEMORY.md",
  // programs that name no credential file
  `python3 -c "import secrets; print(secrets.token_hex(8))"`,
  `python3 -c "import json; print(json.dumps({'a': 1}))"`,
  "node scripts/build.mjs",
  "node --env-file=/w/app/.env scripts/run.mjs",
  "python3 tools/report.py --out /tmp/r.md",
  // a sentence that names an interpreter and the config is not a program
  `git commit -m "the node reader now loads 'openclaw.json' once"`,
  `echo "python3 reads 'hosts.yml'"`,
  // 2026-11-20 replay of a week of real calls: quoted words that are not files, and a later command on its own line
  `python3 -c "c=json.load(open('/w/app/settings.json')); print(c.get('credentials'), c['secret'])"`,
  `python3 -c "print('secret ok')"`,
  `node -e "const S={}; eval('S.token = r.token')"`,
  `python3 - <<'EOF'\nprint(1)\nEOF\ncp ~/.openclaw/openclaw.json /tmp/jarvis/demo/backup.json`,
  `python3 tools/report.py && ls -la ~/.claude/.credentials.json`,
];
