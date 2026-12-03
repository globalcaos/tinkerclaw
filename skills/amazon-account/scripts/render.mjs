// render.mjs — the basket as one HTML card for a chat that renders HTML (Tinker's html-render block).
// Pure function of the `basket` command's result: no requests, no cookies, nothing but the data passed in.

const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
const eur = (n) => (n == null ? "—" : `${n.toFixed(2).replace(".", ",")} €`);
const IMG_HOST = /^https:\/\/m\.media-amazon\.com\/images\//;

function line(i) {
  const total = i.price != null ? i.price * i.quantity : null;
  const pic =
    i.image && IMG_HOST.test(i.image)
      ? `<img src="${esc(i.image)}" alt="" style="width:64px;height:64px;object-fit:contain;background:#fff;border-radius:8px;border:1px solid #e2d4b8">`
      : `<div style="width:64px;height:64px;border-radius:8px;background:#efe4cf"></div>`;
  const stock = i.outOfStock
    ? `<span style="font-size:11px;background:#f3d2c8;color:#8a2c14;border-radius:9px;padding:1px 7px;margin-left:6px">out of stock</span>`
    : "";
  return `<tr style="border-top:1px solid #e6d8bd">
<td style="padding:8px 10px 8px 0;width:66px">${pic}</td>
<td style="padding:8px 8px;line-height:1.3"><a href="https://www.amazon.es/dp/${esc(i.asin)}" target="_blank" rel="noopener noreferrer" style="color:#3b2f20;text-decoration:none;font-weight:600">${esc(i.title)}</a>${stock}
<div style="font-size:12px;color:#8a7658;margin-top:3px">${eur(i.price)} each</div></td>
<td style="padding:8px;text-align:center;white-space:nowrap"><span style="display:inline-block;min-width:26px;background:#e9dcc2;border-radius:12px;padding:2px 8px;font-weight:600">× ${i.quantity}</span></td>
<td style="padding:8px 0 8px 8px;text-align:right;white-space:nowrap;font-weight:700">${eur(total)}</td>
</tr>`;
}

/** basket() result → one self-contained HTML card. */
export function basketHtml(b) {
  const items = b.items || [];
  const rows = items.length
    ? items.map(line).join("\n")
    : `<tr><td colspan="4" style="padding:14px 0;color:#8a7658">The basket is empty.</td></tr>`;
  const extras = [];
  if (b.savedForLater) extras.push(`${b.savedForLater} saved for later`);
  if (b.fresh?.count)
    extras.push(`Amazon Fresh basket: ${b.fresh.count} items, ${eur(b.fresh.subtotal)}`);
  return `<div style="font-family:Georgia,serif;background:#f6efe2;border:1px solid #c9b48f;border-radius:12px;padding:14px 18px;color:#3b2f20;max-width:720px">
<div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:6px">
<div style="font-size:18px;font-weight:bold">🛒 Your Amazon basket</div>
<div style="font-size:13px;color:#8a7658">${b.count ?? items.length} items</div></div>
<table style="width:100%;border-collapse:collapse;font-size:14px">${rows}
<tr style="border-top:2px solid #c9b48f"><td></td><td style="padding:10px 8px;font-weight:bold">Subtotal</td><td></td>
<td style="padding:10px 0 10px 8px;text-align:right;font-size:17px;font-weight:bold">${eur(b.subtotal)}</td></tr></table>
${extras.length ? `<div style="font-size:12px;color:#8a7658;margin-top:4px">${extras.map(esc).join(" · ")}</div>` : ""}
<div style="margin-top:10px"><a href="https://www.amazon.es/gp/cart/view.html" target="_blank" rel="noopener noreferrer" style="font-size:13px;color:#7a4e1d">Open the basket on Amazon →</a></div>
</div>`;
}
