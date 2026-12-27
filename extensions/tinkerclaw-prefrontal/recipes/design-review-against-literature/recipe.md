---
schema: "kit/1.0"
slug: "design-review-against-literature"
title: "Review a network design against the literature, and price every proposed edit"
summary: "When the user asks whether a design on paper (a neural-network architecture, a detector change, any system design) can be better and wants the papers: trace each finding to a line of the spec, check every citation against the paper itself, price each edit in the project's own cost units, and say what to measure first."
version: "1.0.1"
owner: "globalcaos"
license: "MIT"
category: "analysis"
subdivision: "work"
tags:
  [
    "review the architecture",
    "revise the architectures",
    "research related papers",
    "propose improvements",
    "which design would work better",
    "anything better",
    "literature review of a design",
    "temporal network review",
  ]
created: "2026-12-15"
---

# Review a design against the literature

**What it is for:** a review the user can act on: what limits the design as specified, what published work
says about each limit, what each fix costs, and what to measure before anyone trains.
**Derived from:** a real review of three temporal network designs: 50 tool calls, 33 minutes, and a second
pass that corrected four passages after delivery. Each correction is a step below.
**What would change it:** a review where the user, or a second model, finds an error this procedure did not
catch.

## When

The user asks to review, revise or improve a design and to bring papers. Not for reviewing code, and not for
improving a paper's text.

## Steps

1. **Route before the first read.** This is sustained work (dozens of calls). Run it in its own fresh session
   or worker, with this recipe's path in the brief, not inside a long chat whose whole context is sent again
   on every call.
2. **Find the file that IS the specification, and say where it lives.** A built page or a slide is not the
   spec; the source that defines the ops is. If the source sits only in a temporary folder, copy it to a
   kept project folder first: temporary folders get cleared.
3. **List what is already planned before the first finding.** Read the project's guide and its paper for
   baselines, tests and ideas already there. Whatever they hold goes into a "not proposed again" section and
   never into the findings.
4. **Trace each finding to the spec, op by op.** Write the op names the claim rests on ("after `shift_dot`
   come a 1×1 conv, a sum, a 3×3 conv and a 1×1 conv: all linear"). Check a sentence with "none", "all" or
   "never" against every member it covers.
5. **Search by mechanism, not by product.** Outside queries carry the technique only: no company, project or
   person names. Unpublished designs stay private.
6. **Check every citation in one call** with a checker that resolves each arXiv id and finds each quoted
   phrase in the paper's own text (for example `arxiv-check.py REVIEW.md --find ID:phrase`). Find every
   number quoted from a paper in the paper's text. Read a statement about a paper's method in its method
   section, not in a search summary. Read a gain quoted from an ablation table against the tables next to
   it: one row often bundles several changes.
7. **Price all edits in one script run,** in the project's own cost conventions (for example: parameters,
   MACs with pointwise ops at zero, state bytes). Write the totals once, from that run.
8. **Check that each new operator exports** to the deployment target (for TensorRT: `docs/operators.md` of
   onnx-tensorrt at the installed release).
9. **Write the review:** verdict, findings with their edits, what stays, what to measure first with no
   training, what is already planned, references. Separate what is known, assumed and not known. For each
   "measure first" item, name where its data is, or say that it was not found.
10. **Deliver.** Put the file next to the design, in the project's documents, never in a public repo unless
    the design is public. The reply carries the verdict, the findings and the next step. Do not change the
    design unless the user asked for that.
11. **Record** in the project's notes: the review path, the open choice, the "never propose again" list, and
    where the spec source lives.

## Done when

Every finding names the spec ops it rests on, every citation passed the checker, every quoted number was
found in its paper, every cost comes from one script run, and the project notes point to the review.

## Failures overcome

- Three page fetches went to `ar5iv.org`, which only redirects. The text is at `ar5iv.labs.arxiv.org`.
- A whole module's gain (59.5 to 66.7 IDF1, TraDeS Table 1a) was quoted as the evidence for one part of it.
  The next table split the gain: the part in question was worth 2.4 points. Found after delivery.
- A paper's loss was described from a search summary and marked as unread. In the paper the loss acted on
  depth, not on flow.
- One sentence said that no tracking map reads its own level. One of the three does, through the recurrent
  state.
- Cost totals were written, then corrected over seven edits as the edits were re-priced by hand.
- The review named a folder that held only built pages. The spec source was in a temporary folder.
- The review ran inside a long chat for 33 minutes, with the chat's whole context sent again on each of 40
  model calls (17.8M tokens).
- A "measure first" item asked for a breakdown of a bench result whose per-sample data was not on the
  machine. The guide that quoted the result named no file.
