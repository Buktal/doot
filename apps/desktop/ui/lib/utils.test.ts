/**
 * Guards the shadcn class-name exit (cn) that every component variant must
 * go through, per DESIGN.md's single class-name exit rule.
 */
import { describe, expect, test } from "bun:test";
import { cn } from "./utils";

// Suite covering conditional join and Tailwind conflict dedupe of cn().
describe("cn", () => {
  // Joins only the truthy conditional class fragments, in order.
  test("merges conditional classes", () => {
    expect(cn("a", false, undefined, "c")).toBe("a c");
  });

  // Resolves conflicting utilities by keeping the last one.
  test("keeps the last conflicting utility", () => {
    expect(cn("px-2", "px-4")).toBe("px-4");
  });
});
