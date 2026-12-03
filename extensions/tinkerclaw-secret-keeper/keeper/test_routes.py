"""Turn 12: routes (method + pattern pairs), `*:verb` segments and query allow-lists; the shipped catalogue against the
calls our consumers really make (CODE: build/08-consumer-inventory.txt and the call sites it names)."""
import json
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import keeperd  # noqa: E402
from keeperd import Refused, catalogue_problem, path_allowed, query_check, route_match  # noqa: E402
from test_keeperd import TOKEN, Base  # noqa: E402

SHIPPED = json.load(open(os.path.join(HERE, "catalogue.json")))["services"]


def allowed(service, method, raw):
    """True when the shipped catalogue lets this call through (path + method + query)."""
    path, _, query = raw.partition("?")
    s = SHIPPED[service]
    try:
        _, rq = route_match(method, path, s)
        query_check(query if "?" in raw else None, rq if rq is not None else s.get("query"))
        return True
    except Refused:
        return False


class TestMatcher(unittest.TestCase):
    def test_star_takes_no_colon_and_verb_segments_take_exactly_their_verb(self):
        self.assertEqual(path_allowed("/v1beta/models/gemini-x", ["/v1beta/models/*"]), "/v1beta/models/*")
        self.assertIsNone(path_allowed("/v1beta/models/veo-x:predictLongRunning", ["/v1beta/models/*"]))
        P = ["/v1beta/models/*:generateContent"]
        self.assertEqual(path_allowed("/v1beta/models/gemini-x:generateContent", P), P[0])
        for bad in ("/v1beta/models/:generateContent", "/v1beta/models/gemini-x:streamGenerateContent",
                    "/v1beta/models/a:b:generateContent", "/v1beta/models/gemini-x:generateContentX",
                    "/v1beta/models/gemini-x%3AgenerateContent", "/v1beta/models/gemini-x%3apredictLongRunning"):
            self.assertIsNone(path_allowed(bad, P + ["/v1beta/models/*"]), bad)

    def test_a_fragment_in_the_path_is_refused(self):
        self.assertIsNone(path_allowed("/v1/tasks#x", ["/v1/tasks"]))

    def test_routes_pair_the_method_with_the_path(self):
        s = {"methods": ["GET", "POST"], "paths": ["/a", "/b"], "routes": [["POST", "/a"], ["GET", "/b", ["limit"]]]}
        self.assertEqual(route_match("POST", "/a", s), ("/a", None))
        self.assertEqual(route_match("GET", "/b", s), ("/b", ["limit"]))
        with self.assertRaises(Refused) as e:
            route_match("GET", "/a", s)
        self.assertEqual(e.exception.status, 405)
        with self.assertRaises(Refused) as e:
            route_match("POST", "/c", s)
        self.assertEqual(e.exception.status, 403)

    def test_query_allow_list(self):
        query_check("limit=1", ["limit"])
        query_check(None, ["limit"])
        query_check("anything=1", None)  # absent list: not checked (v1 behaviour)
        query_check("l%69mit=1", ["limit"])  # one decode, like the vendor: still 'limit'
        cases = [("forcePermissionLevel=FAKE-FULL_PERMISSIONS", "forcePermissionLevel"),
                 ("forcePermission%4Cevel=FAKE-x", "forcePermissionLevel"),  # an encoded name is decoded first
                 ("limit=1&limit=2", "repeated"),
                 ("limit%2525=1", "other characters"),  # double-encoded: % left after one decode
                 ("=FAKE-x", "other characters"),
                 ("we%0Abhooks=FAKE-x", "other characters")]  # a control character is never echoed
        for q, word in cases:
            with self.assertRaises(Refused, msg=q) as e:
                query_check(q, ["limit"])
            self.assertEqual(e.exception.status, 403)
            self.assertIn(word, e.exception.reason)
            self.assertNotIn("FAKE", e.exception.reason, "a value is never named")
        with self.assertRaises(Refused):
            query_check("limit=1", [])  # an empty list refuses every parameter

    def test_catalogue_problems_are_caught_at_load(self):
        ok = {"paths": ["/a"], "routes": [["GET", "/a", ["x"]], ["POST", "/m/*:verb"]], "query": ["y"]}
        self.assertIsNone(catalogue_problem(ok))
        for bad in ({"paths": ["/a?x=1"]}, {"paths": ["/a#b"]}, {"paths": ["/a%2Fb"]}, {"paths": ["/m/x:verb"]},
                    {"paths": [], "routes": [["FETCH", "/a"]]}, {"paths": [], "routes": [["GET", "/a", "x"]]},
                    {"paths": [], "routes": "GET /a"}, {"paths": ["/a"], "query": "x"}):
            self.assertIsNotNone(catalogue_problem(bad), bad)


class TestProxyRoutes(Base):
    def setUp(self):
        super().setUp()
        cat = json.load(open(self.catalogue))
        cat["services"]["fakeapi"]["routes"] = [["POST", "/ok", []], ["GET", "/v2/**", ["limit"]]]
        with open(self.catalogue, "w") as f:
            json.dump(cat, f)
        self.k.stop()
        self.k = keeperd.Keeper(self.cfg).start()
        self.adopt_and_attach()

    def test_a_refused_parameter_never_reaches_the_vendor_and_the_ledger_names_only_the_name(self):
        st, _, _ = self.get("/fakeapi/ok?forcePermissionLevel=FAKE-FULL_PERMISSIONS", "POST", body=b"{}")
        self.assertEqual(st, 403)
        st, _, _ = self.get("/fakeapi/ok", "GET")
        self.assertEqual(st, 405, "GET is not a route on /ok")
        self.assertEqual(self.get("/fakeapi/v2/items?limit=3")[0], 200)
        self.assertEqual(self.get("/fakeapi/ok", "POST", body=b"{}")[0], 200)
        self.assertEqual([s["path"] for s in self.up.seen], ["/v2/items?limit=3", "/ok"])
        led = open(os.path.join(self.cfg["state_dir"], "ledger.tsv")).read()
        self.assertIn("query parameter forcePermissionLevel not allowed", led)
        self.assertNotIn("FAKE-FULL_PERMISSIONS", led)
        self.assertNotIn(TOKEN, led)


# The calls our consumers make (CODE, file named) and the calls the catalogue now refuses (lane C, turn 12).
CONSUMER_CALLS = [
    ("openrouter", "POST", "/api/v1/chat/completions"),  # gateway provider (switched, step 20)
    ("openrouter", "POST", "/api/v1/audio/speech"),  # OpenRouter TTS (lane C finding 9)
    ("openrouter", "GET", "/api/v1/models"),  # reroute-openrouter-to-deepinfra.py, model-rank-refresh
    ("openrouter", "GET", "/api/v1/credits"),  # token panel
    ("openrouter", "GET", "/api/v1/key"),  # the probe
    ("deepinfra", "POST", "/v1/openai/chat/completions"),  # gateway provider (switched, step 19)
    ("deepinfra", "POST", "/v1/openai/audio/transcriptions"),  # stt.py, transcribe.py, gateway audio (turn 09)
    ("deepinfra", "POST", "/v1/openai/embeddings"),
    ("deepinfra", "GET", "/v1/openai/models"),
    ("deepinfra", "GET", "/models/list"),  # reroute script price list
    ("deepinfra", "GET", "/v1/me/rate_limit"),  # the probe
    ("anthropic", "POST", "/v1/messages"),
    ("anthropic", "GET", "/v1/models"),
    ("apify", "POST", "/v2/acts/junglee~amazon-crawler/run-sync-get-dataset-items"),  # amazon-shopper apify.mjs:108
    ("apify", "GET", "/v2/actor-runs?limit=1"),  # the probe
    ("manus", "GET", "/v1/tasks?limit=1"),
    ("manus", "GET", "/v1/tasks/FAKEtask123"),  # manus-watch.py
    ("gemini", "POST", "/v1beta/models/gemini-3-flash-preview:streamGenerateContent?alt=sse"),  # transport-stream.ts:193
    ("gemini", "POST", "/v1beta/models/gemini-3-flash-preview:generateContent"),  # media, image, TTS, scripts
    ("gemini", "POST", "/v1beta/models/gemini-embedding-001:embedContent"),  # embedding-provider.ts:244
    ("gemini", "POST", "/v1beta/models/gemini-embedding-001:batchEmbedContents"),  # embedding-provider.ts:245
    ("gemini", "GET", "/v1beta/models?pageSize=1000"),  # google_models.py, unroutable_models.py
    ("gemini", "GET", "/v1beta/models?pageSize=1000&pageToken=FAKEtok"),
    ("gemini", "GET", "/v1beta/models/gemini-3-flash-preview"),
    ("openai", "POST", "/v1/chat/completions"),
    ("openai", "POST", "/v1/responses"),
    ("openai", "POST", "/v1/audio/transcriptions"),
    ("openai", "POST", "/v1/embeddings"),
    ("openai", "POST", "/v1/images/generations"),
    ("openai", "GET", "/v1/models"),
    ("brave", "GET", "/res/v1/web/search?q=keeper&count=1"),
    # turn 13: the query names each consumer really sends (file:line in the catalogue's _query_why)
    ("brave", "GET", "/res/v1/web/search?q=FAKEq&count=5&country=ES&search_lang=en&ui_lang=en-US&freshness=pw"),
    ("brave", "GET", "/res/v1/llm/context?q=FAKEq&country=ES&search_lang=en&freshness=pm"),
    ("anthropic", "POST", "/v1/messages?beta=true"),  # @anthropic-ai/sdk on a beta call
    ("anthropic", "POST", "/v1/messages/count_tokens?beta=true"),
    ("openai-admin", "GET", "/v1/organization/costs?start_time=1700000000&end_time=1700086400&limit=7"),
    ("openai-admin", "GET", "/v1/organization/usage/completions?start_time=1700000000&bucket_width=1d&group_by=model"),
    ("anthropic-admin", "GET", "/v1/organizations/cost_report?starting_at=2026-11-01T00:00:00Z&ending_at=2026-11-28T00:00:00Z"),
    ("anthropic-admin", "GET", "/v1/organizations/usage_report/messages?starting_at=2026-11-01T00:00:00Z&bucket_width=1d"),
    ("openai-admin", "GET", "/v1/organization/costs"),
    ("anthropic-admin", "GET", "/v1/organizations/cost_report"),
]
REFUSED_NOW = [
    ("gemini", "POST", "/v1beta/models/veo-3.1-fast-generate-preview:predictLongRunning"),  # paid video start
    ("gemini", "GET", "/v1beta/models/veo-3.1/operations/op1"),  # video polling
    ("gemini", "POST", "/v1beta/models/gemini-x:batchGenerateContent"),  # batch job
    ("gemini", "GET", "/v1beta/models/veo-3.1:predictLongRunning"),  # a verb through the GET route
    ("gemini", "POST", "/v1beta/models/gemini-x%3ApredictLongRunning"),  # an encoded colon
    ("gemini", "POST", "/v1beta/models/gemini-x:generateContent?key=FAKE"),  # a key in the URL
    ("gemini", "GET", "/v1beta/files/abc"),
    ("apify", "GET", "/v2/acts/junglee~amazon-crawler/run-sync-get-dataset-items"),  # GET runs the Actor too
    ("apify", "POST", "/v2/acts/junglee~amazon-crawler/run-sync-get-dataset-items?forcePermissionLevel=FULL_PERMISSIONS"),
    ("apify", "POST", "/v2/acts/junglee~amazon-crawler/run-sync-get-dataset-items?webhooks=FAKE"),
    ("apify", "POST", "/v2/acts/someone~other-actor/run-sync-get-dataset-items"),
    ("apify", "GET", "/v2/actor-runs?limit=1&status=RUNNING"),
    ("openrouter", "POST", "/api/v1/completions"),
    ("openrouter", "GET", "/api/v1/generation"),
    ("openrouter", "GET", "/api/v1/models/a/b/endpoints"),
    ("openrouter", "GET", "/api/v1/chat/completions"),
    ("deepinfra", "POST", "/v1/openai/completions"),
    ("openai", "GET", "/v1/chat/completions"),  # lists stored completions
    ("openai", "POST", "/v1/responses/compact"),  # a paid model call through the old responses/* pattern
    ("anthropic", "GET", "/v1/messages"),
    ("manus", "POST", "/v1/tasks"),
    ("openai-admin", "GET", "/v1/organization/usage/completions/extra"),
    ("anthropic-admin", "GET", "/v1/organizations/usage_report/messages/extra"),
]


class TestShippedCatalogue(unittest.TestCase):
    def test_every_consumer_call_still_passes(self):
        bad = [c for c in CONSUMER_CALLS if not allowed(*c)]
        self.assertEqual(bad, [])

    def test_every_removed_or_narrowed_call_is_refused(self):
        passed = [c for c in REFUSED_NOW if allowed(*c)]
        self.assertEqual(passed, [])

    def test_every_service_has_routes_and_every_route_a_query_list(self):
        """Turn 13: no route is left without a query list (turn 12 still listed eight services here)."""
        self.assertTrue(all("routes" in s for s in SHIPPED.values()))
        unchecked = sorted("%s %s %s" % (n, r[0], r[1]) for n, s in SHIPPED.items()
                           for r in s["routes"] if len(r) < 3 and s.get("query") is None)
        self.assertEqual(unchecked, [])

    def test_a_made_up_parameter_is_refused_on_every_route(self):
        def concrete(pat):
            return "/".join("x:" + seg[2:] if seg.startswith("*:") else ("x" if seg in ("*", "**") else seg)
                            for seg in pat.split("/"))
        checked = 0
        for name, s in SHIPPED.items():
            for r in s["routes"]:
                path = concrete(r[1])
                self.assertTrue(allowed(name, r[0], path), (name, r[0], path))  # the bare call passes
                self.assertFalse(allowed(name, r[0], path + "?madeUpParam=FAKE"), (name, r[0], path))
                checked += 1
        self.assertGreaterEqual(checked, 40)


if __name__ == "__main__":
    unittest.main()
