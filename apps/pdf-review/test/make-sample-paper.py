"""A six-page sample paper for test/reader.mjs: a running header on every page, a numbered title on page 3,
plain paragraphs. Usage: make-sample-paper.py <out.pdf>"""
import sys
try:
    import pymupdf as fitz
except ImportError:
    import fitz
STORY = [
    "Models of visual recognition have long borrowed from the primate brain. A first stage finds edges, and a second pools them into small parts. Each later stage keeps only what the next one needs.",
    "The network is trained on many pictures, and it learns which parts matter for each kind of object. Nobody tells it what an edge is, but it finds out. This is why the same design works on very different tasks.",
    "A detector then reads the features and draws a box around every object it finds. It does so for a whole picture at once, and it can say how sure it is of each box. The boxes are compared with the ones a person drew.",
    "Video adds time to the problem. An object seen in one frame is probably in the next one, a little to the left. A good system uses this and does not start again from nothing at every frame.",
    "Memory is the part that makes this cheap. The system keeps a short summary of what it saw, and it updates the summary as new frames come in. Only what changed has to be computed again.",
]
d = fitz.open()
for n in range(1, 7):
    p = d.new_page(width=595, height=842)
    p.insert_text((50, 30), "INTRODUCTION", fontsize=9)
    p.insert_text((290, 820), str(n), fontsize=9)
    y = 70
    count = 11 if n == 5 else 4
    for k in range(count):
        if n == 3 and k == 1:
            p.insert_text((50, y + 14), "2. From HMAX to DETR", fontsize=14, fontname="hebo")
            y += 38
        # Each sentence opens with its page and paragraph ("In part B5, ..."), so no sentence is printed twice: a rebuilt
        # paper must find the saved sentence on one page only, and the reader compares a sentence's first 50 letters.
        tag = f"{chr(65 + k)}{n}"
        text = " ".join(f"In part {tag}, {x[0].lower()}{x[1:]}." for x in STORY[(k + n) % len(STORY)].rstrip(".").split(". "))
        # A box too short drops the whole paragraph, so give it room and move down by the height it used.
        left = p.insert_textbox(fitz.Rect(50, y, 545, y + 120), text, fontsize=11, fontname="helv")
        y += 120 - left + 14
d.save(sys.argv[1])
