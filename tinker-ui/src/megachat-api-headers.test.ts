import { describe, expect, it } from "vitest";
import { megachatApiHeaders } from "./megachat-api-headers.ts";

describe("megachatApiHeaders", () => {
  it("sends the house token as Bearer so the gateway's mega-chat routes accept the page", () => {
    expect(megachatApiHeaders("t0k", null)).toEqual({ Authorization: "Bearer t0k" });
  });
  it("keeps the seat header beside it", () => {
    expect(megachatApiHeaders("t0k", "team-1")).toEqual({
      "X-Tinker-Seat": "team-1",
      Authorization: "Bearer t0k",
    });
  });
  it("sends nothing it does not have", () => {
    expect(megachatApiHeaders("", null)).toEqual({});
    expect(megachatApiHeaders("", "team-1")).toEqual({ "X-Tinker-Seat": "team-1" });
  });
});
