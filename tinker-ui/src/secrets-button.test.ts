import { describe, expect, it } from "vitest";
import {
  SECRETS_BUTTON_HTML,
  SECRETS_CHECKING,
  applySecretsButton,
  secretsButtonState,
  secretsPageUrl,
} from "./secrets-button.js";

const DOOR = "https://keeper.example.test:8447";

describe("secretsPageUrl", () => {
  it("appends /registry to an https door", () => {
    expect(secretsPageUrl(DOOR)).toBe(`${DOOR}/registry`);
    expect(secretsPageUrl(`${DOOR}/`)).toBe(`${DOOR}/registry`);
    expect(secretsPageUrl(`${DOOR}/keeper`)).toBe(`${DOOR}/keeper/registry`);
  });

  it("accepts plain http only on the loopback names", () => {
    expect(secretsPageUrl("http://127.0.0.1:8447")).toBe("http://127.0.0.1:8447/registry");
    expect(secretsPageUrl("http://localhost:8447")).toBe("http://localhost:8447/registry");
    expect(secretsPageUrl("http://keeper.example.test:8447")).toBeNull();
    expect(secretsPageUrl("http://10.0.0.5:8447")).toBeNull();
    expect(secretsPageUrl("http://127.0.0.1.example.test")).toBeNull();
  });

  it("refuses a url with a user name or a password", () => {
    expect(secretsPageUrl("https://owner@keeper.example.test")).toBeNull();
    expect(secretsPageUrl("https://owner:pw@keeper.example.test")).toBeNull();
    expect(secretsPageUrl("http://owner@127.0.0.1:8447")).toBeNull();
  });

  it("refuses other schemes and things that are not urls", () => {
    expect(secretsPageUrl("javascript:alert(1)")).toBeNull();
    expect(secretsPageUrl("data:text/html,hi")).toBeNull();
    expect(secretsPageUrl("ftp://keeper.example.test")).toBeNull();
    expect(secretsPageUrl("file:///etc/hosts")).toBeNull();
    expect(secretsPageUrl("//keeper.example.test")).toBeNull();
    expect(secretsPageUrl("/registry")).toBeNull();
    expect(secretsPageUrl("not a url")).toBeNull();
    expect(secretsPageUrl("")).toBeNull();
    expect(secretsPageUrl(null)).toBeNull();
    expect(secretsPageUrl(undefined)).toBeNull();
    expect(secretsPageUrl(8447)).toBeNull();
    expect(secretsPageUrl({ url: DOOR })).toBeNull();
  });

  it("refuses a door that carries a query or a fragment, so nothing rides along to the page", () => {
    expect(secretsPageUrl(`${DOOR}/?from=tinker`)).toBeNull();
    expect(secretsPageUrl(`${DOOR}/#t=abc`)).toBeNull();
  });

  it("refuses an absurdly long url", () => {
    expect(secretsPageUrl(`${DOOR}/${"a".repeat(5000)}`)).toBeNull();
  });
});

describe("secretsButtonState", () => {
  it("is a link to the registry page when the keeper is up with a good door", () => {
    expect(secretsButtonState({ ingest: false, keeperUp: true, door: DOOR })).toEqual({
      kind: "link",
      href: `${DOOR}/registry`,
      hint: "Secrets",
    });
  });

  it("says the keeper is unreachable when the keeper is down", () => {
    const s = secretsButtonState({ keeperUp: false, door: null });
    expect(s.kind).toBe("off");
    expect(s.hint).toMatch(/^Secrets/);
    expect(s.hint).toMatch(/unreachable/i);
  });

  it("says the keeper is unreachable on an error or an older gateway without keeperUp", () => {
    for (const answer of [null, undefined, "x", { ingest: true, cursor: 0, redacted: 0 }]) {
      const s = secretsButtonState(answer);
      expect(s.kind).toBe("off");
      expect(s.hint).toMatch(/unreachable/i);
    }
  });

  it("says there is no page when the keeper is up with no door", () => {
    const s = secretsButtonState({ keeperUp: true, door: null });
    expect(s.kind).toBe("off");
    expect(s.hint).toMatch(/^Secrets/);
    expect(s.hint).toMatch(/no page/i);
  });

  it("treats a bad door url as no page", () => {
    for (const door of [
      "http://keeper.example.test",
      "https://owner:pw@keeper.example.test",
      "javascript:alert(1)",
      42,
    ]) {
      const s = secretsButtonState({ keeperUp: true, door });
      expect(s).toEqual(secretsButtonState({ keeperUp: true, door: null }));
    }
  });
});

describe("applySecretsButton", () => {
  function button(): HTMLAnchorElement {
    const host = document.createElement("div");
    host.innerHTML = SECRETS_BUTTON_HTML;
    return host.querySelector("a")!;
  }

  it("ships as a sidebar nav button with a key icon, opening nothing until the keeper answers", () => {
    const a = button();
    expect(a.classList.contains("nav-btn")).toBe(true);
    expect(a.id).toBe("nav-secrets");
    expect(a.getAttribute("href")).toBeNull();
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    expect(a.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(a.dataset.hint).toBe(SECRETS_CHECKING);
    expect(a.dataset.tab).toBeUndefined();
    expect(a.querySelector("svg")).not.toBeNull();
    expect(a.querySelector("iframe")).toBeNull();
  });

  it("becomes a real link in a new window with no opener and no referrer", () => {
    const a = button();
    applySecretsButton(a, secretsButtonState({ keeperUp: true, door: DOOR }));
    expect(a.getAttribute("href")).toBe(`${DOOR}/registry`);
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    expect(a.dataset.hint).toBe("Secrets");
    expect(a.getAttribute("aria-disabled")).toBeNull();
  });

  it("drops the link and says why when the keeper goes down", () => {
    const a = button();
    applySecretsButton(a, secretsButtonState({ keeperUp: true, door: DOOR }));
    applySecretsButton(a, secretsButtonState(null));
    expect(a.getAttribute("href")).toBeNull();
    expect(a.getAttribute("aria-disabled")).toBe("true");
    expect(a.dataset.hint).toMatch(/unreachable/i);
    expect(a.getAttribute("aria-label")).toBe(a.dataset.hint);
  });

  it("opens nothing for a bad url", () => {
    const a = button();
    applySecretsButton(a, secretsButtonState({ keeperUp: true, door: "javascript:alert(1)" }));
    expect(a.getAttribute("href")).toBeNull();
    expect(a.dataset.hint).toMatch(/no page/i);
  });

  it("does nothing without an element", () => {
    expect(() => applySecretsButton(null, secretsButtonState(null))).not.toThrow();
  });
});
