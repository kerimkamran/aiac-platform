import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { resultReadyEmail, resultReadyNotice, resultPath } from "./email";

const ID = "11111111-2222-4333-8444-555555555555";

describe("'Your result is ready' email", () => {
  afterEach(() => {
    delete process.env.NEXT_PUBLIC_SITE_URL;
  });

  it.each(["en", "az", "ru"] as const)("is written in %s with the secure result link", (lang) => {
    process.env.NEXT_PUBLIC_SITE_URL = "https://vantage.example.az/";
    const m = resultReadyEmail({ lang, name: "Aysel", title: "Sales manager", id: ID });
    const link = `https://vantage.example.az/candidate/results/${ID}`;
    expect(m.subject).toContain("Sales manager");
    expect(m.text).toContain("Aysel");
    expect(m.text).toContain(link);
    expect(m.html).toContain(link);
    // No attachment and no decision words.
    expect(m.text.toLowerCase()).not.toMatch(/hire|reject|advance|pdf/);
  });

  it("differs per language", () => {
    const subjects = (["en", "az", "ru"] as const).map((lang) => resultReadyEmail({ lang, name: "A", title: "T", id: ID }).subject);
    expect(new Set(subjects).size).toBe(3);
    expect(subjects[0]).toBe("Your result is ready: T");
  });

  it("escapes the title in the HTML", () => {
    const m = resultReadyEmail({ lang: "en", name: "A", title: "<b>x</b>", id: ID });
    expect(m.html).not.toContain("<b>x</b>");
  });

  it("has an in-app notice in each language", () => {
    for (const lang of ["en", "az", "ru"] as const) {
      const n = resultReadyNotice({ lang, title: "T" });
      expect(n.title).toContain("T");
      expect(n.body.length).toBeGreaterThan(10);
    }
    expect(resultPath(ID)).toBe(`/candidate/results/${ID}`);
  });
});
