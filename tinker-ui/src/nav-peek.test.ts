import { describe, expect, it } from "vitest";
import { EDGE_PX, LEAVE_PX, startNavPeek } from "./nav-peek.js";

const move = (x: number) => document.dispatchEvent(new MouseEvent("mousemove", { clientX: x }));
const peeking = () => document.body.classList.contains("look-nav-peek");

describe("the left column's peek", () => {
  it("comes near the left edge, not only at it, stays over the column, and goes past it", () => {
    startNavPeek();
    move(600);
    expect(peeking()).toBe(false);
    move(EDGE_PX);
    expect(peeking()).toBe(true);
    move(48);
    move(LEAVE_PX);
    expect(peeking()).toBe(true);
    move(LEAVE_PX + 1);
    expect(peeking()).toBe(false);
    move(EDGE_PX + 1);
    expect(peeking()).toBe(false);
  });
});
