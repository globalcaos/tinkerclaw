import { afterEach, describe, expect, it } from "vitest";
import { FORTUNE_COOKIES } from "../../src/shared/fortune-cookies.js";
import { fortuneFor, mountFortuneButton, SPANISH_FORTUNES } from "./fortune-button.js";
import { closeTopbarCard } from "./topbar-card.js";

const card = () => document.getElementById("fortune-card");

// The foot of the left column as app.ts builds it; the ⚙ is already there when the fortune comes.
function mount(lang: string): HTMLElement {
  document.body.innerHTML =
    '<nav class="sidebar"><div class="nav-foot"><button id="nav-settings"></button></div></nav>';
  mountFortuneButton(document.querySelector(".nav-foot")!, lang);
  return document.getElementById("nav-fortune")!;
}

afterEach(() => {
  closeTopbarCard();
  document.body.innerHTML = "";
});

describe("the fortune button", () => {
  it("shows nothing until it is pressed, then one line, and closes on a second press", () => {
    const button = mount("en-GB");
    expect(card()).toBeNull();
    button.click();
    expect(FORTUNE_COOKIES).toContain(card()!.textContent);
    button.click();
    expect(card()).toBeNull();
  });

  it("closes on a click elsewhere, and Escape closes it without reaching the page", () => {
    const button = mount("en");
    button.click();
    card()!.click();
    expect(card()).not.toBeNull();
    document.body.click();
    expect(card()).toBeNull();

    button.click();
    let reached = 0;
    const seen = () => (reached += 1);
    document.body.addEventListener("keydown", seen);
    const escape = () =>
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    escape();
    expect(card()).toBeNull();
    expect(reached).toBe(0);
    escape();
    expect(reached).toBe(1);
    document.body.removeEventListener("keydown", seen);
  });

  it("stands at the foot of the left column, above the ⚙, and opens its card beside the column", () => {
    const button = mount("en");
    expect([...document.querySelector(".nav-foot")!.children].map((el) => el.id)).toEqual([
      "nav-fortune",
      "nav-settings",
    ]);
    const box = (left: number, top: number, width: number, height: number) =>
      ({ left, top, right: left + width, bottom: top + height, width, height }) as DOMRect;
    // jsdom's window is 1024 × 768.
    document.querySelector("nav")!.getBoundingClientRect = () => box(0, 0, 48, 768);
    button.getBoundingClientRect = () => box(6, 700, 36, 36);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    button.click();
    // jsdom lays nothing out, so the card measures 0 × 0: its left edge is 8 px right of the column, its bottom the button's.
    expect([card()!.style.left, card()!.style.top]).toEqual(["56px", "736px"]);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    document.body.click();
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });

  it("speaks the page's language", () => {
    expect(SPANISH_FORTUNES).toContain(fortuneFor("es-ES"));
    expect(FORTUNE_COOKIES).toContain(fortuneFor("ca"));
    expect(mount("es").dataset.hint).toBe("Galleta de la fortuna");
  });

  it("tells the fortune in the language of the press when the page's language can change (2026-12-22)", () => {
    document.body.innerHTML =
      '<nav class="sidebar"><div class="nav-foot"><button id="nav-settings"></button></div></nav>';
    let lang = "en";
    mountFortuneButton(document.querySelector(".nav-foot")!, () => lang);
    const button = document.getElementById("nav-fortune")!;
    expect(button.dataset.hint).toBe("Fortune cookie");
    lang = "es";
    button.click();
    expect(SPANISH_FORTUNES).toContain(card()!.textContent);
    button.click();
    lang = "en";
    button.click();
    expect(FORTUNE_COOKIES).toContain(card()!.textContent);
  });
});
