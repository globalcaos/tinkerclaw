// Synchronous, before the PDF modules. Preserve both layers of URL encoding and the mount.
(() => {
  const url = new URL(location.href);
  const file = url.searchParams.get("file");
  if (!file || !/\.html?$/i.test(file)) return;
  let path;
  try { path = new URL(file, url); } catch { return; }
  const mount = url.pathname.slice(0, -"/viewer/web/viewer.html".length);
  if (path.origin !== url.origin || !path.pathname.startsWith(mount + "/papers/")) return;
  url.pathname = mount + "/viewer/web/deck.html";
  location.replace(url);
})();
