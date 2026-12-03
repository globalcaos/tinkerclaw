import { describe, expect, it } from "vitest";
import { ageText, isGoAhead, MAX_WORDS, redundancyProfile, stem } from "../src/redundancy.js";

// An invented twin of the case of 2026-11-20: a chart is built, publishing is offered, a go-ahead follows.
const SALES =
  "owner: In the dashboard with charts, add the sales of each region.\n" +
  "agent: Done. The dashboard now shows one line per region: north, south, east and west. " +
  "Each line is the sales of that region per day. Say do it and I publish it.\n" +
  "owner: ok do it";
const CHARTS =
  "owner: Add the sales chart to the dashboard.\n" +
  "agent: The dashboard now has two charts: monthly sales and yearly sales. Say the word and I publish it.";
const gaps = (request: string, conversation: string): string[] =>
  redundancyProfile(request, conversation).gaps;

describe("redundancyProfile: a short follow-up that points at a thing the conversation never had", () => {
  it("a dictated slip (community for cumulative): the chart is in the conversation, community is not", () => {
    const p = redundancyProfile("but I want to see the community chart", SALES);
    expect(p.gaps).toEqual(["the community chart"]);
    expect(p).toMatchObject({ short: true, hasConversation: true, correction: true, words: 8 });
  });

  it("a qualifier the conversation used is no gap, under a plural or a verb ending too", () => {
    expect(gaps("show me the yearly chart", CHARTS)).toEqual([]);
    expect(gaps("publish the monthly one first", CHARTS)).toEqual([]);
    expect(gaps("but I want to see the sales chart", SALES)).toEqual([]);
    expect(stem("charts")).toBe("chart");
    expect(stem("published")).toBe("publish");
  });

  it("a stand-in for something in the conversation counts as the thing: the green one, the daily one", () => {
    expect(gaps("merge it, and restore the green one too", CHARTS)).toEqual(["the green one"]);
    expect(gaps("publish the daily one first", CHARTS)).toEqual(["the daily one"]);
    expect(gaps("delete the weekly chart", CHARTS)).toEqual(["the weekly chart"]);
  });

  it("a new thing with a known qualifier is a new topic, not a gap; so is a phrase new in both words", () => {
    // "sales" is known and "report" is new: he names something new about a known subject.
    expect(gaps("also write the sales report", CHARTS)).toEqual([]);
    expect(gaps("you have the root password, use it", CHARTS)).toEqual([]);
  });

  it("an empty qualifier is stepped over, and is never the new word itself", () => {
    expect(gaps("show me the same old weekly chart", CHARTS)).toEqual([
      "the same old weekly chart",
    ]);
    expect(gaps("publish the last chart", CHARTS)).toEqual([]);
    expect(gaps("where is the chart now", CHARTS)).toEqual([]);
  });

  it("Catalan and Spanish put the qualifier after the thing", () => {
    const conv =
      "owner: Al tauler, afegeix un gràfic amb les vendes de cada regió.\n" +
      "agent: Fet. El gràfic del tauler mostra una línia per regió. Digues-me si el publico.";
    expect(gaps("però vull veure el gràfic comunitari", conv)).toEqual(["el gràfic comunitari"]);
    expect(gaps("ensenya'm el gràfic del tauler", conv)).toEqual([]);
  });

  it("a phrase never spans a clause break", () => {
    expect(gaps("not the chart, weekly please", CHARTS)).toEqual([]);
  });

  it("only a short follow-up is profiled: a long request and a first message carry no gap", () => {
    const long =
      "Please delete the weekly chart from the dashboard and then tell me what else is still left to publish there";
    expect(long.split(/\s+/).length).toBeGreaterThan(MAX_WORDS);
    expect(redundancyProfile(long, CHARTS)).toMatchObject({ short: false, gaps: [] });
    expect(redundancyProfile("delete the weekly chart", "")).toMatchObject({
      hasConversation: false,
      gaps: [],
    });
    expect(redundancyProfile("", CHARTS)).toMatchObject({ words: 0, short: false, gaps: [] });
  });

  it("codes and numbers are never the new word", () => {
    expect(gaps("open the v2 chart", CHARTS)).toEqual([]);
  });

  it("a correction marker is recorded and is no flag by itself", () => {
    const p = redundancyProfile("Actually I changed my mind, publish now", CHARTS);
    expect(p.correction).toBe(true);
    expect(p.gaps).toEqual([]);
    expect(redundancyProfile("button colours next", CHARTS).correction).toBe(false);
  });
});

describe("isGoAhead and ageText", () => {
  it("approval words, a go word, or both, and nothing that says what to do", () => {
    for (const yes of [
      "ok do it",
      "good, do it",
      "ok",
      "Keep going",
      "Go on with all",
      "yes, go ahead",
      "ok then do it.",
      "endavant",
      "vale, adelante",
      "perfect, ship it!",
    ])
      expect(isGoAhead(yes), yes).toBe(true);
    for (const no of [
      "",
      "do it with the yearly chart",
      "good, now publish the weekly chart",
      "Keep going, fix it",
      "what is good?",
      "ok but first show me the diff of the chart module",
    ])
      expect(isGoAhead(no), no).toBe(false);
  });

  it("says a span of time the way a person does", () => {
    expect(ageText(10 * 60_000)).toBe("10 minutes");
    expect(ageText(14 * 3_600_000)).toBe("14 hours");
    expect(ageText(47.6 * 3_600_000)).toBe("2 days");
  });
});
