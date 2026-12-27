"""Regression tests for palette_gap.py. Run: python3 -I -m pytest -q <this file> (or python3 -I <this file>)."""
import os, subprocess, sys, tempfile

S = os.path.join(os.path.dirname(__file__), "..", "scripts", "palette_gap.py")


def run(*args):
    return subprocess.run([sys.executable, "-I", S, *args], capture_output=True, text=True)


def test_prose_rgba_with_ellipsis_does_not_crash():
    # 2026-10-21: a code comment "rgba(…, ...)" crashed the alpha parser on the Tinker UI scan.
    with tempfile.TemporaryDirectory() as d:
        p = os.path.join(d, "a.ts")
        open(p, "w").write("// tint is rgba(255, 0, 0, ...) here\nconst c = '#1a1510'; const t = 'rgba(10, 20, 30, 0.5)';\n")
        r = run("--from", d, "--n", "2", "--blend-over", "#ffffff")
        assert r.returncode == 0, r.stderr
        assert "existing colour points" in r.stdout


def test_hue_band_is_respected():
    with tempfile.TemporaryDirectory() as d:
        open(os.path.join(d, "a.css"), "w").write("a{color:#000000;background:#ffffff}")
        r = run("--from", d, "--n", "3", "--hue", "285-335", "--json")
        import colorsys, json
        for p in json.loads(r.stdout)["picks"]:
            h = p["hex"].lstrip("#")
            hue = colorsys.rgb_to_hls(*(int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)))[0] * 360
            assert 285 <= hue <= 335, p


if __name__ == "__main__":
    test_prose_rgba_with_ellipsis_does_not_crash(); test_hue_band_is_respected(); print("2 passed")
