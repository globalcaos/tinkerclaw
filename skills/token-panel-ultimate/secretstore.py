"""
Token Panel — first-party secret store.

Every provider credential this dashboard uses is ITS OWN credential, issued to it by you.
Nothing here reads another application's credential store.

Storage order, best first:
  1. Linux  — libsecret via `secret-tool` (the value is passed on STDIN, never in argv).
     The helper is taken from a fixed system directory (/usr/bin, /bin), never looked
     up on $PATH, so a `secret-tool` planted earlier on PATH cannot receive the secret.
  2. macOS  — the login Keychain through Security.framework (the value is passed as a
     pointer, never in argv). The `security` CLI is NOT used to write: its
     `add-generic-password -w <secret>` form puts the credential in this process's
     command line, where any local process enumerating processes can read it.
  3. A 0600 file inside a 0700 directory, ONLY if you pass --allow-plaintext-file to
     --login. Without that flag, a missing or failing keychain means the credential is not
     stored and --login says why. A file you allowed is named in a warning on every run.
     Neither the file nor its directory may be a symlink; the file is opened with
     O_NOFOLLOW and replaced atomically (temp file + rename), never written in place.

Lookup order when a collector asks for a secret:
  1. This store (keychain, or the 0600 file you allowed earlier).
  2. This tool's OWN namespaced variable, TOKEN_PANEL_<PROVIDER>_*, for CI and one-shot use.
  3. The generic provider variable (OPENAI_API_KEY, ANTHROPIC_ADMIN_API_KEY, ...) ONLY when
     you set TOKEN_PANEL_ALLOW_PROVIDER_ENV=1. Those variables belong to other tools; taking
     them silently would mean this dashboard runs on a credential nobody handed it.

Off switch: `clear_secret()` removes the secret from BOTH stores and prints the provider's
server-side revoke URL, because deleting a local copy is not revocation.

CLI:
    python3 secretstore.py --status
    python3 secretstore.py --login anthropic        # Claude usage token, read from stdin
    python3 secretstore.py --login anthropic-admin  # Anthropic Admin API key (collector)
    python3 secretstore.py --logout anthropic
    python3 secretstore.py --login openai --allow-plaintext-file   # machine without a keychain
"""

import os
import subprocess
import sys
from pathlib import Path

SERVICE = "token-panel-ultimate"

# The plain file used only when you pass --allow-plaintext-file.
FALLBACK_DIR = Path.home() / ".openclaw" / "data" / "token-panel"
FALLBACK_FILE = FALLBACK_DIR / "credentials"

# Reading a GENERIC provider variable is opt-in. `env` below is ours and is always
# honoured; `also_env` belongs to other tools and is consulted only with this set to "1".
PROVIDER_ENV_OPT_IN = "TOKEN_PANEL_ALLOW_PROVIDER_ENV"

# A file we create ourselves inside FALLBACK_DIR. Nothing is ever deleted from a
# directory that does not carry it — see _assert_safe_to_delete().
MARKER_FILE = ".token-panel-store"

# Each provider: the env var we also accept, and the page where the credential is
# revoked SERVER-SIDE. Deleting the local copy does not revoke anything.
PROVIDERS = {
    # Two Anthropic credentials of DIFFERENT kinds, kept in separate slots so neither is
    # ever sent where the other belongs. Up to 2.6.1 one "anthropic" slot fed both the
    # claude-usage-fetch OAuth call (as a Bearer token) and the collector's Admin API
    # call (as x-api-key), and ANTHROPIC_ADMIN_API_KEY could fill it — so an Admin key
    # could be sent to the OAuth endpoint and a subscription token to the Admin API.
    "anthropic": {
        # The subscription usage token you mint with `claude setup-token`. There is no
        # generic environment variable for it: none belongs to this kind of token.
        "env": "TOKEN_PANEL_ANTHROPIC_TOKEN",
        "also_env": None,
        "revoke_url": "https://claude.ai/settings",
        "revoke_note": "sign out the long-lived token there (or run `claude setup-token` again) to invalidate it server-side.",
    },
    "anthropic-admin": {
        # An Anthropic Admin API key (sk-ant-admin...), used only by the collector's
        # organisation usage report.
        "env": "TOKEN_PANEL_ANTHROPIC_ADMIN_KEY",
        "also_env": "ANTHROPIC_ADMIN_API_KEY",
        "revoke_url": "https://console.anthropic.com/settings/admin-keys",
        "revoke_note": "delete the Admin key there to revoke it server-side.",
    },
    "openai": {
        "env": "TOKEN_PANEL_OPENAI_KEY",
        "also_env": "OPENAI_API_KEY",
        "revoke_url": "https://platform.openai.com/api-keys",
        "revoke_note": "delete the API key there to revoke it server-side.",
    },
    "gemini": {
        "env": "TOKEN_PANEL_GEMINI_KEY",
        "also_env": "GEMINI_API_KEY",
        "revoke_url": "https://aistudio.google.com/apikey",
        "revoke_note": "delete the API key there to revoke it server-side.",
    },
    "manus": {
        "env": "TOKEN_PANEL_MANUS_KEY",
        "also_env": "MANUS_API_KEY",
        "revoke_url": "https://manus.im/",
        "revoke_note": "delete the key in your Manus account settings to revoke it server-side.",
    },
}

FALLBACK_WARNING = (
    "WARNING: this credential is in a plain 0600 file, because you allowed it:\n"
    "           {path}\n"
    "         Any process running as your user can read it. Once the machine has a keychain\n"
    "         (package libsecret-tools on Debian/Ubuntu), run --login again: it moves the\n"
    "         credential and removes it from the file."
)

PLAINTEXT_REFUSED = (
    "Nothing was stored: {reason}.\n"
    "This tool does not put a credential in a plain file on its own. Either\n"
    "  - install or unlock a keychain (package libsecret-tools on Debian/Ubuntu) and repeat --login,\n"
    "  - or pass the credential per run in {env}, which stores nothing,\n"
    "  - or accept a 0600 file that anything running as you can read:\n"
    "      python3 secretstore.py --login {provider} --allow-plaintext-file"
)


# Keychain helpers are executed from these directories ONLY. $PATH is not consulted:
# a writable directory early on PATH would otherwise let any binary named `secret-tool`
# receive the credential on its stdin.
TRUSTED_BIN_DIRS = ("/usr/bin", "/bin")


def _tool(binary: str) -> str | None:
    """Absolute path of a keychain helper in a trusted system directory, or None."""
    for d in TRUSTED_BIN_DIRS:
        candidate = os.path.join(d, binary)
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    return None


def _have(binary: str) -> bool:
    return _tool(binary) is not None


def backend() -> str:
    """Which store will be used: 'libsecret', 'macos', or 'file'."""
    if sys.platform == "darwin" and _have("security"):
        return "macos"
    if _have("secret-tool"):
        return "libsecret"
    return "file"


def _warn_fallback() -> None:
    print(FALLBACK_WARNING.format(path=FALLBACK_FILE), file=sys.stderr)


# ---------------------------------------------------------------------------
# macOS keychain, written through Security.framework
#
# The `security` CLI has no stdin path for a generic password: the only scriptable
# form is `add-generic-password -w <secret>`, which places the credential in argv
# where `ps`, /proc-equivalents and process-monitoring agents can read it. The
# framework entry points below take the bytes as a pointer instead, so the secret
# never becomes a command-line argument. Reads and deletes still use the CLI —
# neither of those passes the secret in argv.
# ---------------------------------------------------------------------------

def _macos_keychain_store(account: str, value: str) -> bool:
    """Store `value` in the login keychain. True if it was stored."""
    import ctypes
    import ctypes.util

    libpath = ctypes.util.find_library("Security")
    if not libpath:
        return False
    try:
        sec = ctypes.CDLL(libpath)
    except OSError:
        return False

    u32 = ctypes.c_uint32
    vp = ctypes.c_void_p

    try:
        sec.SecKeychainFindGenericPassword.argtypes = [
            vp, u32, ctypes.c_char_p, u32, ctypes.c_char_p,
            ctypes.POINTER(u32), ctypes.POINTER(vp), ctypes.POINTER(vp),
        ]
        sec.SecKeychainFindGenericPassword.restype = ctypes.c_int32
        sec.SecKeychainAddGenericPassword.argtypes = [
            vp, u32, ctypes.c_char_p, u32, ctypes.c_char_p,
            u32, ctypes.c_char_p, ctypes.POINTER(vp),
        ]
        sec.SecKeychainAddGenericPassword.restype = ctypes.c_int32
        sec.SecKeychainItemModifyAttributesAndData.argtypes = [vp, vp, u32, ctypes.c_char_p]
        sec.SecKeychainItemModifyAttributesAndData.restype = ctypes.c_int32
        sec.SecKeychainItemFreeContent.argtypes = [vp, vp]
        sec.SecKeychainItemFreeContent.restype = ctypes.c_int32
    except AttributeError:
        return False

    service = SERVICE.encode()
    acct = account.encode()
    secret = value.encode()

    length = u32()
    data = vp()
    item = vp()

    # An existing entry must be MODIFIED; SecKeychainAddGenericPassword would
    # return errSecDuplicateItem and leave the stale credential in place.
    found = sec.SecKeychainFindGenericPassword(
        None, len(service), service, len(acct), acct,
        ctypes.byref(length), ctypes.byref(data), ctypes.byref(item),
    )
    if found == 0:
        sec.SecKeychainItemFreeContent(None, data)
        return sec.SecKeychainItemModifyAttributesAndData(
            item, None, len(secret), secret
        ) == 0

    return sec.SecKeychainAddGenericPassword(
        None, len(service), service, len(acct), acct,
        len(secret), secret, None,
    ) == 0


# ---------------------------------------------------------------------------
# Fallback file (0600 inside a 0700 directory)
# ---------------------------------------------------------------------------

def _refuse_symlinks() -> None:
    """The fallback store's directory and file must be real, not links to elsewhere."""
    for p in (FALLBACK_DIR, FALLBACK_FILE):
        if p.is_symlink():
            raise PermissionError(
                f"refusing to use {p}: it is a symlink, so whoever created the link "
                f"would choose where your credentials are read from or written to."
            )


def _read_fallback() -> dict:
    _refuse_symlinks()
    try:
        fd = os.open(str(FALLBACK_FILE), os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return {}
    with os.fdopen(fd, "r") as f:
        # Checked on the descriptor we read from, so the file cannot be swapped between
        # the ownership check and the read.
        st = os.fstat(f.fileno())
        if st.st_uid != os.getuid():
            raise PermissionError(f"{FALLBACK_FILE} is not owned by you — refusing to read it.")
        if st.st_mode & 0o077:
            raise PermissionError(
                f"{FALLBACK_FILE} is group/world accessible. Run: chmod 600 {FALLBACK_FILE}"
            )
        text = f.read()
    out = {}
    for line in text.splitlines():
        if "=" in line and not line.startswith("#"):
            k, v = line.split("=", 1)
            out[k.strip()] = v.strip()
    return out


def _write_fallback(entries: dict) -> None:
    _refuse_symlinks()
    FALLBACK_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(FALLBACK_DIR, 0o700)
    # Proof that this directory is ours. --logout refuses to unlink anything that is
    # not sitting next to a marker this tool wrote itself.
    marker = FALLBACK_DIR / MARKER_FILE
    if marker.is_symlink():
        raise PermissionError(f"refusing to use {marker}: it is a symlink.")
    if not marker.exists():
        fd = os.open(str(marker), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(f"{SERVICE} credential store — do not edit by hand.\n")
    for k, v in entries.items():
        if "\n" in k or "\n" in v or "\r" in v:
            raise ValueError(f"refusing to store a credential for {k!r} that contains a newline")
    body = "".join(f"{k}={v}\n" for k, v in sorted(entries.items()))
    # Write a fresh 0600 temp file beside the store and rename it over the old one: a
    # crash leaves either the old or the new store, never a truncated one, and the
    # rename replaces a directory entry rather than writing through whatever it names.
    tmp = FALLBACK_DIR / f".credentials.{os.getpid()}.tmp"
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "w") as f:
            f.write(body)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, FALLBACK_FILE)
    except BaseException:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
        raise


def _assert_safe_to_delete(path: Path) -> None:
    """Refuse to unlink anything that is not demonstrably our own credential file.

    This is the only unlink in the skill. It runs on a path derived from $HOME, but a
    derived path is not a verified one: a symlink or a swapped directory would make
    --logout delete something the user cares about. Every condition below must hold.
    """
    if not path.is_absolute():
        raise ValueError(f"refusing to delete a relative path: {path}")

    home = Path.home().resolve()
    try:
        resolved_parent = path.parent.resolve(strict=True)
    except FileNotFoundError:
        raise ValueError(f"refusing to delete: {path.parent} does not exist")
    if home != resolved_parent and home not in resolved_parent.parents:
        raise ValueError(f"refusing to delete outside your home directory: {path}")

    if path.is_symlink():
        raise ValueError(f"refusing to delete a symlink: {path}")
    if not path.is_file():
        raise ValueError(f"refusing to delete a non-regular file: {path}")

    st = path.stat()
    if st.st_uid != os.getuid():
        raise PermissionError(f"refusing to delete a file you do not own: {path}")

    marker = path.parent / MARKER_FILE
    if not marker.is_file() or marker.is_symlink():
        raise ValueError(
            f"refusing to delete {path}: {marker} is missing, so this directory was "
            f"not created by {SERVICE}."
        )


def _forget_file_copy(provider: str) -> bool:
    """Remove `provider` from the plain file, and the file itself when it is empty."""
    entries = _read_fallback()
    if provider not in entries:
        return False
    del entries[provider]
    if entries:
        _write_fallback(entries)
    else:
        _assert_safe_to_delete(FALLBACK_FILE)
        FALLBACK_FILE.unlink()
    return True


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def set_secret(provider: str, value: str, allow_plaintext: bool = False) -> str:
    """Store a secret for `provider`. Returns the backend actually used.

    The keychain, or nothing: a missing keychain or a refused write raises PermissionError
    unless the caller passes allow_plaintext=True, which is the user's --allow-plaintext-file.
    """
    if provider not in PROVIDERS:
        raise KeyError(f"unknown provider: {provider}")

    kind = backend()
    if kind == "libsecret":
        r = subprocess.run(
            [_tool("secret-tool"), "store", f"--label={SERVICE} {provider}",
             "service", SERVICE, "account", provider],
            input=value, text=True,
        )
        if r.returncode == 0:
            _forget_file_copy(provider)
            return "keychain:libsecret"
    elif kind == "macos":
        # Security.framework, not `security -w`: the secret is passed by pointer and
        # never appears in this process's argv.
        if _macos_keychain_store(provider, value):
            _forget_file_copy(provider)
            return "keychain:macos"

    if not allow_plaintext:
        raise PermissionError(PLAINTEXT_REFUSED.format(
            reason="no OS keychain was found" if kind == "file" else "the OS keychain refused the write",
            env=PROVIDERS[provider]["env"], provider=provider,
        ))
    entries = _read_fallback()
    entries[provider] = value
    _write_fallback(entries)
    _warn_fallback()
    return "file"


def get_secret(provider: str) -> tuple[str | None, str | None]:
    """Return (secret, source) for `provider`, or (None, None) if unset.

    Store first, then the provider's environment variables.
    """
    if provider not in PROVIDERS:
        raise KeyError(f"unknown provider: {provider}")

    kind = backend()
    if kind == "libsecret":
        r = subprocess.run(
            [_tool("secret-tool"), "lookup", "service", SERVICE, "account", provider],
            capture_output=True, text=True,
        )
        if r.returncode == 0 and r.stdout.strip():
            return r.stdout.strip(), "keychain:libsecret"
    elif kind == "macos":
        r = subprocess.run(
            [_tool("security"), "find-generic-password", "-s", SERVICE, "-a", provider, "-w"],
            capture_output=True, text=True,
        )
        if r.returncode == 0 and r.stdout.strip():
            return r.stdout.strip(), "keychain:macos"

    if FALLBACK_FILE.exists() or FALLBACK_FILE.is_symlink():
        value = _read_fallback().get(provider)
        if value:
            _warn_fallback()
            return value, "file"

    spec = PROVIDERS[provider]

    # Ours, always honoured — the name says who it belongs to.
    value = os.environ.get(spec["env"])
    if value:
        return value, f"env:{spec['env']}"

    # Someone else's. OPENAI_API_KEY was exported for whatever tool the user set it up
    # for, not for this dashboard; using it silently would spend a credential nobody
    # pointed at us. Off unless explicitly switched on.
    if spec["also_env"] and os.environ.get(PROVIDER_ENV_OPT_IN) == "1":
        value = os.environ.get(spec["also_env"])
        if value:
            print(
                f"NOTE: using {spec['also_env']} from the environment because "
                f"{PROVIDER_ENV_OPT_IN}=1. That variable belongs to other tools too.",
                file=sys.stderr,
            )
            return value, f"env:{spec['also_env']}"

    return None, None


def clear_secret(provider: str) -> list[str]:
    """The off switch. Remove the secret from BOTH stores and print the revoke URL.

    Returns the list of stores it was actually removed from.
    """
    if provider not in PROVIDERS:
        raise KeyError(f"unknown provider: {provider}")

    cleared = []

    if _have("secret-tool"):
        found = subprocess.run(
            [_tool("secret-tool"), "lookup", "service", SERVICE, "account", provider],
            capture_output=True, text=True,
        )
        if found.returncode == 0 and found.stdout.strip():
            r = subprocess.run(
                [_tool("secret-tool"), "clear", "service", SERVICE, "account", provider],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
            if r.returncode == 0:
                cleared.append("keychain:libsecret")

    if sys.platform == "darwin" and _have("security"):
        r = subprocess.run(
            [_tool("security"), "delete-generic-password", "-s", SERVICE, "-a", provider],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        if r.returncode == 0:
            cleared.append("keychain:macos")

    if _forget_file_copy(provider):
        cleared.append(f"file:{FALLBACK_FILE}")

    spec = PROVIDERS[provider]
    print(f"Local copies removed: {', '.join(cleared) if cleared else 'none were stored'}")
    read_here = [spec["env"]]
    if os.environ.get(PROVIDER_ENV_OPT_IN) == "1":
        read_here.append(spec["also_env"])
    for env_name in read_here:
        if env_name and os.environ.get(env_name):
            print(f"NOTE: {env_name} is still set in this environment — unset it too.")
    print(
        f"\nThis only deleted local copies. To REVOKE the credential server-side, open:\n"
        f"  {spec['revoke_url']}\n"
        f"  ({spec['revoke_note']})"
    )
    return cleared


def status() -> None:
    print(f"backend: {backend()}")
    if backend() == "file":
        print("         (no OS keychain; --login needs --allow-plaintext-file here)")
    for provider in sorted(PROVIDERS):
        value, source = get_secret(provider)
        print(f"  {provider:<10} {'set   via ' + source if value else 'not set'}")


def main() -> int:
    import argparse

    ap = argparse.ArgumentParser(description="Token Panel credential store")
    ap.add_argument("--status", action="store_true", help="Show which providers have a stored credential")
    ap.add_argument("--login", metavar="PROVIDER", help="Store a credential (read from stdin)")
    ap.add_argument("--logout", metavar="PROVIDER", help="Remove a credential from every local store")
    ap.add_argument("--allow-plaintext-file", action="store_true",
                    help="With --login: if the keychain is missing or refuses, store the credential in a 0600 file")
    args = ap.parse_args()

    if args.login:
        if args.login not in PROVIDERS:
            print(f"Unknown provider: {args.login}. Known: {', '.join(sorted(PROVIDERS))}", file=sys.stderr)
            return 1
        if sys.stdin.isatty():
            print(f"Paste the {args.login} credential, then press Ctrl-D:", file=sys.stderr)
        value = sys.stdin.read().strip()
        if not value:
            print("Nothing read from stdin; aborted.", file=sys.stderr)
            return 1
        try:
            where = set_secret(args.login, value, allow_plaintext=args.allow_plaintext_file)
        except PermissionError as e:
            print(e, file=sys.stderr)
            return 1
        print(f"Stored {args.login} credential in: {where}")
        return 0

    if args.logout:
        if args.logout not in PROVIDERS:
            print(f"Unknown provider: {args.logout}. Known: {', '.join(sorted(PROVIDERS))}", file=sys.stderr)
            return 1
        clear_secret(args.logout)
        return 0

    status()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
