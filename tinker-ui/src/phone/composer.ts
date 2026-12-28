// One composer per page. Its buttons keep their DOM order and their own tap/hold handlers.
const pressed = new Set<number>();

export function resizeComposer(ta: HTMLTextAreaElement, reset = false): void {
  if (pressed.size) return;
  const actions = document.getElementById("composer-actions")!;
  const phone = document.body.classList.contains("phone");
  const top = phone ? ta.scrollTop : 0;
  ta.style.height = "auto";
  if (!phone || !ta.value) {
    actions.classList.remove("stacked");
    if (!phone && !reset) ta.style.height = `${ta.scrollHeight}px`;
    return;
  }

  // Queue is hidden outside a mega-chat. The optional paperclip sits just after the mic.
  const count = actions.querySelectorAll("button:not([hidden])").length;
  const needed = count * 44 + (count - 1) * 6;
  const stacked = actions.classList.contains("stacked");
  // Leave more than one line of slack even with large text (24.8px).
  const threshold = stacked ? needed - 28 : needed;
  const vv = window.visualViewport;
  const fits =
    parseFloat(getComputedStyle(ta).maxHeight) >= needed &&
    (!vv || vv.height * vv.scale >= needed * 3);

  // Decide at row width in both directions. If even the wider box clears the lower
  // threshold, we can skip the narrower measurement. No intermediate layout paints.
  if (!fits || (stacked && ta.scrollHeight < threshold)) actions.classList.remove("stacked");
  const stack = fits && ta.scrollHeight >= threshold;
  actions.classList.toggle("stacked", stack);
  ta.style.height = `${Math.max(stack ? needed : 0, ta.scrollHeight)}px`;
  if (top) ta.scrollTop = top;
}

export function watchComposer(ta: HTMLTextAreaElement): void {
  const actions = document.getElementById("composer-actions")!;
  let frame = 0;
  const schedule = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (document.body.classList.contains("phone") || actions.classList.contains("stacked")) {
        resizeComposer(ta);
      }
    });
  };
  // Includes Queue appearing, language changes and the paperclip being added or removed.
  new ResizeObserver(schedule).observe(actions);
  window.addEventListener("resize", schedule);
  window.visualViewport?.addEventListener("resize", schedule);

  actions.addEventListener("pointerdown", (e) => {
    if (document.body.classList.contains("phone")) pressed.add(e.pointerId);
  });
  const release = (e: PointerEvent) => {
    if (pressed.delete(e.pointerId)) schedule();
  };
  window.addEventListener("pointerup", release, true);
  window.addEventListener("pointercancel", release, true);
  window.addEventListener("blur", () => {
    if (pressed.size) {
      pressed.clear();
      schedule();
    }
  });
}
