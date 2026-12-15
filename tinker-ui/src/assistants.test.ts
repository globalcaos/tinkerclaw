// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  mountAssistants,
  readAssistants,
  withAssistantName,
  writeAssistantName,
} from "./assistants.js";
import { readLookSetting } from "./look-settings.js";

const GROUPS = [
  {
    group: "Garden",
    items: [
      { name: "Ivy", job: "plants" },
      { name: "Ana Mari", job: "" },
    ],
  },
  { group: "", items: [{ name: "Rex", job: "numbers" }] },
];

describe("the setting", () => {
  it("keeps the groups and assistants as set, trimmed", () => {
    const raw = [{ group: " Garden ", items: [{ name: " Ivy ", job: " plants " }] }];
    expect(readAssistants(raw)).toEqual([
      { group: "Garden", items: [{ name: "Ivy", job: "plants" }] },
    ]);
  });

  it("drops what is not an assistant, and a group left with none", () => {
    const raw = [
      null,
      "Garden",
      { group: "Empty", items: [] },
      { group: "No list" },
      { group: "Bad", items: [null, 3, { job: "no name" }, { name: "  " }, { name: 7 }] },
      { items: [{ name: "Rex", job: 5 }, { name: "Ivy" }] },
    ];
    expect(readAssistants(raw)).toEqual([
      {
        group: "",
        items: [
          { name: "Rex", job: "" },
          { name: "Ivy", job: "" },
        ],
      },
    ]);
    for (const raw of [undefined, null, {}, "x", []]) {
      expect(readAssistants(raw)).toEqual([]);
    }
  });

  it("reaches the page through the look", () => {
    expect(readLookSetting(undefined)!.assistants).toEqual([]);
    expect(readLookSetting({ assistants: GROUPS })!.assistants).toEqual(GROUPS);
  });
});

describe("the name in the box", () => {
  const names = ["Ivy", "Ana Mari", "Rex"];
  it("goes in front of what was typed", () => {
    expect(withAssistantName("", "Ivy", names)).toBe("Ivy, ");
    expect(withAssistantName("water the roses", "Ivy", names)).toBe("Ivy, water the roses");
  });

  it("takes the place of an assistant's name already there, and only at the start", () => {
    expect(withAssistantName("Ivy, water the roses", "Rex", names)).toBe("Rex, water the roses");
    expect(withAssistantName("Ana Mari, hi", "Ivy", names)).toBe("Ivy, hi");
    expect(withAssistantName("Rex, ", "Rex", names)).toBe("Rex, ");
    expect(withAssistantName("Tell Ivy, hi", "Rex", names)).toBe("Rex, Tell Ivy, hi");
    // A word that is no assistant's name stays.
    expect(withAssistantName("Bob, hi", "Rex", names)).toBe("Rex, Bob, hi");
  });

  it("is written with an input event and the cursor in the box", () => {
    const box = document.createElement("textarea");
    document.body.append(box);
    box.value = "Ivy, the roses";
    const input = vi.fn();
    box.addEventListener("input", input);
    writeAssistantName(box, "Rex", GROUPS);
    expect(box.value).toBe("Rex, the roses");
    expect(input).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(box);
    box.remove();
  });
});

describe("the list", () => {
  it("draws nothing without assistants", () => {
    const body = document.createElement("div");
    body.innerHTML = "<p>agents</p>";
    expect(
      mountAssistants(body, readLookSetting(undefined)!.assistants, "My assistants", () => {}),
    ).toBeNull();
    expect(body.innerHTML).toBe("<p>agents</p>");
  });

  it("stands at the top, once, with a button per assistant that picks it", () => {
    const body = document.createElement("div");
    body.innerHTML = "<p>agents</p>";
    const pick = vi.fn();
    mountAssistants(body, GROUPS, "Mis asistentes", pick);
    const list = mountAssistants(body, GROUPS, "Mis asistentes", pick)!;
    expect(body.querySelectorAll("#look-assistants")).toHaveLength(1);
    expect(body.firstElementChild).toBe(list);
    expect(list.querySelector("summary")!.textContent).toBe("Mis asistentes");
    expect([...list.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["Garden"]);
    const buttons = [...list.querySelectorAll("button")];
    expect(buttons.map((b) => b.type)).toEqual(["button", "button", "button"]);
    expect(buttons.map((b) => b.textContent)).toEqual(["Ivyplants", "Ana Mari", "Rexnumbers"]);
    buttons[2].click();
    expect(pick).toHaveBeenCalledWith("Rex");
  });
});
