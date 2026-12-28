/** Plain text of a quote for the clipboard: one block per paragraph, list items with their bullet or number, the Copy button left out. */
export function quoteText(quote: HTMLElement): string {
  const clone = quote.cloneNode(true) as HTMLElement;
  for (const b of clone.querySelectorAll(".bq-copy")) {
    b.remove();
  }
  for (const br of clone.querySelectorAll("br")) {
    // markdown-it writes "<br>\n": the line break is then already in the text after it.
    const next = br.nextSibling;
    if (next?.nodeType === Node.TEXT_NODE && next.textContent?.startsWith("\n")) {
      br.remove();
    } else {
      br.replaceWith("\n");
    }
  }
  const blocks = [...clone.children]
    .map((el) => (isList(el) ? listText(el, "") : (el.textContent ?? "").trim()))
    .filter(Boolean);
  return blocks.length > 0 ? blocks.join("\n\n") : (clone.textContent ?? "").trim();
}

function isList(node: Node): node is HTMLUListElement | HTMLOListElement {
  return node.nodeName === "UL" || node.nodeName === "OL";
}

// CSS draws a list's bullets and numbers, so they are not in its text: write them back, one item per line.
function listText(list: Element, indent: string): string {
  let n = Number(list.getAttribute("start") ?? 1);
  const lines: string[] = [];
  for (const item of list.children) {
    const own = [...item.childNodes].filter((c) => !isList(c));
    const text = own
      .map((c) => c.textContent ?? "")
      .join("")
      .trim()
      .replace(/\s*\n\s*/g, `\n${indent}  `);
    lines.push(`${indent}${list.nodeName === "OL" ? `${n++}.` : "•"} ${text}`);
    for (const sub of [...item.children].filter(isList)) {
      lines.push(listText(sub, `${indent}  `));
    }
  }
  return lines.join("\n");
}
