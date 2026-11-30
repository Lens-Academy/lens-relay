import { describe, expect, it } from "vitest";
import { calloutOpen, chooseHeadingsToTags, chooseTagsToHeadings, escapeLensTags, isSegmentLine, lensTagLine } from "./lens-tags";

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

describe("choice groups", () => {
  const tags = [
    "# Lens: Start",
    "source:: [[../Lenses/a]]",
    "",
    '<choose count="1">',
    "# Lens: B",
    "source:: [[../Lenses/b]]",
    "",
    "# Lens: C",
    "source:: [[../Lenses/c]]",
    "</choose>",
    "",
    "# Lens: D",
    "source:: [[../Lenses/d]]",
  ].join("\n");
  const headings = [
    "# Lens: Start",
    "source:: [[../Lenses/a]]",
    "",
    "# Choose: 1",
    "## Lens: B",
    "source:: [[../Lenses/b]]",
    "",
    "## Lens: C",
    "source:: [[../Lenses/c]]",
    "",
    "# Lens: D",
    "source:: [[../Lenses/d]]",
  ].join("\n");

  it("reads a <choose> as the Choose heading over its entries one level down", () => {
    expect(chooseTagsToHeadings(tags)).toBe(headings);
  });

  it("still reads pick, the attribute's first name", () => {
    expect(chooseTagsToHeadings(tags.replace('count="1"', 'pick="1"'))).toBe(headings);
  });

  it("writes a Choose heading back as the tag", () => {
    expect(chooseHeadingsToTags(headings)).toBe(tags);
    expect(chooseHeadingsToTags(headings.replace("Choose: 1", "Choose: 1 of 2"))).toBe(tags);
  });

  it("keeps the level of a group in a submodule", () => {
    const sub = ["# Submodule: S", '<choose count="2">', "## Lens: B", "## Lens: C", "## Lens: D", "</choose>", "## Lens: E"].join("\n");
    const read = chooseTagsToHeadings(sub);
    expect(read.split("\n")).toEqual(["# Submodule: S", "## Choose: 2", "### Lens: B", "### Lens: C", "### Lens: D", "## Lens: E"]);
    expect(chooseHeadingsToTags(read)).toBe(sub);
  });

  it("leaves a group at the end of the file closed after its last line", () => {
    const end = ["# Choose: 1", "## Lens: B", "## Lens: C", "", ""].join("\n");
    expect(chooseHeadingsToTags(end)).toBe(['<choose count="1">', "# Lens: B", "# Lens: C", "</choose>", "", ""].join("\n"));
  });

  it("leaves a Choose heading or a tag inside a code fence alone", () => {
    const fenced = ["```", "# Choose: 1", "## Lens: B", '<choose count="1">', "</choose>", "```"].join("\n");
    expect(chooseHeadingsToTags(fenced)).toBe(fenced);
    expect(chooseTagsToHeadings(fenced)).toBe(fenced);
  });
});
