"""Tests for proof_sheet.py rendering backends. Run: python3 -I test_proof_sheet.py."""
import importlib.util, os, subprocess, sys, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "proof_sheet.py")

spec = importlib.util.spec_from_file_location("proof_sheet", SCRIPT)
ps = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ps)

SVG = ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10">'
       '<rect x="0" y="0" width="10" height="10" fill="#FF0000"/></svg>')


@unittest.skipUnless(ps._gdk_backend(), "GdkPixbuf with SVG loader not installed")
class GdkFallback(unittest.TestCase):
    def setUp(self):
        self._saved = ps.cairosvg
        ps.cairosvg = None  # force the fallback even where CairoSVG exists

    def tearDown(self):
        ps.cairosvg = self._saved

    def test_viewbox_only_scales_to_width(self):
        img = ps.render(SVG, 80)
        self.assertEqual(img.mode, "RGBA")
        self.assertEqual(img.size, (80, 40))

    def test_colour_and_alpha(self):
        img = ps.render(SVG, 80)
        r, g, b, a = img.getpixel((10, 20))
        self.assertEqual((a, r > 240, g < 15, b < 15), (255, True, True, True))
        self.assertEqual(img.getpixel((70, 20))[3], 0)

    def test_malformed_svg_raises(self):
        with self.assertRaises(Exception):
            ps.render("<svg not closed", 80)

    def test_cli_writes_png(self):
        with tempfile.TemporaryDirectory() as d:
            src, out = os.path.join(d, "a.svg"), os.path.join(d, "p.png")
            with open(src, "w", encoding="utf-8") as f:
                f.write(SVG)
            code = ("import runpy,sys;sys.modules['cairosvg']=None;"
                    f"sys.argv=['x',{src!r},'-o',{out!r}];runpy.run_path({SCRIPT!r},run_name='__main__')")
            subprocess.run([sys.executable, "-I", "-c", code], check=True)
            from PIL import Image
            with Image.open(out) as im:
                self.assertEqual(im.format, "PNG")
                self.assertGreater(im.size[0], 100)


class NoBackend(unittest.TestCase):
    def test_clear_error(self):
        saved = (ps.cairosvg, ps._gdk_backend)
        ps.cairosvg, ps._gdk_backend = None, lambda: None
        try:
            with self.assertRaises(SystemExit) as cm:
                ps.render(SVG, 40)
            self.assertIn("cairosvg", str(cm.exception))
        finally:
            ps.cairosvg, ps._gdk_backend = saved


if __name__ == "__main__":
    unittest.main()
