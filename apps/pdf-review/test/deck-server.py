"""HTTP contract for HTML decks. Run with .venv/bin/python test/deck-server.py.

The app copy is disposable too. No shared papers links, desktop, real jobs or live state.
"""
import hashlib
import http.client
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import parse_qs, quote, urlencode, urlsplit

APP = Path(__file__).resolve().parents[1]
DECKS = APP / "test/decks"


class DeckServer(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory(prefix="deck-server-")
        cls.addClassCleanup(tmp.cleanup)
        home = cls.home = Path(tmp.name)
        app = cls.app = home / "app"
        app.mkdir()
        for src in [APP / "open-pdf", *APP.glob("*.py")]:
            shutil.copy(src, app)
        (app / "viewer").symlink_to(APP / "viewer")
        (app / "scripts").symlink_to(APP / "scripts")
        cls.state, cls.docs, cls.trash = home / "state", home / "Documents", home / "trash"
        cls.books = cls.docs / "books"
        cls.books.mkdir(parents=True)
        cls.state.mkdir()
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            cls.port = sock.getsockname()[1]
        cls.env = dict(os.environ, HOME=str(home), TMPDIR=str(home), TC_SESSION_KEY="",
                       PDF_REVIEW_PORT=str(cls.port), PDF_REVIEW_STATE=str(cls.state),
                       PDF_REVIEW_OPEN_ROOTS=str(cls.docs), PDF_REVIEW_BUILD_ROOTS=str(cls.docs),
                       PDF_REVIEW_BOOKS=str(cls.books), PDF_REVIEW_TRASH=str(cls.trash),
                       PDF_REVIEW_DOOR="https://door.invalid/pdf", PDF_REVIEW_REVIEWER_TAG="tester", PATH=f"{home}:{os.environ['PATH']}")
        # A failed readiness probe must never start a system service.
        for name in ("systemctl", "notify-send"):
            (home / name).write_text("#!/bin/sh\nexit 1\n")
            (home / name).chmod(0o755)
        # Record longjob arguments only. The test runs the exact deck prep command separately.
        (home / "node").write_text(f"#!{sys.executable}\n" + """
import json, sys
from pathlib import Path
home = Path.home()
(home / "job.json").write_text(json.dumps(sys.argv[1:]))
sys.exit(1 if (home / "fail-job").exists() else 0)
""")
        (home / "node").chmod(0o755)
        log = home / "server.log"
        with log.open("wb") as out:
            # Only disposable stand-ins can be launched by the server, including desktop editors.
            server = subprocess.Popen([sys.executable, app / "server.py"], env=dict(cls.env, PATH=str(home)),
                                      stdout=out, stderr=out, cwd=app)
        cls.addClassCleanup(server.wait, timeout=10)
        cls.addClassCleanup(server.terminate)
        for _ in range(200):
            if server.poll() is not None:
                break
            try:
                with socket.create_connection(("127.0.0.1", cls.port), timeout=1):
                    return
            except OSError:
                time.sleep(0.1)
        raise RuntimeError(log.read_text())

    def setUp(self):
        self.folder = self.docs / self._testMethodName
        self.folder.mkdir()

    def request(self, method, url, data=None, status=200, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        try:
            conn.request(method, url, body=data, headers=headers or {})
            response = conn.getresponse()
            body = response.read()
            expected = status if isinstance(status, tuple) else (status,)
            self.assertIn(response.status, expected, (method, url, response.status, body[:300]))
            return response.headers, body
        finally:
            conn.close()

    def api(self, route, path=None, method="GET", body=None, status=200, **query):
        if path is not None:
            query["path"] = path
        raw = json.dumps(body).encode() if body is not None else None
        headers, data = self.request(method, "/api/" + route + "?" + urlencode(query), raw, status,
                                     {"Content-Type": "application/json"})
        return json.loads(data) if headers.get_content_type() == "application/json" else None

    def deck(self, name="talk.html", kind="sections", folder=None):
        path = (folder or self.folder) / name
        shutil.copy(DECKS / f"server-{kind}.html", path)
        return path

    def link(self, path):
        result = self.api("open", method="POST", body={"path": str(path)})
        folder = hashlib.sha1(str(path.parent).encode()).hexdigest()[:10]
        where = f"/papers/open/{folder}/{path.name}"
        self.assertEqual(result, {"path": where, "name": path.name})
        self.assertEqual((self.app / where[1:]).readlink(), path)
        return where

    def test_desktop_and_phone_make_the_same_link_and_register_origin(self):
        for name in ("Sun & Sea #1.html", "Notes.HTM"):
            path = self.deck(name)
            cli = [sys.executable, self.app / "open-pdf"]
            result = subprocess.run([*cli, "--link", path.as_uri()], env=dict(self.env, TC_SESSION_KEY="chat:sky"),
                                    text=True, capture_output=True, check=True)
            where = self.link(path)
            url = urlsplit(result.stdout.strip())
            self.assertEqual((url.netloc, url.path), ("door.invalid", "/pdf/viewer/web/viewer.html"))
            self.assertEqual(parse_qs(url.query), {"file": ["/pdf" + where]})
            self.assertEqual(self.api("origin", where)["session"], "chat:sky")
            dry = self.folder / (name + ".urls")
            subprocess.run([*cli, path], env=dict(self.env, PDF_REVIEW_DRY=str(dry)), check=True)
            local = urlsplit(dry.read_text().strip())
            self.assertEqual(local.path, "/viewer/web/viewer.html")
            self.assertEqual(parse_qs(local.query)["file"], [quote(where)])

    def test_open_and_trash_retain_root_and_link_checks(self):
        other = self.deck("outside.html", folder=self.home)
        for path, code in ((other, 403), (self.deck("notes.txt"), 404), (self.folder / "none.htm", 404)):
            self.api("open", method="POST", body={"path": str(path)}, status=code)
        link = self.app / "papers/forbidden.html"
        link.parent.mkdir(exist_ok=True)
        link.symlink_to(other)
        self.api("trash", "/papers/forbidden.html", "POST", status=403)
        self.assertTrue(other.is_file())
        self.assertNotIn("/papers/forbidden.html", [f["path"] for f in self.api("history")["files"]])
        self.deck("fixture.htm", folder=link.parent)
        self.api("trash", "/papers/fixture.htm", "POST", status=403)

    def test_edit_source_tries_only_text_editors(self):
        target = self.deck("Clouds at dusk.html")
        where = self.link(target)
        log = self.home / "editor.log"
        for name in ("gio", "gedit", "gnome-text-editor"):
            stub = self.home / name
            stub.write_text('#!/bin/sh\nprintf "%s\\n" "$0" "$@" > "$HOME/editor.log"\n')
            stub.chmod(0o755)
            self.addCleanup(stub.unlink, missing_ok=True)
        for editor in ("gnome-text-editor", "gedit"):
            result = self.api("edit", where, "POST")
            self.assertEqual(result["path"], str(target))
            for _ in range(100):
                if log.exists() and log.stat().st_size:
                    break
                time.sleep(0.01)
            self.assertEqual(log.read_text().splitlines(), [str(self.home / editor), str(target)])
            log.unlink()
            (self.home / editor).unlink()
        error = self.api("edit", where, "POST", status=500)["error"]
        self.assertIn("gnome-text-editor or gedit", error)
        self.assertFalse(log.exists())

    def test_only_deck_font_script_and_style_destinations_get_cors(self):
        where = self.link(self.deck()).replace("/papers/", "/deck-frame/")
        asset = where.rsplit("/", 1)[0] + "/theme.css"
        (self.folder / "theme.css").write_text("body { color: olive }")
        for dest in (None, "empty", "image", "document", "iframe", "font", "script", "style"):
            with self.subTest(dest=dest):
                request = {"Origin": "null"}
                if dest:
                    request["Sec-Fetch-Dest"] = dest
                headers, _ = self.request("GET", asset, headers=request)
                self.assertIn("Sec-Fetch-Dest", headers["Vary"])
                expected = "null" if dest in ("font", "script", "style") else None
                self.assertEqual(headers["Access-Control-Allow-Origin"], expected)
                self.assertIsNone(self.request("GET", where, headers=request)[0]["Access-Control-Allow-Origin"])

    def test_raw_deck_is_always_a_download_including_directory_indexes(self):
        for name in ("Deck #1.HTML", "index.htm", "index.html"):
            directory = self.folder / name
            directory.mkdir()
            path = self.deck(name, folder=directory)
            where = self.link(path)
            urls = [quote(where) + "?v=1", quote(where).replace(".", "%2E")]
            if name.startswith("index"):
                urls.append(where.rsplit("/", 1)[0] + "/")
            for url in urls:
                for method in ("GET", "HEAD"):
                    headers, data = self.request(method, url, headers={"Accept-Encoding": "gzip"})
                    self.assertEqual(headers["Content-Disposition"], "attachment")
                    self.assertEqual(headers.get_content_type(), "application/octet-stream")
                    self.assertEqual(headers["X-Content-Type-Options"], "nosniff")
                    self.assertEqual(int(headers["Content-Length"]), path.stat().st_size)
                    self.assertEqual(data, path.read_bytes() if method == "GET" else b"")
        headers, _ = self.request("GET", "/viewer/web/viewer.html")
        self.assertEqual(headers.get_content_type(), "text/html")
        self.assertIsNone(headers["Content-Disposition"])

    def test_library_recent_books_hide_reopen_trash(self):
        path = self.deck("Island.htm", "single", self.books)
        path.with_suffix(".md").write_text("## Chapter 1: Unrelated source\n")
        self.deck("Island-before-edit.html", folder=self.books)
        books = self.api("books")["files"]
        self.assertEqual([x["name"] for x in books], [path.name])
        self.assertIsNone(books[0]["path"])
        where = self.link(path)
        pdf = self.folder / "paper.pdf"
        pdf.write_bytes(b"%PDF-1.4\n")
        paper = self.link(pdf)
        self.assertEqual(self.request("HEAD", paper)[0].get_content_type(), "application/pdf")
        self.api("opened", paper, "POST")
        time.sleep(0.01)
        self.assertTrue(self.api("opened", where, "POST")["recorded"])
        first = self.api("history")["files"][0]
        self.assertEqual((first["path"], first["book"], first["blue"]), (where, True, 0))
        book = self.api("books")["files"][0]
        self.assertEqual((book["path"], book["kind"], book["opened"], book["marks"]), (where, "notes", first["at"], 0))
        self.api("hide", where, "POST")
        self.assertNotIn(where, [x["path"] for x in self.api("history")["files"]])
        time.sleep(0.01)
        self.api("opened", where, "POST")
        self.assertEqual(self.api("history")["files"][0]["path"], where)
        moved = Path(self.api("trash", where, "POST")["trash"])
        self.assertEqual(moved, self.trash / "files" / path.name)
        self.assertTrue(moved.is_file())
        self.assertFalse(path.exists())
        self.assertIn(quote(str(path)), (self.trash / "info" / (path.name + ".trashinfo")).read_text())
        self.assertNotIn(where, [x["path"] for x in self.api("history")["files"]])
        self.assertEqual(self.api("books")["files"], [])

    def test_bookmark_by_served_path_and_watch(self):
        path = self.deck("Equal%20name.htm")
        where = self.link(path)
        other = self.link(self.deck("Equal name.htm"))
        position = {"index": 1, "sentence": 4}
        self.api("bookmark", method="PUT", doc=where, body=position)
        self.assertEqual(self.api("bookmark", doc=where), position)
        self.assertEqual(self.api("bookmark", doc=other), {})
        self.assertEqual(json.loads((self.state / "bookmarks.json").read_text())[where], position)
        sig = self.api("watch", where, wait=0)["sig"]
        head, _ = self.request("HEAD", quote(where))
        self.assertEqual(sig, head["Last-Modified"] + "|" + head["Content-Length"])
        self.assertFalse(self.api("watch", where, wait=0, sig=sig)["changed"])
        other_sig = self.api("watch", other, wait=0)["sig"]
        path.write_text("<body>Updated.</body>")
        self.assertTrue(self.api("watch", where, wait=0, sig=sig)["changed"])
        self.assertFalse(self.api("watch", other, wait=0, sig=other_sig)["changed"])
        self.assertEqual(self.api("bookmark", doc=where), position)

    def sidecar(self, where):
        return self.state / "deck-comments" / (hashlib.sha256(where.encode()).hexdigest() + ".json")

    def test_comment_crud_revision_and_book_count(self):
        path = self.deck("Notes #2.HTML", folder=self.books)
        self.addCleanup(path.unlink)
        where = self.link(path)
        self.assertEqual(self.api("deck-comments", where), {"rev": 0, "comments": []})
        comment = {"index": 1, "quote": "bees", "before": "Count ", "after": " & butterflies.",
                   "note": "Specify a species.", "author": "other"}
        added = self.api("deck-comments", where, "POST", {"rev": 0, "op": "add", "comment": comment})
        self.assertEqual(added["rev"], 1)
        item, = added["comments"]
        self.assertTrue(item["id"] and item["at"])
        self.assertEqual(item, {**comment, "id": item["id"], "at": item["at"], "author": "tester"})
        self.assertEqual(self.api("books")["files"][0]["marks"], 1)
        edited = self.api("deck-comments", where, "POST",
                          {"rev": 1, "op": "edit", "id": item["id"], "comment": {"note": "Count moths too."}})
        self.assertEqual(edited, {"rev": 2, "comments": [{**item, "note": "Count moths too."}]})
        stale = self.api("deck-comments", where, "POST", {"rev": 1, "comments": []}, 409)
        self.assertEqual(stale["rev"], 2)
        self.assertEqual(json.loads(self.sidecar(where).read_text()), edited)
        self.assertEqual(self.api("deck-comments", where), edited)
        self.assertEqual(self.api("deck-comments", self.link(self.deck(path.name)))["comments"], [])
        removed = self.api("deck-comments", where, "POST", {"rev": 2, "op": "delete", "id": item["id"]})
        self.assertEqual(removed, {"rev": 3, "comments": []})
        self.assertEqual(self.api("books")["files"][0]["marks"], 0)
        self.assertEqual(path.read_bytes(), (DECKS / "server-sections.html").read_bytes())

    def test_concurrent_list_replacements_have_one_winner(self):
        where = self.link(self.deck())
        def save(note):
            return self.api("deck-comments", where, "POST", {"rev": 0, "comments": [
                {"id": "a", "index": 0, "note": note, "at": 123}]}, (200, 409))

        with ThreadPoolExecutor(max_workers=2) as pool:
            replies = list(pool.map(save, ["first", "second"]))
        winner, = [r for r in replies if "error" not in r]
        loser, = [r for r in replies if "error" in r]
        self.assertEqual(winner["rev"], 1)
        self.assertEqual(loser["comments"], winner["comments"])
        self.assertEqual(self.api("deck-comments", where), winner)
        self.assertFalse(self.sidecar(where).with_suffix(".tmp").exists())

    def test_comment_validation_and_damaged_state(self):
        where = self.link(self.deck("slides.htm"))
        pdf = self.folder / "slides.pdf"
        pdf.write_bytes(b"%PDF-1.4\n")
        pdf = self.link(pdf)
        for bad in ["/viewer/web/viewer.html", "/papers/../viewer/web/viewer.html", "/papers/gone.htm", pdf]:
            for method in ["GET", "POST"]:
                self.api("deck-comments", bad, method, {"rev": 0, "comments": []}, 404)
        item = {"id": "a", "index": 0, "note": "One"}
        for bad in [{}, {"rev": False, "comments": []}, {"rev": 0, "comments": [item, item]},
                    {"rev": 0, "comments": [{**item, "index": -1}]},
                    {"rev": 0, "comments": [{**item, "note": []}]}, {"rev": 0, "op": "clear"}]:
            self.api("deck-comments", where, "POST", bad, 400)
        self.assertFalse(self.sidecar(where).exists())
        self.sidecar(where).parent.mkdir(exist_ok=True)
        self.sidecar(where).write_text("{")
        self.api("deck-comments", where, status=500)
        self.api("deck-comments", where, "POST", {"rev": 0, "comments": []}, 500)
        self.assertEqual(self.sidecar(where).read_text(), "{")

    def job(self):
        args = json.loads((self.home / "job.json").read_text())
        self.assertEqual(args[:2], [str(self.home / ".claude/skills/longjob/scripts/longjob.mjs"), "run"])
        return dict(zip(args[2::2], args[3::2]))

    def test_apply_dispatch_origin_pending_and_failed_wake(self):
        path = self.deck("Sailor's notes & cues.htm", "friday")
        other = self.deck(path.name, folder=self.docs)
        where, elsewhere = self.link(path), self.link(other)
        self.api("origin", where, status=404)
        self.api("redo", where, "POST", status=409)
        session = "agent:main:sky"
        for link in (where, elsewhere):
            self.api("origin", link, "POST", {"session": session})
        self.assertFalse(self.api("origin", where, "POST", {"session": "agent:cron:other"})["ok"])
        self.assertEqual(self.api("origin", where)["session"], session)
        self.api("deck-comments", where, "POST", {"rev": 0, "comments": [
            {"id": "p1", "index": 0, "note": "Set a time."},
            {"id": "p2", "index": 1, "note": "Add the date.", "quote": "midnight",
             "before": "peaks at ", "after": "."}]})
        reply = self.api("redo", where, "POST")
        self.assertEqual((reply["applying"], reply["chat"], reply["chatHref"]),
                         (1, "sky", "/tinker/?tab=agent%3Amain%3Asky"))
        job = self.job()
        self.assertEqual(job["--session"], session)
        self.assertTrue(job["--id"].startswith("pdfredo-"))
        self.assertIn("deck-apply-prep.sh", job["--cmd"])
        self.assertNotIn("pdf-apply-prep.sh", job["--cmd"])
        self.assertIn(str(path), job["--wake-text"])
        self.assertIn("keep a copy", job["--wake-text"])
        self.assertIn("directly to the HTML", job["--wake-text"])
        subprocess.run(["bash", "-c", job["--cmd"]], env=self.env, cwd=self.home, check=True)
        output = Path(job["--wake-file"])
        self.assertTrue(output.is_relative_to(self.home))
        self.assertEqual(output.stat().st_mode & 0o077, 0)
        prep = output.read_text()
        first, second = prep.split("\n\nSelection: ")
        self.assertTrue(second.startswith("peaks at «midnight».\nNote (p2): Add the date.\nSlide 2 — "))
        self.assertIn("Slide text (hint):", second)
        for text in ("Slide 1 — Night watch", "Bring a red lamp.", "Set a time."):
            self.assertIn(text, first)
        for text in ("Moon & tides", "The tide peaks at midnight.", "«midnight»", "Add the date."):
            self.assertIn(text, second)
        self.assertNotIn("midnight", first)
        self.assertNotIn("red lamp", second)
        self.assertNotIn("replaceState", prep)
        self.assertEqual(len(self.api("origin", where)["rounds"]), 1)
        self.assertEqual(self.api("origin", elsewhere)["applying"], 0)

        fail = self.home / "fail-job"
        fail.touch()
        try:
            self.api("redo", where, "POST", status=500)
        finally:
            fail.unlink()
        self.assertEqual(self.api("origin", where)["applying"], 1)
        self.assertEqual(self.api("redo", where, "POST")["applying"], 2)
        time.sleep(0.01)
        path.write_text("<html><body>The edited version.</body></html>")
        # One rewrite answers only the oldest round; the second press waits for its own rewrite.
        self.assertEqual(self.api("origin", where)["applying"], 1)
        time.sleep(0.01)
        path.write_text("<html><body>The second edited version.</body></html>")
        self.assertEqual(self.api("origin", where)["applying"], 0)
        self.assertEqual(self.api("origin", where)["rounds"], [])
        state = self.api("deck-comments", where)
        self.assertEqual((state["rev"], state["comments"], state["pending"]), (2, [], []))
        self.assertEqual([c["id"] for c in state["applied"]], ["p1", "p2"])

    def test_apply_keeps_highlights_without_notes(self):
        path = self.deck()
        where = self.link(path)
        self.api("origin", where, "POST", {"session": "chat:hills"})
        self.api("deck-comments", where, "POST", {"rev": 0, "comments": [
            {"id": "mark", "index": 0, "quote": "north", "note": ""},
            {"id": "note", "index": 0, "quote": "shore", "note": "Check the shore."}]})
        self.api("redo", where, "POST")
        pending, = self.api("deck-comments", where)["pending"]
        self.assertEqual(pending["ids"], ["note"])
        path.write_text("<body>The updated hills.</body>")
        state = self.api("deck-comments", where)
        self.assertEqual([c["id"] for c in state["comments"]], ["mark"])
        self.assertEqual([c["id"] for c in state["applied"]], ["note"])

    def test_apply_archives_only_dispatched_notes_and_books_sees_it_first(self):
        path = self.deck("Hills.html", folder=self.books)
        self.addCleanup(path.unlink)
        where = self.link(path)
        self.api("origin", where, "POST", {"session": "chat:hills"})

        def save(rev, cid):
            return self.api("deck-comments", where, "POST", {"rev": rev, "op": "add", "comment": {
                "id": cid, "index": 0, "note": f"Check {cid}."}})

        def counts():
            row, = self.api("books")["files"]
            return row["marks"], row["applying"]

        def prep():
            job = self.job()
            subprocess.run(["bash", "-c", job["--cmd"]], env=self.env, cwd=self.home, check=True)
            return Path(job["--wake-file"]).read_text()

        old, = save(0, "altitude")["comments"]
        self.api("redo", where, "POST")
        self.assertEqual(counts(), (1, 1))
        sent = self.api("deck-comments", where)["pending"]
        self.assertEqual([p["ids"] for p in sent], [["altitude"]])
        self.api("deck-comments", where, "POST", {"rev": 1, "op": "delete", "id": "altitude"}, 400)
        later = save(1, "rainfall")["comments"][-1]
        first = prep()
        self.assertIn("Check altitude.", first)
        self.assertNotIn("Check rainfall.", first)
        path.write_text("<body>The updated hills.</body>")
        self.assertEqual(counts(), (1, 0))
        state = self.api("deck-comments", where)
        self.assertEqual((state["rev"], state["comments"], state["applied"]), (3, [later], [old]))
        self.api("deck-comments", where, "POST", {"rev": 2, "comments": [old, later]}, 409)
        self.api("deck-comments", where, "POST", {"rev": 3, "comments": [old, later]}, 400)
        self.api("redo", where, "POST")
        second = prep()
        self.assertNotIn("Check altitude.", second)
        self.assertIn("Check rainfall.", second)
        path.write_text("<body>The final hills.</body>")
        self.assertEqual(counts(), (0, 0))
        self.assertEqual(save(4, "snow")["applied"], [old, later])
        self.assertEqual(counts(), (1, 0))

    def test_one_rewrite_retires_only_the_oldest_overlapping_round(self):
        path = self.deck()
        where = self.link(path)
        self.api("origin", where, "POST", {"session": "chat:overlap"})
        a, = self.api("deck-comments", where, "POST", {"rev": 0, "op": "add", "comment": {
            "id": "a", "index": 0, "note": "Check a."}})["comments"]
        self.api("redo", where, "POST")
        b = self.api("deck-comments", where, "POST", {"rev": 1, "op": "add", "comment": {
            "id": "b", "index": 0, "note": "Check b."}})["comments"][-1]
        self.api("redo", where, "POST")
        job_b = self.job()
        path.write_text("<body>First rewrite.</body>")
        state = self.api("deck-comments", where)
        self.assertEqual([c["id"] for c in state["applied"]], ["a"])
        self.assertEqual([c["id"] for c in state["comments"]], ["b"])
        self.assertEqual([p["ids"] for p in state["pending"]], [["b"]])
        subprocess.run(["bash", "-c", job_b["--cmd"]], env=self.env, cwd=self.home, check=True)
        self.assertIn("Check b.", Path(job_b["--wake-file"]).read_text())
        path.write_text("<body>Second rewrite.</body>")
        state = self.api("deck-comments", where)
        self.assertEqual((state["comments"], state["applied"], state["pending"]), ([], [a, b], []))

    def test_failed_or_expired_apply_keeps_comments_open(self):
        path = self.deck()
        where = self.link(path)
        self.api("origin", where, "POST", {"session": "chat:forest"})
        before = self.api("deck-comments", where, "POST", {"rev": 0, "op": "add",
                          "comment": {"index": 0, "note": "Check the path."}})
        fail = self.home / "fail-job"
        fail.touch()
        try:
            self.api("redo", where, "POST", status=500)
        finally:
            fail.unlink()
        path.write_text("<body>New path.</body>")
        self.assertEqual(self.api("deck-comments", where)["comments"], before["comments"])
        self.api("redo", where, "POST")
        state = self.api("deck-comments", where)
        state["pending"][0]["at"] -= 3600 * 10**9
        self.sidecar(where).write_text(json.dumps(state))
        self.assertEqual(self.api("origin", where)["applying"], 0)
        self.assertEqual(self.api("deck-comments", where)["comments"], before["comments"])

    def test_apply_names_matching_build_source_without_running_it(self):
        path = self.deck()
        where = self.link(path)
        self.api("origin", where, "POST", {"session": "chat:garden"})
        (path.parent / "build-a.sh").write_text("# makes other.html\n")
        source = path.parent / "build-garden.sh"
        source.write_text(f"# makes {path.name}\ntouch '{self.home / 'ran'}'\n")
        self.api("redo", where, "POST")
        job = self.job()
        self.assertIn(str(source), job["--wake-text"])
        self.assertIn("rebuild", job["--wake-text"])
        self.assertNotIn(str(source), job["--cmd"])
        self.assertFalse((self.home / "ran").exists())

    def test_prep_matches_static_shim_selector_priority(self):
        for name, body, index, title, words, excluded in [
            ("keyed", '<section>Intro</section><section><section class="s on">One</section>'
                      '<section class="extra slide"><h2>Second</h2>Two</section></section>',
             1, "Second", "Two", "Intro"),
            ("outer", '<div class="slide"><h1>One</h1><div>Inside</div>End</div>'
                      '<div class="slide"><section>Nested</section></div>',
             0, "One", "Inside End", "Nested"),
            ("ambiguous", '<section>Intro</section><section class="slide on">One</section>'
                          '<section class="s on">Two</section>', 0, "Intro", "Intro", "Two"),
            ("body", '<h1>Whole</h1><section>Inside</section><p>Outside</p>'
                     '<template><section class="s on">Hidden</section></template>',
             0, "Whole", "Inside Outside", "Hidden"),
        ]:
            with self.subTest(name=name):
                path = self.folder / (name + ".html")
                path.write_text("<body>" + body + "</body>")
                where = self.link(path)
                self.api("deck-comments", where, "POST", {"rev": 0, "comments": [
                    {"id": "n", "index": index, "note": "Shorten this.", "quote": "the anchor"}]})
                prep = subprocess.check_output([APP / "scripts/deck-apply-prep.sh", path, self.sidecar(where)],
                                               env=self.env, text=True)
                self.assertIn(f"Selection: «the anchor»\nNote (n): Shorten this.\nSlide {index + 1} — {title}", prep)
                self.assertIn(words, prep)
                self.assertNotIn(excluded, prep)

    def test_apply_prep_reveal_sections_and_single_body(self):
        for kind, index, title, words in [
            ("reveal", 1, "Under sail", "Raise the blue pennant."),
            ("sections", 1, "Field notes", "Count bees & butterflies. Check again in June."),
            ("single", 0, "The lighthouse", "At dusk we lit the lantern."),
        ]:
            with self.subTest(kind=kind):
                path = self.deck(kind + ".html", kind)
                where = self.link(path)
                self.api("deck-comments", where, "POST", {"rev": 0, "comments": [
                    {"id": "1", "index": index, "note": "Use a shorter title."},
                    {"id": "2", "index": 30, "note": "A note on a slide that moved."}]})
                result = subprocess.run([APP / "scripts/deck-apply-prep.sh", path, self.sidecar(where)],
                                        check=True, env=self.env, capture_output=True, text=True)
                for text in (f"Slide {index + 1} — {title}", words, "Use a shorter title.",
                             "Slide 31 — (slide not found)", "A note on a slide that moved."):
                    self.assertIn(text, result.stdout)
                if kind == "single":
                    self.assertIn("At dawn we crossed the causeway.", result.stdout)
                for code in ("window.Reveal", "dataset.ready", "scroll-snap", "70vh"):
                    self.assertNotIn(code, result.stdout)

    def test_pdf_apply_still_uses_the_pdf_prep(self):
        path = self.folder / "notes.pdf"
        path.write_bytes(b"%PDF-1.4\n")
        where = self.link(path)
        self.api("origin", where, "POST", {"session": "chat:paper"})
        self.api("redo", where, "POST")
        job = self.job()
        self.assertIn("pdf-apply-prep.sh", job["--cmd"])
        self.assertIn(" 20 >", job["--cmd"])
        self.assertIn("md2pdf.py", job["--wake-text"])
        self.assertNotIn("deck-apply-prep", job["--cmd"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
