import { describe, expect, it } from "vitest";
import {
  distinctIcon,
  distinctWords,
  iconKey,
  nameKey,
  planUniqueNames,
  splitName,
  type NamedTab,
} from "./tab-name-unique.js";

const CATALOG = ["🚀", "🌲", "🧭", "🪁", "🎈", "🌵", "🍀", "🪐", "🛶", "🎯"];

function apply(tabs: NamedTab[], renames: { id: string; title: string }[]): NamedTab[] {
  const by = new Map(renames.map((r) => [r.id, r.title]));
  return tabs.map((t) => ({ ...t, title: by.get(t.id) ?? t.title }));
}

function assertDistinct(tabs: NamedTab[]): void {
  const named = tabs.filter((t) => t.kind !== "fortune");
  const icons = named.map((t) => iconKey(splitName(t.title).icon)).filter(Boolean);
  const names = named.map((t) => nameKey(t.title));
  expect(new Set(icons).size).toBe(icons.length);
  expect(new Set(names).size).toBe(names.length);
  for (const t of named) expect(splitName(t.title).icon).toBeTruthy();
}

describe("planUniqueNames", () => {
  // A desk with repeats: three "👻 Garden", two "🦞 TinkerClaw", five "slave",
  // 📱 and 🏷️ twice, and a ticket with no icon.
  const desk: NamedTab[] = [
    { id: "main", title: "🏠 Main", kind: "manual", isRoot: true },
    { id: "old-garden", title: "👻 Garden", kind: "manual", formerRootOf: "Garden" },
    { id: "sms", title: "📱 SMS gateway notes", kind: "auto" },
    { id: "s1", title: "🧎 slave", kind: "manual", masterWords: "Cost model" },
    { id: "s2", title: "😁 slave", kind: "manual", masterWords: "Label check" },
    { id: "s3", title: "🏷️ slave", kind: "auto", masterWords: "Demo line" },
    { id: "s4", title: "⛓️ slave", kind: "manual" },
    { id: "root1-garden", title: "👻 Garden", kind: "manual", formerRootOf: "Garden" },
    { id: "proof", title: "butler proof", kind: "manual" },
    { id: "tc-old", title: "🦞 TinkerClaw", kind: "manual", formerRootOf: "TinkerClaw" },
    { id: "garden", title: "👻 Garden", kind: "manual", isRoot: true },
    { id: "tc", title: "🦞 TinkerClaw", kind: "manual", isRoot: true },
    { id: "phone", title: "📱 Phone megachat menu", kind: "manual" },
    { id: "uniq", title: "🏷️ Unique chat names", kind: "manual" },
    { id: "new", title: "New chat", kind: "fortune" },
  ];

  it("leaves no repeated icon or name, and never moves a root", () => {
    const renames = planUniqueNames(desk, { catalog: CATALOG });
    const after = apply(desk, renames);
    assertDistinct(after);
    for (const id of ["main", "garden", "tc", "new"]) {
      expect(renames.find((r) => r.id === id)).toBeUndefined();
    }
  });

  it("keeps the first slave, names a later one after its master and an old root as an old mega-chat", () => {
    const after = apply(desk, planUniqueNames(desk, { catalog: CATALOG }));
    const words = (id: string) => splitName(after.find((t) => t.id === id)!.title).words;
    expect(words("s1")).toBe("slave");
    expect(words("s2")).toBe("slave of Label check");
    expect(words("old-garden")).toBe("Garden old mega-chat");
    expect(words("root1-garden")).toBe("Garden old mega-chat two");
    expect(words("tc-old")).toBe("TinkerClaw old mega-chat");
  });

  it("keeps the leftmost holder of an icon and moves the later one", () => {
    const renames = planUniqueNames(desk, { catalog: CATALOG });
    expect(renames.find((r) => r.id === "sms")).toBeUndefined();
    const phone = renames.find((r) => r.id === "phone")!;
    expect(splitName(phone.title).words).toBe("Phone megachat menu");
    expect(phone.wordsChanged).toBe(false);
  });

  it("gives an icon-less named chat an icon, the caller's guess first", () => {
    const renames = planUniqueNames([{ id: "p", title: "butler proof", kind: "manual" }], {
      catalog: CATALOG,
      iconFor: () => "🤵",
    });
    expect(renames).toEqual([{ id: "p", title: "🤵 butler proof", wordsChanged: false }]);
  });

  it("treats a reserved area pair as taken even when its root is not open", () => {
    const renames = planUniqueNames([{ id: "x", title: "🔬 Research", kind: "auto" }], {
      catalog: CATALOG,
      reservedIcons: ["🔬"],
      reservedNames: ["Research"],
    });
    expect(renames[0].title).not.toContain("🔬");
    expect(nameKey(renames[0].title)).not.toBe("research");
  });

  it("is a no-op on a desk that already holds no repeats", () => {
    const clean = apply(desk, planUniqueNames(desk, { catalog: CATALOG }));
    expect(planUniqueNames(clean, { catalog: CATALOG })).toEqual([]);
  });

  it("counts ⚙️ and ⚙ as one icon", () => {
    const renames = planUniqueNames(
      [
        { id: "a", title: "⚙️ Demo line", kind: "manual" },
        { id: "b", title: "⚙ Config", kind: "manual" },
      ],
      { catalog: CATALOG },
    );
    expect(renames.map((r) => r.id)).toEqual(["b"]);
  });
});

describe("distinctWords / distinctIcon", () => {
  it("returns free words as they are", () => {
    expect(distinctWords("Shelf scan", new Set(["reviewer"]))).toBe("Shelf scan");
  });
  it("uses a free hint before a counter, and a counter word, not (2)", () => {
    expect(distinctWords("slave", new Set(["slave"]), ["slave of Reviewer"])).toBe(
      "slave of Reviewer",
    );
    expect(distinctWords("slave", new Set(["slave"]))).toBe("slave two");
  });
  it("stays inside the 48-character tab limit", () => {
    const long = "a".repeat(60);
    expect(distinctWords(long, new Set()).length).toBeLessThanOrEqual(45);
  });
  it("walks to the catalog when every preferred icon is taken", () => {
    expect(distinctIcon(["🚀"], new Set(["🚀", "🌲"]), CATALOG)).toBe("🧭");
    expect(distinctIcon(["🚀"], new Set(CATALOG), CATALOG)).toBeNull();
  });
});
