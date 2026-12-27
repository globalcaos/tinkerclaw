// The order of the model choice when the look's detail is "Projects first" (look-settings.ts, 2026-12-15).
//
// The full page draws the chips weakest to strongest after Auto, so the smartest sits on the right. A reader who asked
// for a quiet page reads the first chips first, so there the strongest comes first. Only the order changes: every chip
// keeps its own stop index (data-model-idx), so what a click selects, what is pinned and what is refused stay the same.
//
// Pure: no DOM, no storage.

/** Auto first; then by score, highest first; a chip with no known score goes last. Equal ones keep their order. */
export function strongestFirst<T>(
  items: readonly T[],
  isAuto: (item: T) => boolean,
  score: (item: T) => number | undefined,
): T[] {
  const known = (n: number | undefined): n is number => typeof n === "number" && Number.isFinite(n);
  return items
    .map((item, at) => ({ item, at, auto: isAuto(item), s: score(item) }))
    .toSorted((a, b) => {
      if (a.auto !== b.auto) {
        return a.auto ? -1 : 1;
      }
      const ka = known(a.s);
      const kb = known(b.s);
      if (ka !== kb) {
        return ka ? -1 : 1;
      }
      if (ka && kb && a.s !== b.s) {
        return (b.s as number) - (a.s as number);
      }
      return a.at - b.at;
    })
    .map(({ item }) => item);
}
