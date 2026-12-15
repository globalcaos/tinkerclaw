// A theme other than the original hides the left column (styles/look.css, the architect 2026-12-13). This brings it back while
// the mouse is near the window's left edge: within EDGE_PX, not only at 0, so it also comes on a screen with another
// screen to its left, where the mouse cannot rest on the edge. It goes again once the mouse is LEAVE_PX from the edge.
// It only marks the body: the CSS acts on the mark only under a theme, so the original look never moves.

/** Nearer the left edge than this: the column comes. */
export const EDGE_PX = 40;
/** Past the column's 48 px and a margin: it goes. */
export const LEAVE_PX = 88;

export function startNavPeek(doc: Document = document): void {
  doc.addEventListener(
    "mousemove",
    (e) => {
      const peek = doc.body.classList.contains("look-nav-peek");
      if (!peek && e.clientX <= EDGE_PX) {
        doc.body.classList.add("look-nav-peek");
      } else if (peek && e.clientX > LEAVE_PX) {
        doc.body.classList.remove("look-nav-peek");
      }
    },
    { passive: true },
  );
}
