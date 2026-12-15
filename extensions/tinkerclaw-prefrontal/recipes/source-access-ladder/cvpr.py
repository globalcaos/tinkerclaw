"""Resolve public CVPR papers by title. No slug guessing, accounts or saved files."""
import argparse
import html
import re
import subprocess
import sys
from functools import lru_cache
from urllib.parse import urljoin
from urllib.request import HTTPRedirectHandler, build_opener

BASE = 'https://openaccess.thecvf.com/'
LIMIT = 32 * 1024 * 1024


def link(path):
    url = urljoin(BASE, path)
    if not url.startswith(BASE):
        raise ValueError('not an HTTPS CVF link')
    return url


class CVFRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return super().redirect_request(req, fp, code, msg, headers, link(newurl))


def fetch(url):
    with build_opener(CVFRedirect).open(link(url), timeout=20) as response:
        data = response.read(LIMIT + 1)
    if len(data) > LIMIT:
        raise ValueError('CVF response exceeds 32 MiB')
    return data


@lru_cache(maxsize=2)
def entries(year, read):
    if not re.fullmatch(r'20[0-9]{2}', year):
        raise ValueError('expected a four-digit year')
    index = read(BASE + 'CVPR' + year).decode('utf-8', 'replace')
    days = re.findall(r'href="(/?CVPR' + year + r'(?:\.py)?\?day=(?:all|[0-9-]+))"', index)
    # Early years have one flat index or daily lists only. Some return HTTP 200
    # with a database error for ?day=all, so use only links the index offers.
    pages = [d for d in days if d.endswith('=all')] or days or [None]
    result = []
    for path in dict.fromkeys(pages):
        page = read(link(path)).decode('utf-8', 'replace') if path else index
        rows = page.split('<dt class="ptitle">')[1:]
        if not rows:
            raise ValueError('unrecognised CVPR index; check the proceedings page')
        for row in rows:
            head, _, body = row.partition('</dt>')
            title = re.search(r'<a href="([^"]+)">(.*?)</a>', head, re.S)
            if not title:
                raise ValueError('unrecognised title in CVPR index')
            name = ' '.join(html.unescape(title[2]).split())
            pdf = re.search(r'href="([^"]+_paper\.pdf)"', body)
            result.append((name, title[1], pdf[1] if pdf else None))
    return result


def resolve(year, query, read=fetch):
    key = ' '.join(query.casefold().split())
    if not key:
        raise ValueError('use YEAR:Title')
    hits = [row for row in entries(year, read)
            if key in (row[0].casefold(), row[0].partition(':')[0].casefold())]
    if len(hits) != 1:
        raise ValueError(('ambiguous title' if hits else 'no match') + '; check the full title and year')
    title, abstract, pdf = hits[0]
    if not pdf:
        raise ValueError('no paper PDF in the matching entry')
    return title, link(abstract), link(pdf)


def excerpts(data, phrases):
    if not data.startswith(b'%PDF-'):
        raise ValueError('paper link did not return a PDF')
    text = subprocess.run(['pdftotext', '-layout', '-enc', 'UTF-8', '-', '-'], input=data,
                          stdout=subprocess.PIPE, timeout=20, check=True).stdout.decode()
    for number, page in enumerate(text.split('\f'), 1):
        for line in page.splitlines():
            if any(term.casefold() in line.casefold() for term in phrases):
                yield f'PDF p.{number}: {line.strip()}'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('papers', metavar='YEAR:Title', nargs='+')
    parser.add_argument('--find', action='append', help='print PDF lines containing any supplied phrase (needs pdftotext)')
    args = parser.parse_args()
    failed = False
    for spec in args.papers:
        year, _, query = spec.partition(':')
        try:
            title, abstract, pdf = resolve(year, query)
            if ' '.join(query.casefold().split()) != title.casefold():
                print('Matched only the title before the colon. Verify the full title below.')
            print(f'CVPR {year}: {title}\n{abstract}\n{pdf}')
            if args.find:
                matches = list(excerpts(fetch(pdf), args.find))
                if not matches:
                    raise ValueError('no matching PDF lines; inspect the paper directly')
                print(*matches[:12], sep='\n')
                if len(matches) > 12:
                    print(f'... {len(matches) - 12} more matches')
        except (ValueError, OSError, subprocess.SubprocessError) as error:
            print(f'{spec}: {error}', file=sys.stderr)
            failed = True
    return int(failed)


if __name__ == '__main__':
    sys.exit(main())
