(() => {
  const slides = [...document.querySelectorAll(".slides > section")];
  const callbacks = [];
  let i = 0;
  function slide(n) {
    if (!slides[n]) return;
    slides[i].classList.remove("present");
    i = n;
    slides[i].classList.add("present");
    callbacks.forEach((f) => f({ indexh: i }));
  }
  window.Reveal = {
    getSlides: () => slides, getIndices: () => ({ h: i, v: 0 }),
    slide, next: () => slide(i + 1), prev: () => slide(i - 1),
    on: (name, f) => { if (name === "slidechanged") callbacks.push(f); },
  };
  document.addEventListener("keydown", (e) => {
    const fn = { ArrowRight: Reveal.next, ArrowLeft: Reveal.prev, Home: () => slide(0), End: () => slide(2) }[e.key];
    if (fn) { fn(); e.preventDefault(); }
  });
  document.addEventListener("click", Reveal.next);
})();
