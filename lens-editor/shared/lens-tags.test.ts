import { describe, expect, it } from "vitest";
import { calloutOpen, escapeLensTags, isSegmentLine, lensTagLine } from "./lens-tags";

describe("lensTagLine", () => {
  it("reads a Lens tag alone on its line, with its attributes", () => {
    expect(lensTagLine('  <callout title="A > B" tone="blue" collapse="closed">  ')).toEqual({
      name: "callout",
      closing: false,
      selfClosing: false,
      attributes: { title: "A > B", tone: "blue", collapse: "closed" },
    });
    expect(lensTagLine("<card allow-external>")).toMatchObject({ name: "card", attributes: { "allow-external": "" } });
    expect(lensTagLine("</callout>")).toMatchObject({ name: "callout", closing: true });
    expect(lensTagLine("<card />")).toMatchObject({ name: "card", selfClosing: true });
  });

  it("is null for any other line, single-quoted attributes included (the platform reads none)", () => {
    for (const line of ["<callout>text", "<sup>", "<callouts>", "<callout title='x'>", "<card>[[a]]</card>", ":::callout {}", "text"]) {
      expect(lensTagLine(line), line).toBeNull();
    }
  });
});

describe("escapeLensTags", () => {
  it("escapes the < of a Lens tag only", () => {
    expect(escapeLensTags("<callout> </hide> <card allow-external> <sup> <notes> <b>")).toBe("&lt;callout> &lt;/hide> &lt;card allow-external> <sup> <notes> <b>");
  });
});

describe("calloutOpen", () => {
  it("writes the attributes it has, a quote as &quot;", () => {
    expect(calloutOpen({ title: 'The "bitter" {lesson}', tone: "blue", collapse: "closed" })).toBe('<callout title="The &quot;bitter&quot; {lesson}" tone="blue" collapse="closed">');
    expect(calloutOpen({ tone: "amber" })).toBe('<callout tone="amber">');
    expect(lensTagLine(calloutOpen({ title: 'a "b"' }))?.attributes.title).toBe("a &quot;b&quot;");
  });
});

describe("isSegmentLine", () => {
  it("knows the platform's segment headers and question embeds", () => {
    for (const line of ["#### Text", "##### Video: x", "###### Question Set", "#### End Callout", "#### chat", "![[../Questions/q1]]"]) {
      expect(isSegmentLine(line), line).toBe(true);
    }
    for (const line of ["### Text", "#### Background", "####Text", "![[image.png]]", "text ![[../Questions/q]]"]) {
      expect(isSegmentLine(line), line).toBe(false);
    }
  });
});
