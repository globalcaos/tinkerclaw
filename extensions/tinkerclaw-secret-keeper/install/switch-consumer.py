#!/usr/bin/env python3
"""Switch one service's consumers to the keeper's `http` verb, then retire the key from ~/.openclaw/.env (turn 08).

FOR: runbook steps 16-22. After a switch, Jarvis's process sends only its X-Keeper-Client token to the local proxy and
     the keeper adds the vendor key; after a retire, the key is no longer in .env (it stays in the keeper's vault).
DERIVED: 2026-11-28. Gateway model providers accept `baseUrl`, `apiKey` and `headers` (src/config/types.models.ts;
     `${NAME}` is substituted in every string). Scripts follow the KEEPER_SERVICES contract (keeperRoute in
     scripts/lib/keeper-client.mjs, keeper_route in keeper/keeper_client.py). The safe file path, the validate command
     and the secrets-audit comparison are move-config-keys.py's own.
CHANGE: the per-service table SERVICES. Nothing here prints a value: the client token is copied from the token file
     into .env inside this process; status codes and names only on stdout.

Usage
  switch-consumer.py <service> --dry-run | --apply | --rollback | --retire [--force]
      [--config ~/.openclaw/openclaw.json] [--env <config dir>/.env] [--tokens /etc/keeper/client-tokens]
      [--client jarvis] [--proxy http://127.0.0.1:18921] [--catalogue /etc/keeper/catalogue.json]
      [--state ~/.local/state/keeper/switch-state.json] [--dropins ~/.config/systemd/user/openclaw-gateway.service.d]
      [--validate-cmd "openclaw config validate"] [--audit-cmd "openclaw secrets audit"]
--apply      backup (0600) -> edit -> validate + audit (unresolved must not grow) -> one GET through the proxy on the
             service's catalogue probe route_path, else its probe path, with the client token (2xx needed) -> on any
             failure everything is put back.
--rollback   puts back exactly the fields --apply changed (not the whole file: other edits since are kept).
--retire     only after an --apply whose check passed. Refuses while a systemd drop-in still sets the name, or a known
             direct consumer still reads it (--force overrides the second only). Removes the env-block re-export
             (env.NAME / env.vars.NAME) from openclaw.json and the NAME line from .env. The value stays in the vault.
Exit: 0 done; 2 usage; 3 refused; 4 validate/audit failed (rolled back); 5 live check failed (rolled back).
A gateway restart (skill gateway-restart) is needed after --apply, --rollback and --retire for the gateway to see it.

Turn 16, one identity per program:
--program P  the token comes from <--program-dir>/P.token (the keeper wrote it when the program was approved) and is
             written to .env as KEEPER_TOKEN_<P>; the provider headers name ${KEEPER_TOKEN_<P>}. KEEPER_CLIENT_TOKEN is
             left as it is, so a consumer not switched yet keeps working. Before the live check, GET /whoami must say
             the token is program P and lists the service. Going back = --apply again WITHOUT --program.
--env-only   with --program: write only KEEPER_PROXY and KEEPER_TOKEN_<P> into .env (for scripts that read .env, such
             as stt.py and transcribe.py); --rollback --program P --env-only removes that line again.
"""
import argparse
import importlib.util
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
_spec = importlib.util.spec_from_file_location("move_config_keys", os.path.join(HERE, "move-config-keys.py"))
mck = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(mck)
_spec2 = importlib.util.spec_from_file_location("seal_backups", os.path.join(HERE, "seal-backups.py"))
seal_backups = importlib.util.module_from_spec(_spec2)
_spec2.loader.exec_module(seal_backups)

PLACEHOLDER = "keeper-proxy"
SERVICES = {
    "apify": {"kind": "script", "env": ["AMAZON_SHOPPER_APIFY_TOKEN"],
              "direct": [], "note": "amazon-shopper apify.mjs carries the route (repo copy; sync the workspace copy)"},
    "manus": {"kind": "script", "env": ["MANUS_API_KEY"], "direct": [],
              "note": "extensions/manus/manus-watch.py carries the route"},
    # media: the gateway's audio transcription uses a guarded fetch that refuses loopback unless the provider sets
    # request.allowPrivateNetwork (turn 09, proven in src/proxy-stream.test.ts); apply sets it, rollback restores it
    "deepinfra": {"kind": "provider", "provider": "deepinfra", "base": "/deepinfra/v1/openai", "env": ["DEEPINFRA_API_KEY"],
                  "media": True, "direct": [],
                  "note": "stt.py and transcribe.py take the keeper route when .env has KEEPER_PROXY + KEEPER_CLIENT_TOKEN "
                          "(turn 09); DeepInfra TTS (speech-provider.ts) is not used (TTS = microsoft) and is not routed"},
    "openrouter": {"kind": "provider", "provider": "openrouter", "base": "/openrouter/api/v1",
                   "env": ["CFG_MODELS_PROVIDERS_OPENROUTER_APIKEY"], "direct": [], "note": ""},
    "openai": {"kind": "provider", "provider": "openai", "base": "/openai/v1", "env": ["OPENAI_API_KEY"],
               "direct": ["the whisper / image skills that read OPENAI_API_KEY from the process environment"],
               "note": "env.OPENAI_API_KEY re-exports the key to every child process: retire removes that too"},
    "anthropic": {"kind": "retire-only", "env": ["ANTHROPIC_API_KEY"], "direct": [],
                  "note": "no gateway provider uses this key (chats run on the Claude subscription); retire after a quiet week"},
    # turn 12: extensions/google accepts the keeper's loopback base since turn 11 (keeper-base.ts). There is no
    # models.providers.google in the live config, so --apply creates it (and --rollback removes what it created).
    # The image, TTS and understanding paths take the client token from request.headers, not from headers.
    "gemini": {"kind": "provider", "provider": "google", "base": "/gemini/v1beta", "env": ["GEMINI_API_KEY"],
               "media": True, "request_headers": True, "create": {"api": "google-generative-ai", "models": []},
               "direct": ["the Live API (extensions/google/realtime-voice-provider.ts, src/gateway/voiceclaw-realtime/gemini-live.ts)",
                          "~/.openclaw/workspace/scripts/gemini-image.py", "skills/corporate-diagrams/scripts/gemini-image.py",
                          "skills/phone-recordings/scripts/gemini-diarize.py"],
               "retire_blocked": "the Live API is a WebSocket the keeper does not carry (and mints tokens through "
                                 "/v1beta/auth_tokens), and gemini-image.py and gemini-diarize.py need file upload, batch and "
                                 "download paths the catalogue refuses: they keep reading GEMINI_API_KEY",
               "note": "chat, image, TTS, understanding and embeddings through the keeper; Live API and the batch scripts stay direct"},
}


TOKEN = object()  # stands for the client token in a plan: the dry run names its source, --apply writes the value


def apply_plan(service, svc, a, services):
    """Every field --apply sets, as (file, field, value). The dry run prints this list and --apply writes exactly it
    (turn 10: the deepinfra dry run had not said that --apply sets request.allowPrivateNetwork)."""
    plan = []
    if svc["kind"] == "provider":
        pre = "models.providers.%s." % svc["provider"]
        plan += [("openclaw.json", pre + "baseUrl", a.proxy.rstrip("/") + svc["base"]),
                 ("openclaw.json", pre + "apiKey", PLACEHOLDER),
                 ("openclaw.json", pre + "headers.X-Keeper-Client", "${%s}" % a.var)]
        if svc.get("media"):
            plan.append(("openclaw.json", pre + "request.allowPrivateNetwork", True))
        if svc.get("request_headers"):
            plan.append(("openclaw.json", pre + "request.headers.X-Keeper-Client", "${%s}" % a.var))
    plan += [(".env", "KEEPER_PROXY", a.proxy), (".env", a.var, TOKEN)]
    if svc["kind"] == "script":
        plan.append((".env", "KEEPER_SERVICES", ",".join(services + ([] if service in services else [service]))))
    return plan


def set_dotted(obj, dotted, value):
    *parents, leaf = dotted.split(".")
    for k in parents:
        obj = obj.setdefault(k, {})
    obj[leaf] = value


def now():
    return time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())


def say(*a):
    print(*a)


def read_token(path, client):
    with open(path, encoding="utf-8") as f:
        for line in f:
            parts = line.split()
            if len(parts) == 2 and parts[0] == client and not line.startswith("#"):
                return parts[1]
    raise SystemExit("STOPPED: no token for client %s in the token file" % client)


def env_lines(path):
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as f:
        return f.read().splitlines()


def env_get(lines, name):
    for line in lines:
        m = re.match(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$", line)
        if m and m.group(1) == name:
            return m.group(2).strip("'\"")
    return None


def env_set(lines, name, value):
    """lines with NAME set (replaced in place, else appended). The value is written raw when safe, else single-quoted."""
    new = mck.env_line(name, value).rstrip("\n")
    out, done = [], False
    for line in lines:
        m = re.match(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=", line)
        if m and m.group(1) == name:
            if not done:
                out.append(new)
                done = True
            continue
        out.append(line)
    if not done:
        out.append(new)
    return out


def env_drop(lines, name):
    return [ln for ln in lines if not re.match(r"^\s*(?:export\s+)?%s\s*=" % re.escape(name), ln)]


def backup(path, stamp):
    if not os.path.exists(path):
        return None
    dst = "%s.bak-switch-%s" % (path, stamp)
    n = 1
    while os.path.exists(dst):  # two runs in the same second: never overwrite an earlier backup
        n += 1
        dst = "%s.bak-switch-%s-%d" % (path, stamp, n)
    fd = os.open(dst, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as f, open(path, "rb") as src:
        f.write(src.read())
    return dst


def save_json(path, obj, mode):
    mck.write_atomic(path, json.dumps(obj, indent=2, ensure_ascii=False) + "\n", mode)


def load_state(p):
    if os.path.exists(p):
        with open(p, encoding="utf-8") as f:
            return json.load(f)
    return {}


def save_state(p, st):
    os.makedirs(os.path.dirname(p), mode=0o700, exist_ok=True)
    mck.write_atomic(p, json.dumps(st, indent=1, sort_keys=True) + "\n", 0o600)


def probe_path(catalogue, service):
    """The GET the live check makes THROUGH the proxy: the probe's route_path when its key check is not a proxy path
    (DeepInfra, turn 10), else the probe path itself."""
    try:
        with open(catalogue, encoding="utf-8") as f:
            p = json.load(f)["services"].get(service, {}).get("probe") or {}
            return p.get("route_path") or p.get("path")
    except (OSError, ValueError, KeyError):
        return None


def program_var(program):
    return "KEEPER_TOKEN_" + program.upper().replace("-", "_")


def read_program_token(folder, program):
    try:
        with open(os.path.join(folder, program + ".token"), encoding="utf-8") as f:
            tok = f.readline().strip()
    except OSError as e:
        raise SystemExit("STOPPED: cannot read the token file of program %s (%s): approve the program first" % (program, e.strerror))
    if not tok:
        raise SystemExit("STOPPED: the token file of program %s is empty" % program)
    return tok


def whoami(proxy, token):
    """-> the keeper's /whoami answer for this token (names only), or {} on any failure."""
    req = urllib.request.Request(proxy.rstrip("/") + "/whoami", headers={"X-Keeper-Client": token})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read(65536))
    except (urllib.error.URLError, OSError, ValueError):
        return {}


def program_ok(a, token):
    w = whoami(a.proxy, token)
    ok = w.get("client") == a.program and w.get("program") is True and w.get("status") == "active" and a.service in (w.get("services") or [])
    say("whoami: %s" % ("program %s, active, lists %s" % (a.program, a.service) if ok else "NOT program %s with %s (%s)" % (
        a.program, a.service, json.dumps({k: w.get(k) for k in ("client", "status", "services")}))))
    return ok


def live_check(proxy, service, path, token, extra_headers=None):
    """One GET through the proxy with the client token. -> HTTP status (or 0 on a network error). Body discarded."""
    req = urllib.request.Request("%s/%s%s" % (proxy.rstrip("/"), service, path), headers=dict({"X-Keeper-Client": token}, **(extra_headers or {})))
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            r.read(65536)
            return r.status
    except urllib.error.HTTPError as e:
        return e.code
    except (urllib.error.URLError, OSError):
        return 0


def liveness_of(path, service):
    """-> (liveness, checked_at) from the keeper's published liveness file, or ("unknown", None) when it is absent."""
    try:
        with open(path, encoding="utf-8") as f:
            e = (json.load(f).get("services") or {}).get(service) or {}
    except (OSError, ValueError):
        return "unknown", None
    return e.get("liveness") or "unknown", e.get("checked_at")


def validate(a, env):
    """config validate + audit unresolved must not grow (move-config-keys.py's rule). -> (ok, before, after)."""
    r = subprocess.run(shlex.split(a.validate_cmd), env=env, capture_output=True, text=True) if a.validate_cmd else None
    after = mck.unresolved(a.audit_cmd, env)
    ok = (r is None or r.returncode == 0) and (not a.audit_cmd or (after is not None and after <= a._before))
    return ok, a._before, after


def main(argv=None):
    ap = argparse.ArgumentParser(description="Switch a service's consumers to the keeper, or retire its key from .env")
    ap.add_argument("service")
    g = ap.add_mutually_exclusive_group(required=True)
    for m in ("dry-run", "apply", "rollback", "retire"):
        g.add_argument("--" + m, action="store_true")
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--config", default=os.path.expanduser("~/.openclaw/openclaw.json"))
    ap.add_argument("--env")
    ap.add_argument("--tokens", default="/etc/keeper/client-tokens")
    ap.add_argument("--client", default="jarvis")
    ap.add_argument("--proxy", default="http://127.0.0.1:18921")
    ap.add_argument("--catalogue", default="/etc/keeper/catalogue.json")
    ap.add_argument("--state", default=os.path.expanduser("~/.local/state/keeper/switch-state.json"))
    ap.add_argument("--dropins", default=os.path.expanduser("~/.config/systemd/user/openclaw-gateway.service.d"))
    ap.add_argument("--validate-cmd", default="openclaw config validate")
    ap.add_argument("--audit-cmd", default="openclaw secrets audit")
    ap.add_argument("--liveness", default="/run/keeper/liveness.json", help="the keeper's published probe results")
    ap.add_argument("--allow-dead", action="store_true", help="apply even when the keeper's probe marked the key dead")
    ap.add_argument("--recipients", default="/etc/keeper/recipients.txt", help="who can open a sealed backup")
    ap.add_argument("--sealed-ledger", default=os.path.expanduser("~/.local/state/keeper/sealed-backups.jsonl"))
    ap.add_argument("--program", help="turn 16: switch this consumer to the program's own token")
    ap.add_argument("--program-dir", default="/var/lib/keeper-programs")
    ap.add_argument("--env-only", action="store_true", help="with --program: only the .env token line (scripts)")
    a = ap.parse_args(argv)
    if a.program and not re.match(r"^[a-z][a-z0-9-]{1,30}$", a.program):
        ap.error("bad program name")
    if a.env_only and not a.program:
        ap.error("--env-only needs --program")
    a.var = program_var(a.program) if a.program else "KEEPER_CLIENT_TOKEN"
    svc = SERVICES.get(a.service)
    if not svc:
        sys.stderr.write("unknown service; known: %s\n" % ", ".join(sorted(SERVICES)))
        return 2
    if svc["kind"] == "blocked":
        say("%s: %s" % (a.service, svc["note"]))
        return 3
    envp = a.env or os.path.join(os.path.dirname(os.path.abspath(a.config)), ".env")
    stamp = now()
    pyenv = dict(os.environ, OPENCLAW_CONFIG_PATH=os.path.abspath(a.config), OPENCLAW_STATE_DIR=os.path.dirname(os.path.abspath(a.config)))
    with open(a.config, encoding="utf-8") as f:
        raw = f.read()
    cfg = json.loads(raw)
    indent_mode = os.stat(a.config).st_mode & 0o777
    lines = env_lines(envp)
    st = load_state(a.state)
    services = [s.strip() for s in (env_get(lines, "KEEPER_SERVICES") or "").split(",") if s.strip()]

    if a.dry_run:
        say("service %s (%s): %s" % (a.service, svc["kind"], svc["note"] or "-"))
        if svc["kind"] == "provider":
            p = cfg.get("models", {}).get("providers", {}).get(svc["provider"])
            say("  provider %s: %s" % (svc["provider"], "present" if p else
                ("absent: --apply creates it with %s" % json.dumps(svc["create"]) if svc.get("create") else "ABSENT in openclaw.json")))
        if svc["kind"] == "retire-only":
            say("  --apply: nothing to switch (use --retire when nothing calls it)")
        else:
            say("  --apply sets these fields and no others:")
            for target, field, value in apply_plan(a.service, svc, a, services):
                shown = (("<program %s's token from %s, not shown>" % (a.program, a.program_dir) if a.program else
                          "<the %s client token from %s, not shown>" % (a.client, a.tokens)) if value is TOKEN
                         else value if isinstance(value, str) else json.dumps(value))
                say("    %s %s = %s" % (target, field, shown))
        say("  .env names it retires later: %s; known direct consumers: %s" % (", ".join(svc["env"]), "; ".join(svc["direct"]) or "none"))
        say("  state: %s" % json.dumps(st.get(a.service, {}).get("status", "never applied")))
        live, when = liveness_of(a.liveness, a.service)
        say("  key: %s%s" % (live, " (probed %s)" % when if when else ""))
        return 0

    if a.env_only:
        if a.rollback:
            mck.write_atomic(envp, "\n".join(env_drop(lines, a.var)) + "\n", 0o600)
            say("removed %s from %s: the scripts fall back to KEEPER_CLIENT_TOKEN" % (a.var, envp))
            return 0
        if not a.apply:
            ap.error("--env-only goes with --apply or --rollback")
        token = read_program_token(a.program_dir, a.program)
        if not program_ok(a, token):
            say("STOPPED: nothing written")
            return 5
        backup(envp, stamp)
        mck.write_atomic(envp, "\n".join(env_set(env_set(lines, "KEEPER_PROXY", a.proxy), a.var, token)) + "\n", 0o600)
        del token
        say("wrote KEEPER_PROXY and %s into %s (the value is not shown); scripts that read %s use it from their next run" % (a.var, envp, a.var))
        return 0

    if a.apply:
        if svc["kind"] == "retire-only":
            say("%s has no consumer to switch: use --retire when nothing calls it" % a.service)
            return 3
        live, when = liveness_of(a.liveness, a.service)
        if live == "dead" and not a.allow_dead:
            say("STOPPED: the keeper's probe marked the %s key dead (%s); a dead key is not switched. "
                "Run `keeperd probe %s` again after the vendor fix, or pass --allow-dead." % (a.service, when or "no time", a.service))
            return 4
        a._before = mck.unresolved(a.audit_cmd, pyenv) if a.audit_cmd else 0
        token = read_program_token(a.program_dir, a.program) if a.program else read_token(a.tokens, a.client)
        if a.program and not program_ok(a, token):
            say("STOPPED: nothing written")
            return 5
        bcfg, benv = backup(a.config, stamp), backup(envp, stamp)
        saved = {}
        if svc["kind"] == "provider":
            prov = cfg.get("models", {}).get("providers", {}).get(svc["provider"])
            created = False
            if prov is None and svc.get("create"):
                prov = cfg.setdefault("models", {}).setdefault("providers", {}).setdefault(svc["provider"], dict(svc["create"]))
                created = True
            if prov is None:
                say("STOPPED: provider %s is not in openclaw.json" % svc["provider"])
                return 3
            prior = st.get(a.service) or {}
            if prior.get("status") == "retired":
                say("STOPPED: %s is retired; --rollback first, then --apply" % a.service)
                return 3
            if prior.get("status") == "applied" and prior.get("saved"):
                # a re-apply (e.g. to add a field a newer version sets) keeps the ORIGINAL values: re-reading them now
                # would save the proxy address as "original" and a rollback would never leave the keeper (turn 09)
                saved = dict(prior["saved"])
            else:
                saved = {k: prov.get(k) for k in ("baseUrl", "apiKey")}
                saved["header_present"] = "X-Keeper-Client" in (prov.get("headers") or {})
            if created:
                saved = {"created": True}
            if svc.get("media") and "request_allow_private" not in saved:
                saved["request_allow_private"] = (prov.get("request") or {}).get("allowPrivateNetwork")
            if svc.get("request_headers") and "request_header_present" not in saved:
                saved["request_header_present"] = "X-Keeper-Client" in ((prov.get("request") or {}).get("headers") or {})
        new_lines = lines
        for target, field, value in apply_plan(a.service, svc, a, services):  # the same list the dry run prints
            value = token if value is TOKEN else value
            if target == ".env":
                new_lines = env_set(new_lines, field, value)
            else:
                set_dotted(cfg, field, value)
        mck.write_atomic(envp, "\n".join(new_lines) + "\n", 0o600)
        save_json(a.config, cfg, indent_mode)
        ok, before, after = validate(a, pyenv)
        status = 0
        if ok:
            path = probe_path(a.catalogue, a.service)
            extra = {"anthropic-version": "2023-06-01"} if a.service == "anthropic" else None
            status = live_check(a.proxy, a.service, path, token, extra) if path else -1
        if not ok or not (200 <= status < 300):
            shutil.copyfile(bcfg, a.config)
            if benv:
                shutil.copyfile(benv, envp)
                os.chmod(envp, 0o600)
            else:
                os.remove(envp)
            say("ROLLED BACK: %s" % ("validate/audit failed (unresolved %s -> %s)" % (before, after) if not ok else "live check through the proxy answered %s" % status))
            return 4 if not ok else 5
        st[a.service] = {"status": "applied", "applied_at": stamp, "check_status": status, "kind": svc["kind"], "saved": saved,
                         "backup_config": bcfg, "backup_env": benv, "program": a.program}
        save_state(a.state, st)
        say("applied %s: live check through the proxy %s; backups %s. Restart the gateway (skill gateway-restart)." % (a.service, status, bcfg))
        return 0

    if a.rollback:
        rec = st.get(a.service)
        if not rec or rec.get("status") not in ("applied", "retired"):
            say("nothing to roll back for %s" % a.service)
            return 3
        a._before = mck.unresolved(a.audit_cmd, pyenv) if a.audit_cmd else 0
        backup(a.config, stamp)
        backup(envp, stamp)
        if rec["kind"] == "provider" and rec["saved"].get("created"):
            # the tool made this provider entry: rolling back removes it whole
            cfg["models"]["providers"].pop(SERVICES[a.service]["provider"], None)
            save_json(a.config, cfg, indent_mode)
        elif rec["kind"] == "provider":
            prov = cfg["models"]["providers"][SERVICES[a.service]["provider"]]
            if "request_header_present" in rec["saved"] and not rec["saved"]["request_header_present"]:
                rh = (prov.get("request") or {}).get("headers") or {}
                rh.pop("X-Keeper-Client", None)
                if not rh and isinstance(prov.get("request"), dict):
                    prov["request"].pop("headers", None)
            for k in ("baseUrl", "apiKey"):
                if rec["saved"].get(k) is None:
                    prov.pop(k, None)
                else:
                    prov[k] = rec["saved"][k]
            if "request_allow_private" in rec["saved"]:
                req = prov.get("request") or {}
                if rec["saved"]["request_allow_private"] is None:
                    req.pop("allowPrivateNetwork", None)
                else:
                    req["allowPrivateNetwork"] = rec["saved"]["request_allow_private"]
                if req:
                    prov["request"] = req
                else:
                    prov.pop("request", None)
            if not rec["saved"].get("header_present"):
                (prov.get("headers") or {}).pop("X-Keeper-Client", None)
                if prov.get("headers") == {}:
                    prov.pop("headers")
            save_json(a.config, cfg, indent_mode)
        else:
            services = [s for s in services if s != a.service]
            mck.write_atomic(envp, "\n".join(env_set(lines, "KEEPER_SERVICES", ",".join(services))) + "\n", 0o600)
        if rec.get("status") == "retired":
            say("note: %s was retired; its .env line is in %s (a .age file opens with the keeper or recovery key: "
                "age -d -i KEY FILE.age)" % (a.service, rec.get("retire_backup_env")))
        rec["status"] = "rolled_back"
        rec["rolled_back_at"] = stamp
        save_state(a.state, st)
        say("rolled back %s. Restart the gateway." % a.service)
        return 0

    # --retire
    if svc.get("retire_blocked"):
        say("REFUSED: %s cannot be retired from .env: %s." % (a.service, svc["retire_blocked"]))
        return 3
    rec = st.get(a.service)
    if svc["kind"] != "retire-only" and (not rec or rec.get("status") != "applied" or not (200 <= rec.get("check_status", 0) < 300)):
        say("REFUSED: %s has no applied switch with a passing check" % a.service)
        return 3
    blockers = []
    if os.path.isdir(a.dropins):
        for n in sorted(os.listdir(a.dropins)):
            p = os.path.join(a.dropins, n)
            try:
                with open(p, encoding="utf-8") as f:
                    if any(re.search(r"\b%s=" % re.escape(nm), f.read()) for nm in svc["env"]):
                        blockers.append(p.replace(os.path.expanduser("~"), "~"))
            except OSError:
                continue
    if blockers:
        say("REFUSED: a systemd drop-in still sets the key, remove it there first (root of the gateway's env): %s" % ", ".join(blockers))
        return 3
    if svc["direct"] and not a.force:
        say("REFUSED: known direct consumers still read %s: %s. Switch them, then use --force." % (", ".join(svc["env"]), "; ".join(svc["direct"])))
        return 3
    a._before = mck.unresolved(a.audit_cmd, pyenv) if a.audit_cmd else 0
    bcfg, benv = backup(a.config, stamp), backup(envp, stamp)
    env_block = cfg.get("env") or {}
    for nm in svc["env"]:
        for holder in (env_block, env_block.get("vars") if isinstance(env_block.get("vars"), dict) else {}):
            if isinstance(holder.get(nm), str) and holder[nm] == "${%s}" % nm:
                del holder[nm]
    text = json.dumps(cfg)
    left = [nm for nm in svc["env"] if "${%s}" % nm in text]
    if left:
        say("REFUSED: openclaw.json still references %s outside the env block" % ", ".join(left))
        return 3
    retired_values = [v for v in (env_get(lines, nm) for nm in svc["env"]) if v and not v.startswith("${")]
    new_lines = lines
    for nm in svc["env"]:
        new_lines = env_drop(new_lines, nm)
    save_json(a.config, cfg, indent_mode)
    mck.write_atomic(envp, "\n".join(new_lines) + "\n", 0o600)
    ok, before, after = validate(a, pyenv)
    if not ok:
        shutil.copyfile(bcfg, a.config)
        shutil.copyfile(benv, envp)
        os.chmod(envp, 0o600)
        say("ROLLED BACK: validate/audit failed after retire (unresolved %s -> %s)" % (before, after))
        return 4
    # master decision 4 (turn 08 review): the backups that still hold the retired value are sealed like database backups
    sealed, seal_errors = {}, 0
    dirs = sorted({os.path.dirname(os.path.abspath(a.config)), os.path.dirname(os.path.abspath(envp))})
    for d in dirs:
        for p in seal_backups.find_backups(d):
            n = os.path.basename(p)
            if ".bak-switch-" not in n and ".bak-keeper-" not in n:
                continue
            with open(p, "rb") as f:
                body = f.read()
            if not any(v.encode() in body for v in retired_values):
                continue
            try:
                sealed[p] = seal_backups.seal_file(p, a.recipients, a.sealed_ledger, "retire %s" % a.service)
            except Exception as e:  # noqa: BLE001 - the retire stands; the failure is reported, never the value
                seal_errors += 1
                say("WARN: could not seal %s (%s); it still holds the value in clear" % (p, e.__class__.__name__))
    del retired_values
    st.setdefault(a.service, {}).update(status="retired", retired_at=stamp, retire_backup_env=sealed.get(benv, benv),
                                        retire_backup_config=sealed.get(bcfg, bcfg), sealed_backups=sorted(sealed.values()),
                                        seal_errors=seal_errors)
    save_state(a.state, st)
    say("retired %s from .env (%s); the value stays in the keeper's vault. Restart the gateway." % (", ".join(svc["env"]), a.service))
    say("sealed %d backup(s) that held the value (age, recipients %s; ledger %s)%s" % (
        len(sealed), a.recipients, a.sealed_ledger, "; %d FAILED, see WARN above" % seal_errors if seal_errors else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
