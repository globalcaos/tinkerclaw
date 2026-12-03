#!/usr/bin/env python3
"""Stage the keeper's code from ONE reviewed commit, verified object by object (turn 14, attack review finding 1).

FOR: the master installs the keeper as root, but the source tree (~/src/tinkerclaw) belongs to uid 1000, the agent's
     user. Before this, `bash ~/src/tinkerclaw/.../keeper-daemon-install.sh` ran as root whatever that tree held at the
     time: a hijacked agent could edit the installer (root code execution), keeperd.py (code with the vault key), the
     catalogue, or ~/.local/bin/age (a binary the keeper runs with its key). This tool removes the tree from the trust
     chain: it extracts the subtree of exactly the commit the master reviewed, and trusts nothing the repo says.
HOW: git (the root-owned /usr/bin/git) only reads bytes: `git cat-file --batch`, with no system or global config, no
     HOME, no replace objects, hooks and fsmonitor off. cat-file runs no filter and no hook. Every object it returns
     is hashed again here and compared with the id that pointed to it (commit -> tree -> subtrees -> blobs), so a forged
     loose object, a pack entry, a replace ref or an alternates file cannot change a byte: the chain is anchored in the
     full 40-hex commit id the master typed from his review. Symlinks, submodules and odd names are refused.
RUN (root, from the ROOT-OWNED copy /opt/keeper/bin/keeper-stage.py; the first time, after reading this file):
     python3 -I /opt/keeper/bin/keeper-stage.py /home/user/src/tinkerclaw <40-hex commit> /root/keeper-stage
     -> /root/keeper-stage/<commit>/ holds extensions/tinkerclaw-secret-keeper and a MANIFEST (sha256 per file).
     Then: bash /root/keeper-stage/<commit>/install/keeper-daemon-install.sh  (the verified copy, never the tree).
"""
import hashlib
import os
import re
import stat
import subprocess
import sys

SUBTREE = "extensions/tinkerclaw-secret-keeper"
SHA1 = re.compile(r"^[0-9a-f]{40}$")
NAME_OK = re.compile(r"^[A-Za-z0-9_.+@-][A-Za-z0-9_.+@ -]{0,200}$")
GIT_ENV = {"PATH": "/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "HOME": "/nonexistent",
           "GIT_NO_REPLACE_OBJECTS": "1", "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0", "LC_ALL": "C"}


class StageError(Exception):
    pass


class Objects:
    """Reads objects through one `git cat-file --batch` and verifies each by hashing it again."""

    def __init__(self, repo, git="/usr/bin/git"):
        gitdir = os.path.join(repo, ".git")
        if not os.path.isdir(gitdir):
            raise StageError("not a git repository: %s" % repo)
        self.p = subprocess.Popen([git, "-c", "safe.directory=*", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
                                   "--git-dir=" + gitdir, "cat-file", "--batch"],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=GIT_ENV, cwd="/")

    def get(self, oid, want):
        self.p.stdin.write(oid.encode() + b"\n")
        self.p.stdin.flush()
        head = self.p.stdout.readline().split()
        if len(head) != 3 or head[0].decode() != oid:
            raise StageError("object %s missing" % oid)
        typ, size = head[1].decode(), int(head[2])
        data = self.p.stdout.read(size)
        self.p.stdout.read(1)  # the newline after the content
        if typ != want:
            raise StageError("object %s is a %s, expected a %s" % (oid, typ, want))
        if hashlib.sha1(b"%s %d\0" % (typ.encode(), len(data)) + data).hexdigest() != oid:
            raise StageError("object %s does not hash to its id: the repository was tampered with" % oid)
        return data

    def close(self):
        self.p.stdin.close()
        self.p.wait(timeout=30)


def tree_entries(data):
    out, i = [], 0
    while i < len(data):
        sp = data.index(b" ", i)
        nul = data.index(b"\0", sp)
        mode, name = data[i:sp].decode(), data[sp + 1:nul].decode("utf-8")
        out.append((mode, name, data[nul + 1:nul + 21].hex()))
        i = nul + 21
    return out


def stage(repo, commit, dest_root, subtree=SUBTREE, git="/usr/bin/git"):
    """-> (dest dir, manifest lines). Raises StageError on anything that does not verify."""
    if not SHA1.match(commit):
        raise StageError("give the FULL 40-hex commit id from the review (a short id or a branch name is refused)")
    objs = Objects(repo, git)
    try:
        c = objs.get(commit, "commit")
        m = re.match(rb"tree ([0-9a-f]{40})\n", c)
        if not m:
            raise StageError("commit without a tree line")
        tree = m.group(1).decode()
        for part in subtree.split("/"):
            hit = [e for e in tree_entries(objs.get(tree, "tree")) if e[1] == part]
            if len(hit) != 1 or hit[0][0] != "40000":
                raise StageError("%s is not a directory in that commit" % subtree)
            tree = hit[0][2]
        dest = os.path.join(dest_root, commit)
        if os.path.lexists(dest):
            raise StageError("%s exists already: remove it first (a stage is never merged into)" % dest)
        os.makedirs(dest_root, mode=0o700, exist_ok=True)
        os.mkdir(dest, 0o700)
        manifest = []

        def walk(tree_id, rel):
            for mode, name, oid in tree_entries(objs.get(tree_id, "tree")):
                if not NAME_OK.match(name) or name in (".", ".."):
                    raise StageError("odd name in the tree: refused")
                path = os.path.join(rel, name)
                full = os.path.join(dest, path)
                if mode == "40000":
                    os.mkdir(full, 0o755)
                    walk(oid, path)
                elif mode in ("100644", "100755"):
                    data = objs.get(oid, "blob")
                    fd = os.open(full, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o755 if mode == "100755" else 0o644)
                    with os.fdopen(fd, "wb") as f:
                        f.write(data)
                    manifest.append("%s  %s" % (hashlib.sha256(data).hexdigest(), path))
                else:
                    raise StageError("%s is a symlink or a submodule (mode %s): refused" % (path, mode))
        walk(tree, "")
    finally:
        objs.close()
    with open(os.path.join(dest, "MANIFEST"), "w") as f:
        f.write("commit %s\n" % commit + "\n".join(sorted(manifest, key=lambda x: x.split("  ", 1)[1])) + "\n")
    os.chmod(os.path.join(dest, "MANIFEST"), stat.S_IRUSR | stat.S_IWUSR)
    return dest, manifest


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 3:
        sys.stderr.write("usage: keeper-stage.py <repo> <40-hex commit> <dest root>\n")
        return 2
    try:
        dest, manifest = stage(*argv)
    except (StageError, OSError, ValueError) as e:
        sys.stderr.write("STOPPED: %s\n" % e)
        return 3
    print("staged %d files of %s at %s (MANIFEST beside them)" % (len(manifest), argv[1], dest))
    print("next, as root: bash %s/install/keeper-daemon-install.sh" % dest)
    return 0


if __name__ == "__main__":
    sys.exit(main())
