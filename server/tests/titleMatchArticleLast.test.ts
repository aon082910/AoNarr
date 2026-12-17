import { describe, it, expect } from "vitest";
import { pickVerifiedProviderHit, sameTitleIgnoringQualifier, titlesMatch } from "../src/services/titleMatch.js";

describe("a title filed with its article last", () => {
  it("is the same title as the one with the article first", () => {
    expect(titlesMatch("Mummy, The", "The Mummy")).toBe(true);
    expect(titlesMatch("Christmas Carol, A", "A Christmas Carol")).toBe(true);
    expect(titlesMatch("Officer and a Gentleman, An", "An Officer and a Gentleman")).toBe(true);
    expect(sameTitleIgnoringQualifier("Wizard of Oz, The", "The Wizard of Oz")).toBe(true);
    expect(sameTitleIgnoringQualifier("Mummy, The (2017)", "The Mummy")).toBe(true);
  });

  it("takes the provider's hit for it, by year", () => {
    const hits = [
      { title: "The Mummy", year: 2017 },
      { title: "The Mummy", year: 1999 },
      { title: "The Mummy: Rebirth", year: 2019 },
    ];
    expect(pickVerifiedProviderHit(hits, "Mummy, The", 2017)).toEqual({ title: "The Mummy", year: 2017 });
  });

  it("does not make different titles the same", () => {
    expect(titlesMatch("Mummy, The", "Mummy")).toBe(false);
    expect(titlesMatch("Mummy, The", "The Mummy Returns")).toBe(false);
    // A comma followed by an article in the middle of a title is not a filed article.
    expect(titlesMatch("Me, the People", "The Me People")).toBe(false);
  });
});
