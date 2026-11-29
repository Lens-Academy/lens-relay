import { describe, expect, it } from "vitest";
import { lensTagLine } from "./lens-tags";

describe("lensTagLine", () => {
  it("reads a Lens tag alone on its line, with its attributes", () => {
    expect(lensTagLine('  <callout title="A > B" tone=\'blue\' collapse="closed">  ')).toEqual({
      name: "callout",
      closing: false,
      attributes: { title: "A > B", tone: "blue", collapse: "closed" },
    });
    expect(lensTagLine("<card allow-external>")).toEqual({ name: "card", closing: false, attributes: { "allow-external": "" } });
    expect(lensTagLine("</callout>")).toEqual({ name: "callout", closing: true, attributes: {} });
  });

  it("is null for any other line", () => {
    for (const line of ["<callout>text", "<sup>", "<callouts>", '</callout tone="x">', "<card>[[a]]</card>", ":::callout {}", "text"]) {
      expect(lensTagLine(line), line).toBeNull();
    }
  });
});
