/* Revision comments: select text on a page, leave a note, press Apply to hand all new notes to the agent. */
(function () {
  "use strict";
  if (typeof JSINFO === "undefined" || !JSINFO.revcomment) return;

  var STATE = JSINFO.revcomment;
  var root = null,
    btn = null,
    pop = null,
    bar = null;

  function norm(s) {
    return String(s).replace(/\s+/g, " ").trim();
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  /* The page text with whitespace runs folded to one space, and for each character the text node and offset it came from. */
  function index() {
    var text = "",
      map = [],
      lastSpace = true;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) {
        var p = n.parentNode;
        if (!p || p.closest("script,style,button,form,.secedit,.revc-ui"))
          return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    var n;
    while ((n = walker.nextNode())) {
      var v = n.nodeValue;
      for (var i = 0; i < v.length; i++) {
        if (/\s/.test(v[i])) {
          if (lastSpace) continue;
          text += " ";
          lastSpace = true;
        } else {
          text += v[i];
          lastSpace = false;
        }
        map.push([n, i]);
      }
    }
    return { text: text, map: map };
  }

  function occurrences(text, quote) {
    var out = [],
      i = text.indexOf(quote);
    while (i >= 0 && quote) {
      out.push(i);
      i = text.indexOf(quote, i + 1);
    }
    return out;
  }

  /* Wrap the characters [s, e) of the index in <mark> elements, one per text node. */
  function wrap(ix, s, e, c) {
    var parts = [];
    for (var k = s; k < e; k++) {
      var m = ix.map[k],
        last = parts[parts.length - 1];
      if (last && last.node === m[0]) last.end = m[1] + 1;
      else parts.push({ node: m[0], start: m[1], end: m[1] + 1 });
    }
    for (var p = parts.length - 1; p >= 0; p--) {
      var part = parts[p],
        node = part.node;
      if (!node.parentNode) continue;
      var mid = node.splitText(part.start);
      mid.splitText(part.end - part.start);
      var mark = document.createElement("mark");
      mark.className = "revc-mark revc-" + (c.state || "pending");
      mark.setAttribute("data-revc", c.id);
      mark.title = c.note;
      mid.parentNode.replaceChild(mark, mid);
      mark.appendChild(mid);
    }
  }

  function render() {
    root.querySelectorAll("mark.revc-mark").forEach(function (m) {
      var parent = m.parentNode;
      while (m.firstChild) parent.insertBefore(m.firstChild, m);
      parent.removeChild(m);
      parent.normalize();
    });
    var missing = 0;
    root.querySelectorAll("img[data-revc]").forEach(function (im) {
      im.removeAttribute("data-revc");
      im.classList.remove("revc-img", "revc-pending", "revc-sent");
    });
    STATE.comments.forEach(function (c) {
      if (c.image) {
        var im = imageNamed(c.image);
        if (!im) {
          missing++;
          c._missing = true;
          return;
        }
        c._missing = false;
        im.setAttribute("data-revc", c.id);
        im.title = c.note;
        im.classList.add("revc-img", "revc-" + (c.state || "pending"));
        return;
      }
      var ix = index(),
        q = norm(c.quote),
        occ = occurrences(ix.text, q);
      if (!occ.length) {
        missing++;
        c._missing = true;
        return;
      }
      c._missing = false;
      var at = occ[Math.min(c.occ || 0, occ.length - 1)];
      wrap(ix, at, at + q.length, c);
    });
    drawBar(missing);
  }

  /* While notes are with the agent they pulse (style.css). Every 5 s the page asks how many are left; when the agent has
       cleared one, the page reloads so the edited text shows. */
  var poll = null;
  function watchSent(sent) {
    if (!sent) {
      if (poll) {
        clearInterval(poll);
        poll = null;
      }
      return;
    }
    if (poll) return;
    poll = setInterval(function () {
      if (document.hidden) return;
      jQuery
        .post(
          DOKU_BASE + "lib/exe/ajax.php",
          { call: "plugin_revcomment", id: JSINFO.id, sectok: STATE.sectok, act: "list" },
          null,
          "json",
        )
        .done(function (r) {
          var left = (r.comments || []).filter(function (c) {
            return c.state === "sent";
          }).length;
          var now = STATE.comments.filter(function (c) {
            return c.state === "sent";
          }).length;
          if (left < now) location.reload();
        });
    }, 5000);
  }

  function drawBar(missing) {
    var pending = STATE.comments.filter(function (c) {
      return (c.state || "pending") === "pending";
    }).length;
    var sent = STATE.comments.length - pending;
    watchSent(sent);
    if (!STATE.comments.length) {
      bar.style.display = "none";
      return;
    }
    bar.style.display = "";
    var html = '<span class="revc-count">💬 ' + pending + " new</span>";
    if (sent) html += '<span class="revc-sent">' + sent + " with " + STATE.agent + "</span>";
    if (missing)
      html +=
        '<span class="revc-missing" title="The text these notes point at is no longer on the page">' +
        missing +
        " not found</span>";
    html +=
      '<button type="button" class="revc-apply"' +
      (pending ? "" : " disabled") +
      ">Apply comments</button>";
    bar.innerHTML = html;
    bar.querySelector(".revc-apply").onclick = apply;
    var miss = bar.querySelector(".revc-missing");
    if (miss)
      miss.onclick = function () {
        showNote(
          STATE.comments.filter(function (c) {
            return c._missing;
          }),
          miss.getBoundingClientRect(),
        );
      };
  }

  function call(data, done) {
    data.call = "plugin_revcomment";
    data.id = JSINFO.id;
    data.sectok = STATE.sectok;
    jQuery
      .post(DOKU_BASE + "lib/exe/ajax.php", data, null, "json")
      .done(function (r) {
        if (r && r.comments) STATE.comments = r.comments;
        render();
        if (done) done(r);
      })
      .fail(function (x) {
        var msg = (x.responseJSON && x.responseJSON.error) || "The wiki answered " + x.status;
        alert(msg);
      });
  }

  function apply() {
    var b = bar.querySelector(".revc-apply");
    b.disabled = true;
    b.textContent = "Sending…";
    call({ act: "apply" }, function () {
      flash("Sent to " + STATE.agent + ", who will edit the page and clear the notes.");
    });
  }

  function flash(text) {
    var f = document.createElement("div");
    f.className = "revc-ui revc-flash";
    f.textContent = text;
    document.body.appendChild(f);
    setTimeout(function () {
      f.remove();
    }, 4000);
  }

  function hideAll() {
    btn.style.display = "none";
    pop.style.display = "none";
  }

  function place(el, rect) {
    el.style.display = "";
    var top = window.scrollY + rect.bottom + 6;
    var left = Math.max(
      8,
      Math.min(
        window.scrollX + rect.left,
        window.scrollX + document.documentElement.clientWidth - el.offsetWidth - 8,
      ),
    );
    el.style.top = top + "px";
    el.style.left = left + "px";
  }

  function sectionOf(node) {
    var heads = root.querySelectorAll("h1,h2,h3,h4,h5"),
      name = "";
    for (var i = 0; i < heads.length; i++) {
      if (heads[i].compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)
        name = norm(heads[i].textContent);
    }
    return name;
  }

  /* What a new note needs: the quote, which occurrence of it, the words around it and its section. */
  function describe(range) {
    var quote = norm(range.toString()),
      ix = index(),
      start = -1;
    for (var k = 0; k < ix.map.length; k++) {
      var m = ix.map[k];
      if (m[0] === range.startContainer && m[1] >= range.startOffset) {
        start = k;
        break;
      }
      if (range.comparePoint && range.comparePoint(m[0], m[1]) === 0) {
        start = k;
        break;
      }
    }
    var occ = occurrences(ix.text, quote),
      pick = 0;
    if (start >= 0 && occ.length > 1) {
      var best = Infinity;
      occ.forEach(function (p, i) {
        var d = Math.abs(p - start);
        if (d < best) {
          best = d;
          pick = i;
        }
      });
    }
    var at = occ.length ? occ[pick] : 0;
    return {
      quote: quote,
      occ: pick,
      before: ix.text.slice(Math.max(0, at - 80), at),
      after: ix.text.slice(at + quote.length, at + quote.length + 80),
      section: sectionOf(range.startContainer),
    };
  }

  function imageName(im) {
    var src = im.getAttribute("src") || "",
      m = src.match(/[?&]media=([^&]+)/);
    return decodeURIComponent(m ? m[1] : src.split("?")[0].split("/").pop());
  }

  function imageNamed(name) {
    var all = root.querySelectorAll("img");
    for (var i = 0; i < all.length; i++) if (imageName(all[i]) === name) return all[i];
    return null;
  }

  function openEditor(range, img) {
    var d, rect;
    if (img) {
      var name = imageName(img);
      d = {
        image: name,
        quote: "[image " + name + (img.alt ? ": " + img.alt : "") + "]",
        occ: 0,
        before: "",
        after: "",
        section: sectionOf(img),
      };
      rect = img.getBoundingClientRect();
    } else {
      d = describe(range);
      rect = range.getBoundingClientRect();
    }
    pop.innerHTML =
      '<div class="revc-quote">“' +
      esc(d.quote.length > 160 ? d.quote.slice(0, 160) + "…" : d.quote) +
      "”</div>" +
      '<textarea rows="4" placeholder="What should change here?"></textarea>' +
      '<div class="revc-actions"><button type="button" class="revc-save">Apply</button>' +
      '<button type="button" class="revc-cancel">Cancel</button></div>';
    place(pop, rect);
    var ta = pop.querySelector("textarea");
    ta.focus();
    pop.querySelector(".revc-cancel").onclick = hideAll;
    pop.querySelector(".revc-save").onclick = function () {
      if (!norm(ta.value)) {
        ta.focus();
        return;
      }
      d.act = "add";
      d.note = ta.value;
      // Saving a note sends it to the agent at once (it pulses while the agent works); Apply stays for leftovers.
      call(d, function () {
        hideAll();
        call({ act: "apply" }, function () {
          flash("Sent to " + STATE.agent + ".");
        });
      });
    };
    ta.onkeydown = function (e) {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) pop.querySelector(".revc-save").click();
      if (e.key === "Escape") hideAll();
    };
  }

  function showNote(list, rect) {
    pop.innerHTML =
      list
        .map(function (c) {
          var who = esc(c.user) + " · " + esc(String(c.at).slice(0, 16).replace("T", " "));
          var state = c.state === "sent" ? " · <b>with " + STATE.agent + "</b>" : "";
          return (
            '<div class="revc-item"><div class="revc-quote">“' +
            esc(c.quote.length > 120 ? c.quote.slice(0, 120) + "…" : c.quote) +
            "”</div>" +
            '<div class="revc-note">' +
            esc(c.note) +
            "</div>" +
            '<div class="revc-meta">' +
            who +
            state +
            ' <button type="button" class="revc-del" data-cid="' +
            esc(c.id) +
            '">Delete</button></div></div>'
          );
        })
        .join("") +
      '<div class="revc-actions"><button type="button" class="revc-cancel">Close</button></div>';
    place(pop, rect);
    pop.querySelector(".revc-cancel").onclick = hideAll;
    pop.querySelectorAll(".revc-del").forEach(function (b) {
      b.onclick = function () {
        call({ act: "delete", cid: b.getAttribute("data-cid") }, hideAll);
      };
    });
  }

  function init() {
    root =
      document.querySelector("#dokuwiki__content .page") ||
      document.querySelector(".dokuwiki .page");
    if (!root) return;
    btn = document.createElement("button");
    btn.type = "button";
    btn.className = "revc-ui revc-btn";
    btn.textContent = "💬 Comment";
    btn.style.display = "none";
    pop = document.createElement("div");
    pop.className = "revc-ui revc-pop";
    pop.style.display = "none";
    bar = document.createElement("div");
    bar.className = "revc-ui revc-bar";
    document.body.appendChild(btn);
    document.body.appendChild(pop);
    document.body.appendChild(bar);

    var saved = null;
    btn.addEventListener("mousedown", function (e) {
      e.preventDefault();
    });
    btn.onclick = function () {
      btn.style.display = "none";
      if (saved) openEditor(saved);
    };

    document.addEventListener("mouseup", function (e) {
      if (e.target.closest && e.target.closest(".revc-ui")) return;
      setTimeout(function () {
        var sel = window.getSelection();
        if (!sel.rangeCount || sel.isCollapsed) {
          btn.style.display = "none";
          return;
        }
        var r = sel.getRangeAt(0);
        if (!root.contains(r.commonAncestorContainer) || norm(r.toString()).length < 2) {
          btn.style.display = "none";
          return;
        }
        saved = r.cloneRange();
        pop.style.display = "none";
        place(btn, r.getBoundingClientRect());
      }, 0);
    });

    root.addEventListener("click", function (e) {
      var img = e.target.closest("img");
      if (img && !img.closest(".revc-ui")) {
        e.preventDefault();
        var cid = img.getAttribute("data-revc");
        if (cid)
          showNote(
            STATE.comments.filter(function (c) {
              return c.id === cid;
            }),
            img.getBoundingClientRect(),
          );
        else {
          btn.style.display = "none";
          openEditor(null, img);
        }
        return;
      }
      var m = e.target.closest("mark.revc-mark");
      if (!m || !window.getSelection().isCollapsed) return;
      var id = m.getAttribute("data-revc");
      showNote(
        STATE.comments.filter(function (c) {
          return c.id === id;
        }),
        m.getBoundingClientRect(),
      );
    });

    render();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
