"""The secret registry at the Door (turn 25): the owner's list of every secret, behind the machine's own password.
FOR: one page that says what each secret is, who uses it and how bad a leak would be, and shows one value at a time to
     the owner. It is served by the keeper on the Door's origin (`/registry`), never by Tinker: the agent's user serves
     Tinker, so a password typed there could be read by the agent.
DERIVED: the keeper runs as its own user and cannot check a system password, so a small root helper does
     (install/keeper-pwcheck.py): the password goes to it over a unix socket and is kept nowhere here. A right password
     opens ONE session for `registry_session_seconds` (absolute, never extended), held in memory only. The session needs
     BOTH a `__Host-` cookie (HttpOnly) and a second token that only the page's script holds: cookies are not separated
     by port, so another server on the same host name receives the cookie, but never the token.
     A value is shown only for a vault or an owned entry. A tap with a passkey is needed as well, once any passkey is
     enrolled, for an entry of level critical and for a stored value nobody has classified (one critical key can sit
     in the vault many times under unclassified copies), and for any card change that would remove that need.
CHANGE: SHOW_SECONDS, GROUP_PAGE and needs_tap() are the rules; the session length is a config key.
No value and no card is ever sent over the keeper's socket; no password, value or card text is written to a log or the
ledger. The routes live under /api/registry/ and every one of them wants the Door's exact Origin.
"""
import base64
import hashlib
import hmac
import html
import json
import os
import secrets
import socket
import subprocess
import threading

import owned
import registry

SESSION_COOKIE = "__Host-keeper_registry"
TOKEN_HEADER = "X-Keeper-Registry"
SHOW_SECONDS = owned.REVEAL_SECONDS  # 60
PASSWORD_MAX = 1024
HELPER_TIMEOUT = 20
GROUP_PAGE = 200
DAY = 24 * 3600
ORDER = ("critical", "high", "unknown", "medium", "low")


def _sha(text):
    return hashlib.sha256(text.encode("utf-8", "replace")).hexdigest()


def _cookie(session_id, seconds):
    return ("Set-Cookie", "%s=%s; Max-Age=%d; Path=/; Secure; HttpOnly; SameSite=Strict" % (SESSION_COOKIE, session_id, seconds))


class RegistryDoor:
    def __init__(self, door):
        self.door, self.k, self.cfg = door, door.k, door.cfg
        self.lock = threading.Lock()
        self.session = None  # {"cookie": sha256, "token": sha256, "ends": time}
        self.alarm_path = os.path.join(self.cfg["state_dir"], "registry-lockouts.json")

    def refuse(self, status, reason):
        raise self.door.Refused(status, reason)

    # ------------------------------------------------------------------ the password and the session
    def check_password(self, data):
        """The helper's one-line answer, or "down". The bytes go to the helper's socket and nowhere else."""
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            s.settimeout(HELPER_TIMEOUT)
            s.connect(self.cfg["registry_pwcheck_socket"])
            s.sendall(data)
            s.shutdown(socket.SHUT_WR)
            buf = b""
            while b"\n" not in buf and len(buf) < 64:
                part = s.recv(64)
                if not part:
                    break
                buf += part
        except OSError:
            return "down"
        finally:
            s.close()
        return buf.split(b"\n")[0].decode("ascii", "replace")

    def unlock(self, body):
        password = body.get("password")
        data = password.encode("utf-8", "replace") if isinstance(password, str) else b""
        if not data or len(data) > PASSWORD_MAX:
            self.refuse(400, "a password of 1 to %d bytes is needed" % PASSWORD_MAX)
        answer = self.check_password(data)
        now = self.door.clock()
        if answer == "yes":
            session_id, token = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
            seconds = int(self.cfg["registry_session_seconds"])
            with self.lock:  # one session at a time: a new one ends the old one
                self.session = {"cookie": _sha(session_id), "token": _sha(token), "ends": now + seconds}
            self.door.ledger("registry-unlock", "ok")
            return 200, {"ok": True, "token": token, "seconds": seconds}, [_cookie(session_id, seconds)]
        if answer == "no":
            self.door.ledger("registry-unlock", "wrong password")
            return 403, {"error": "wrong password"}, []
        words = answer.split()
        if len(words) == 2 and words[0] == "locked" and words[1].isdigit():
            left = int(words[1])
            self.note_lockout(now, left)
            return 429, {"error": "too many wrong passwords: locked for %d minutes" % max(1, (left + 59) // 60), "locked": left}, []
        self.door.ledger("registry-unlock", "helper", answer if answer in ("down", "refused", "error") else "unclear")
        return 503, {"error": "the password check is not available on this machine"}, []

    def note_lockout(self, now, left):
        """One record and one ledger line per lock, however many tries arrive while it lasts."""
        with self.lock:
            a = self.k.vault._load(self.alarm_path)
            if now < a.get("until", 0):
                return
            a = {"until": now + left, "times": (a.get("times", []) + [now])[-20:]}
            self.k.vault._save(self.alarm_path, a)
        self.door.ledger("registry-unlock", "locked", left)

    def alarm(self):
        """For both pages: times only. None when no lock happened in the last day."""
        now = self.door.clock()
        a = self.k.vault._load(self.alarm_path)
        recent = [t for t in a.get("times", []) if now - t < DAY]
        if not recent:
            return None
        return {"locks_today": len(recent), "last": recent[-1], "locked_until": a["until"] if a.get("until", 0) > now else None}

    def require(self, headers):
        """The live session of this request, or 401. A bad request never ends somebody else's session."""
        s, now = self.session, self.door.clock()
        token = headers.get(TOKEN_HEADER) or ""
        cookies = [v for k, _, v in (c.strip().partition("=") for c in (headers.get("Cookie") or "").split(";"))
                   if k == SESSION_COOKIE]
        if not (s and now < s["ends"] and token and hmac.compare_digest(_sha(token), s["token"])
                and any(hmac.compare_digest(_sha(v), s["cookie"]) for v in cookies)):
            self.refuse(401, "locked: type the password again")
        return s

    # ------------------------------------------------------------------ what an entry is
    def holding(self, cid):
        """-> ("vault", id) or ("owned", name) when the keeper holds the value, else None."""
        kind, _, name = cid.partition(":")
        if kind in ("bound", "ssh"):
            vid = self.k.vault.bindings().get(cid if kind == "ssh" else name)
            return ("vault", vid) if vid else None
        if kind == "owned":
            return ("owned", name) if self.k.owned.find(name)[0] else None
        if kind == "vault":
            # a bound value is shown under its own name only, so that name's level is the one that applies
            if name in self.k.vault.index() and name not in self.k.vault.bindings().values():
                return ("vault", name)
        return None

    def needs_tap(self, cid, card):
        if not self.door.load("passkeys"):
            return False
        level = (card or {}).get("level")
        return level == "critical" or (cid.startswith("vault:") and level in (None, "unknown"))

    def view(self, cid, card):
        flags = self.k.registry.flags(card) if card else ["no card yet"]
        return {"id": cid, "kind": cid.split(":", 1)[0], "name": (card or {}).get("name") or cid, "card": card,
                "level": (card or {}).get("level") or "unknown", "flags": flags, "held": self.holding(cid) is not None,
                "tap": self.needs_tap(cid, card)}

    def adopted(self):
        """Stored values with no service bound to them: {id: index entry}."""
        bound = set(self.k.vault.bindings().values())
        return {vid: e for vid, e in self.k.vault.index().items() if vid not in bound}

    # ------------------------------------------------------------------ reads
    def listing(self, body):
        level = body.get("level")
        if level not in (None, "") and level not in registry.LEVELS:
            self.refuse(400, "unknown level")
        cards, proposals = self.k.registry.cards(), self.k.registry.proposals()
        ids = {c for c in cards if not c.startswith("vault:")}
        ids |= {n if n.startswith("ssh:") else "bound:" + n for n in self.k.vault.bindings()}
        ids |= {"ssh:" + n for n in self.k.ssh_keys}
        ids |= {"owned:" + e["name"] for e in self.k.owned.public()["entries"]}
        named = [self.view(c, cards.get(c)) for c in ids]
        # a classified stored value is a named secret from then on
        named += [self.view(c, v) for c, v in cards.items() if c.startswith("vault:")]
        named.sort(key=lambda v: (ORDER.index(v["level"]), v["name"].lower(), v["id"]))
        rest = [e for vid, e in self.adopted().items() if "vault:" + vid not in cards]
        rules = {}
        for e in rest:
            rule = e.get("detector") or "-"
            rules[rule] = rules.get(rule, 0) + 1
        if level:
            named = [v for v in named if v["level"] == level]
            if level != "unknown":
                rules, rest = {}, []
        return {"ok": True, "named": named, "levels": registry.LEVEL_HELP, "lockouts": self.alarm(),
                "proposals": [dict(p, pid=pid) for pid, p in sorted(proposals.items(), key=lambda kv: kv[1]["at"])],
                "adopted": {"total": len(rest), "rules": sorted(({"rule": r, "count": n} for r, n in rules.items()),
                                                                 key=lambda x: (-x["count"], x["rule"]))}}

    def group(self, body):
        rule, offset = body.get("rule"), body.get("offset", 0)
        if not isinstance(rule, str) or not isinstance(offset, int) or offset < 0:
            self.refuse(400, "a rule and an offset are needed")
        cards = self.k.registry.cards()
        rows = sorted(((e.get("created") or "", vid, e) for vid, e in self.adopted().items()
                       if (e.get("detector") or "-") == rule and "vault:" + vid not in cards), reverse=True)
        out = [{"id": "vault:" + vid, "created": created, "source": e.get("source"), "held": True,
                "tap": self.needs_tap("vault:" + vid, None)} for created, vid, e in rows[offset:offset + GROUP_PAGE]]
        return {"ok": True, "entries": out, "count": len(rows), "offset": offset, "page": GROUP_PAGE}

    # ------------------------------------------------------------------ the passkey tap
    def tap(self, body, act):
        """-> (None, who) when the request may proceed, else (the challenge to sign, None)."""
        cred = body.get("credential")
        passkeys = self.door.load("passkeys")
        bound = self.door.canon(act)
        if cred is None:
            ch = self.door._issue("registry", bound, self.door.clock())
            return {"ok": False, "need_tap": True, "act": act, "challenge": base64.urlsafe_b64encode(ch).decode().rstrip("="),
                    "rpId": self.cfg["door_rp_id"], "timeout": 120000, "allow": sorted(passkeys)}, None
        if not isinstance(cred, dict):
            self.refuse(400, "bad request")
        return None, self.door.verify_tap(cred, "registry", bound, act["act"])[:12]

    # ------------------------------------------------------------------ one value
    def show(self, body):
        cid = body.get("id")
        if not isinstance(cid, str):
            self.refuse(400, "an id is needed")
        held = self.holding(cid)
        if not held:
            self.refuse(404, "the keeper does not hold this value")
        by = "password"
        if self.needs_tap(cid, self.k.registry.get(cid)):
            ask, who = self.tap(body, {"act": "registry_show", "id": cid})
            if ask:
                return ask
            by = "passkey:" + who
        self.door.ledger("registry-show", cid, by)  # first: a showing is on record even if the answer is lost
        if held[0] == "owned":
            try:
                value = self.k.owned.reveal(held[1], by)
            except owned.OwnedError as e:
                self.refuse(e.status, e.reason)
        else:  # not Vault.decrypt: a value looked at once must not stay in the keeper's cache
            r = subprocess.run([self.cfg["age_bin"], "-d", "-i", self.cfg["key"],
                                os.path.join(self.k.vault.dir, held[1] + ".age")], capture_output=True)
            if r.returncode != 0:
                self.refuse(500, "the entry does not open")
            value = r.stdout.decode("utf-8", "replace").strip("\n")
            del r
        return {"ok": True, "id": cid, "value": value, "seconds": SHOW_SECONDS}

    # ------------------------------------------------------------------ cards
    def change(self, body, cid, before, fields, act):
        """Ask for the tap when this change would remove the need for one. -> (challenge or None, by)."""
        after = dict(before or {})
        if isinstance(fields, dict):
            after.update(fields)
        if self.needs_tap(cid, before) and not self.needs_tap(cid, after):
            ask, who = self.tap(body, act)
            return ask, "owner (passkey %s)" % who
        return None, "owner (password)"

    def edit(self, body):
        cid, fields = body.get("id"), body.get("fields")
        if not isinstance(cid, str) or not isinstance(fields, dict):
            self.refuse(400, "an id and fields are needed")
        ask, by = self.change(body, cid, self.k.registry.get(cid), fields, {"act": "registry_edit", "id": cid, "fields": fields})
        return ask or {"ok": True, "card": self.k.registry.edit(cid, fields, by)}

    def accept(self, body):
        pid = body.get("proposal")
        p = self.k.registry.proposals().get(pid) if isinstance(pid, str) else None
        if not p:
            self.refuse(404, "no such open proposal: reload the page")
        ask, by = self.change(body, p["id"], p["current"], p["fields"], {"act": "registry_accept", "proposal": pid})
        return ask or {"ok": True, "card": self.k.registry.accept(pid, by)}

    def reject(self, body):
        self.k.registry.reject(body.get("proposal"), "owner (password)")
        return {"ok": True}

    # ------------------------------------------------------------------ routing
    def handle(self, path, body, headers):
        """-> (status, answer, extra headers). `path` is what follows /api/registry/."""
        if headers.get("Origin") != self.cfg["door_origin"]:
            self.refuse(403, "wrong origin")
        if path == "unlock":
            return self.unlock(body)
        session = self.require(headers)
        if path == "lock":
            with self.lock:
                self.session = None
            self.door.ledger("registry-lock")
            return 200, {"ok": True}, [_cookie("", 0)]
        route = {"list": self.listing, "group": self.group, "show": self.show, "edit": self.edit,
                 "accept": self.accept, "reject": self.reject}.get(path)
        if not route:
            self.refuse(404, "not found")
        try:
            out = route(body)
        except registry.CardError as e:
            self.refuse(e.status, e.reason)
        out["expires_in"] = max(0, int(session["ends"] - self.door.clock()))
        return 200, out, []


# ---------------------------------------------------------------- the page (self-contained, strict CSP)
SCRIPT = r"""
const $=(t,txt,cls)=>{const e=document.createElement(t);if(txt!==undefined)e.textContent=txt;if(cls)e.className=cls;return e};
const id=x=>document.getElementById(x);
const b64u=b=>btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const unb=s=>Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')+'==='.slice((s.length+3)%4)),c=>c.charCodeAt(0));
const msg=t=>{id('msg').textContent=t};
const when=t=>t?new Date(t*1000).toLocaleString():'';
let token=null,ends=0,level='',shown=null;
function hide(){const R=id('reveal');R.replaceChildren();R.hidden=true;
  if(shown){clearTimeout(shown.t);clearInterval(shown.i);if(shown.copied&&navigator.clipboard)navigator.clipboard.writeText('').catch(()=>{});shown=null}}
function locked(why){token=null;ends=0;hide();for(const x of ['alarm','filters','proposals','named','adopted'])id(x).replaceChildren();
  id('main').hidden=true;id('login').hidden=false;id('left').textContent='';if(why)msg(why)}
async function post(path,body){
  const h={'Content-Type':'application/json'};if(token)h['X-Keeper-Registry']=token;
  const r=await fetch('/api/registry/'+path,{method:'POST',headers:h,body:JSON.stringify(body||{})});
  const j=await r.json();
  if(r.status===401){locked('Locked. Type the password again.');throw new Error(j.error)}
  if(!r.ok)throw new Error(j.error||r.status);return j}
async function tapped(path,body){
  const r=await post(path,body);if(!r.need_tap)return r;
  msg('Tap your passkey.');
  const a=await navigator.credentials.get({publicKey:{challenge:unb(r.challenge),rpId:r.rpId,timeout:r.timeout,userVerification:'required',allowCredentials:r.allow.map(i=>({type:'public-key',id:unb(i)}))}});
  const s=a.response;
  return post(path,Object.assign({},body,{credential:{id:b64u(a.rawId),clientDataJSON:b64u(s.clientDataJSON),authenticatorData:b64u(s.authenticatorData),signature:b64u(s.signature)}}))}
const guard=f=>async()=>{try{await f()}catch(e){msg('Not done: '+e.message)}};
function button(label,f){const b=$('button',label);b.onclick=guard(f);return b}
async function reveal(entry){
  hide();msg('');
  const r=await tapped('show',{id:entry});
  const R=id('reveal');R.hidden=false;
  const c=$('div',undefined,'card');c.append($('div',r.id,'k'),$('pre',r.value,'val'));
  const left=$('div','','k');let n=r.seconds;left.textContent='Hidden in '+n+' s.';
  const cp=button('Copy',async()=>{await navigator.clipboard.writeText(r.value);shown.copied=true;msg('Copied. The clipboard is emptied when this hides.')});
  const hd=$('button','Hide now');hd.onclick=hide;c.append(left,cp,hd);R.append(c);
  shown={copied:false,t:setTimeout(hide,r.seconds*1000),i:setInterval(()=>{n-=1;left.textContent='Hidden in '+n+' s.'},1000)};
  R.scrollIntoView()}
function field(c,label,v){if(v&&v.length)c.append($('div',label+': '+(Array.isArray(v)?v.join(', '):v),'k'))}
const LEVELS=['low','medium','high','critical','unknown'];
const TEXTS=[['name','Name'],['context','Context'],['use','Use'],['used_by','Used by (comma between names)'],['where','Where it lives'],['consequence','If it leaks (one sentence)'],['replace','How to replace it']];
function editor(c,v){
  if(c.querySelector('.edit'))return;
  const card=v.card||{},F=$('div',undefined,'edit'),inputs={};
  for(const [k,label] of TEXTS){const i=$('input');i.value=k==='used_by'?(card[k]||[]).join(', '):(card[k]||'');i.autocomplete='off';inputs[k]=i;const l=$('label',label);l.append(i);F.append(l)}
  const s=$('select');for(const x of LEVELS){const o=$('option',x);o.value=x;s.append(o)}s.value=card.level||'unknown';
  const ls=$('label','Level');ls.append(s);F.append(ls);
  let box=null;
  if(v.kind==='file'){box=$('input');box.type='checkbox';box.checked=!!card.open_by_choice;const l=$('label','Kept in the open by choice (level low only)');l.prepend(box);F.append(l)}
  F.append(button('Save',async()=>{
    const fields={kind:v.kind,level:s.value};
    for(const [k] of TEXTS)fields[k]=k==='used_by'?inputs[k].value.split(',').map(x=>x.trim()).filter(Boolean):inputs[k].value;
    if(box)fields.open_by_choice=box.checked;else if(card.open_by_choice)fields.open_by_choice=false;
    await tapped('edit',{id:v.id,fields:fields});msg('Saved.');await load()}),button('Cancel',async()=>F.remove()));
  c.append(F)}
function entryCard(v){
  const c=$('div',undefined,'card'),card=v.card||{};
  const top=$('div');top.append($('span',v.level,'lvl '+v.level),$('b',' '+v.name));c.append(top,$('div',v.id,'k'));
  field(c,'Context',card.context);field(c,'Use',card.use);field(c,'Used by',card.used_by);field(c,'Where',card.where);
  field(c,'If it leaks',card.consequence);field(c,'To replace it',card.replace);
  if(card.open_by_choice)c.append($('div','kept in the open by choice','k'));
  for(const f of v.flags)c.append($('div',f,'flag'));
  if(v.held)c.append(button(v.tap?'Show (passkey)':'Show',()=>reveal(v.id)));
  else c.append($('div','The keeper does not hold this value.','k'));
  c.append(button('Edit card',async()=>editor(c,v)));
  return c}
function proposal(p){
  const c=$('div',undefined,'card');c.append($('div','The agent proposes, for '+p.id+':'));
  if(p.reason)c.append($('div','The agent says: '+p.reason,'agent'));
  for(const k of Object.keys(p.fields)){const now=p.current?p.current[k]:undefined;
    if(JSON.stringify(now)===JSON.stringify(p.fields[k]))continue;
    c.append($('div',k+': '+JSON.stringify(p.fields[k])+(now===undefined?'':'   (now '+JSON.stringify(now)+')'),'k'))}
  c.append(button('Accept',async()=>{await tapped('accept',{proposal:p.pid});msg('Accepted.');await load()}),
           button('Reject',async()=>{await post('reject',{proposal:p.pid});msg('Rejected.');await load()}));
  return c}
async function openRule(box,rule,offset){
  const r=await post('group',{rule:rule,offset:offset});
  for(const e of r.entries){const row=$('div',e.id+'  '+(e.created||'')+'  '+(e.source||'')+' ','k');
    row.append(button(e.tap?'Show (passkey)':'Show',()=>reveal(e.id)),
               button('Add card',async()=>editor(row,{id:e.id,kind:'vault',card:null})));box.append(row)}
  const next=offset+r.entries.length;
  if(next<r.count){const m=button('More ('+(r.count-next)+' left)',async()=>{m.remove();await openRule(box,rule,next)});box.append(m)}}
async function load(){
  const j=await post('list',level?{level:level}:{});
  const A=id('alarm');A.replaceChildren();
  if(j.lockouts)A.append($('div','Wrong passwords locked this page '+j.lockouts.locks_today+' time(s) in the last day, last at '+when(j.lockouts.last)+'.','card agent'));
  const F=id('filters');F.replaceChildren();
  for(const l of [''].concat(['critical','high','medium','low','unknown'])){const b=button(l||'all',async()=>{level=l;await load()});if(l===level)b.className='on';F.append(b)}
  const P=id('proposals');P.replaceChildren();if(j.proposals.length)P.append($('h2','Proposals waiting ('+j.proposals.length+')'));
  for(const p of j.proposals)P.append(proposal(p));
  const N=id('named');N.replaceChildren($('h2','Named secrets ('+j.named.length+')'));
  for(const v of j.named)N.append(entryCard(v));
  const O=id('adopted');O.replaceChildren($('h2','Other stored values ('+j.adopted.total+')'));
  if(j.adopted.total)O.append($('div','Found by the scrubber, mostly repeats. Grouped by the rule that found them.','k'));
  for(const g of j.adopted.rules){const box=$('div');
    const b=button(g.rule+' ('+g.count+')',async()=>{box.replaceChildren();await openRule(box,g.rule,0)});O.append(b,box)}}
async function unlock(){
  const i=id('pw'),value=i.value;i.value='';if(!value)return;
  msg('Checking.');
  const r=await post('unlock',{password:value});
  token=r.token;ends=Date.now()+r.seconds*1000;msg('');id('login').hidden=true;id('main').hidden=false;await load()}
setInterval(()=>{if(!token)return;const n=Math.max(0,Math.round((ends-Date.now())/1000));
  id('left').textContent='Locks in '+Math.floor(n/60)+':'+String(n%60).padStart(2,'0')+' ';
  if(n<=0)locked('Locked: the session ended.')},1000);
document.addEventListener('visibilitychange',()=>{if(document.hidden)hide()});
id('go').onclick=guard(unlock);
id('pw').addEventListener('keydown',e=>{if(e.key==='Enter')guard(unlock)()});
id('lock').onclick=guard(async()=>{try{await post('lock',{})}finally{locked('Locked.')}});
id('main').hidden=true;id('reveal').hidden=true;
"""

STYLE = """.lvl{display:inline-block;padding:0 6px;border-radius:6px;border:1px solid #8a6a3b;font-size:12px}
.lvl.critical{background:#b0453a;color:#fff}.lvl.high{background:#e8a35a}.lvl.medium{background:#f1d98a}.lvl.unknown{background:#ddd}
.flag{color:#b0453a;font-size:13px}.edit label{display:block;font-size:13px;margin:4px 0}.edit input:not([type=checkbox]){width:100%;box-sizing:border-box}
button.on{background:#8a6a3b;color:#fff}"""


def page(door_origin, base_style):
    """-> {"html": bytes, "csp": str}, built like the Door's own page."""
    style = base_style + "\n" + STYLE
    sh = "'sha256-%s'" % base64.b64encode(hashlib.sha256(SCRIPT.encode()).digest()).decode()
    st = "'sha256-%s'" % base64.b64encode(hashlib.sha256(style.encode()).digest()).decode()
    csp = ("default-src 'none'; script-src %s; style-src %s; connect-src 'self'; img-src 'none'; base-uri 'none'; "
           "form-action 'none'; frame-ancestors 'none'" % (sh, st))
    body = ("<!doctype html><html lang=en><head><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>"
            "<title>Secret Keeper: registry</title><style>%s</style></head><body>"
            "<h1>Secret Keeper: the registry</h1><div class=k>This page belongs to the keeper, not to Jarvis. "
            "Type the password only when the address bar reads <code>%s/registry</code>. Do not let the browser save it.</div>"
            "<div id=msg class=msg></div>"
            "<div id=login class=card><div>The password of your account on this machine</div>"
            "<input id=pw type=password autocomplete=off> <button id=go>Unlock</button></div>"
            "<div id=reveal></div>"
            "<div id=main><div><span id=left class=k></span><button id=lock>Lock</button> <a href='/'>The Door</a></div>"
            "<div id=alarm></div><div id=filters></div><div id=proposals></div><div id=named></div><div id=adopted></div></div>"
            "<script>%s</script></body></html>") % (style, html.escape(door_origin), SCRIPT)
    return {"html": body.encode(), "csp": csp}
