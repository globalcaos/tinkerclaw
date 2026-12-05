import { afterEach, describe, expect, it } from "vitest";
import { FORTUNE_COOKIES } from "../../src/shared/fortune-cookies.js";
import { fortuneFor, mountFortuneButton, SPANISH_FORTUNES } from "./fortune-button.js";
import { closeTopbarCard } from "./topbar-card.js";

const card = () => document.getElementById("fortune-card");

function mount(lang: string): HTMLElement {
  document.body.innerHTML = '<div class="toolbox"><span id="tb-exec"></span></div>';
  mountFortuneButton(document.querySelector(".toolbox")!, lang);
  return document.getElementById("tb-fortune")!;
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

  it("speaks the page's language", () => {
    expect(SPANISH_FORTUNES).toContain(fortuneFor("es-ES"));
    expect(FORTUNE_COOKIES).toContain(fortuneFor("ca"));
    expect(mount("es").dataset.hint).toBe("Galleta de la fortuna");
  });
});
