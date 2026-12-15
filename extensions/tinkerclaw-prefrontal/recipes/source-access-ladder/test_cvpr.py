"""Offline regression tests. Run with python3 -I test_cvpr.py."""
import runpy
import unittest
from pathlib import Path

cvpr = runpy.run_path(str(Path(__file__).with_name('cvpr.py')))
BASE = 'https://openaccess.thecvf.com/'


def paper(title, path):
    return (f'<dt class="ptitle"><br><a href="{path}/html/A_paper.html">{title}</a></dt>'
            f'<dd><a href="{path}/papers/A_paper.pdf">pdf</a></dd>')


class Proceedings(unittest.TestCase):
    def lookup(self, pages, title='PWC-Net'):
        def read(url):
            return pages[url.removeprefix(BASE)].encode()
        return cvpr['resolve']('2018', title, read)

    def test_follow_listed_days_not_unadvertised_all(self):
        pages = {'CVPR2018': '<a href="CVPR2018.py?day=2018-06-20">Day 2</a>',
                 'CVPR2018.py?day=2018-06-20': paper('PWC-Net: Test &amp; Check', 'content_cvpr_2018')}
        self.assertEqual(self.lookup(pages), ('PWC-Net: Test & Check',
                         BASE + 'content_cvpr_2018/html/A_paper.html',
                         BASE + 'content_cvpr_2018/papers/A_paper.pdf'))

    def test_follow_all_once_when_advertised(self):
        pages = {'CVPR2018': '<a href="/CVPR2018?day=2018-06-20">Day</a><a href="/CVPR2018?day=all">All</a>',
                 'CVPR2018?day=all': paper('PWC-Net', '/content/CVPR2018')}
        self.assertEqual(self.lookup(pages)[2], BASE + 'content/CVPR2018/papers/A_paper.pdf')

    def test_do_not_silently_substitute_a_similar_title(self):
        real = 'Harmonious Semantic Line Detection via Maximal Weight Clique Selection'
        with self.assertRaisesRegex(ValueError, 'no match'):
            self.lookup({'CVPR2018': paper(real, 'content')}, 'Harmonious Semantic Line Detection via Overlap Separation')

    def test_ambiguous_short_title_needs_the_subtitle(self):
        with self.assertRaisesRegex(ValueError, 'ambiguous'):
            self.lookup({'CVPR2018': paper('PWC-Net: First', 'a') + paper('PWC-Net: Second', 'b')})

    def test_no_pdf_borrowed_from_next_entry(self):
        row = paper('PWC-Net', 'a').split('<dd>')[0] + paper('Other', 'b')
        with self.assertRaises(ValueError):
            self.lookup({'CVPR2018': row})

    def test_reject_an_html_error_instead_of_a_pdf(self):
        with self.assertRaisesRegex(ValueError, 'PDF'):
            list(cvpr['excerpts'](b'<html>not available</html>', ['pyramid']))

    def test_foreign_redirect_refused_before_following(self):
        with self.assertRaises(ValueError):
            cvpr['CVFRedirect']().redirect_request(None, None, 302, '', {}, 'https://elsewhere.invalid/')

    def test_bad_index_is_not_an_empty_search(self):
        with self.assertRaisesRegex(ValueError, 'index'):
            self.lookup({'CVPR2018': '<p>Problem accessing the paper database</p>'})

    def test_reject_external_links(self):
        for path in ('//elsewhere.invalid', 'http://openaccess.thecvf.com', 'https://openaccess.thecvf.com@elsewhere.invalid'):
            with self.subTest(path=path), self.assertRaises(ValueError):
                self.lookup({'CVPR2018': paper('PWC-Net', path)})


if __name__ == '__main__':
    unittest.main()
