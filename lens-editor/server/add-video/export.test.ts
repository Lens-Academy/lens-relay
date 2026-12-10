import { describe, it, expect } from "vitest";
import {
  formatTimestamp,
  generateTimestampsJson,
  generateMarkdown,
  generateFilenameBase,
  generateVideoStubMarkdown,
  isPrivateVideoMarkdown,
  withPrivateFlag,
} from "./export";
import type { TimestampedWord } from "./types";

describe("formatTimestamp", () => {
  it("formats seconds to M:SS.mm", () => {
    expect(formatTimestamp(0.08)).toBe("0:00.08");
    expect(formatTimestamp(63.5)).toBe("1:03.50");
    expect(formatTimestamp(123.456)).toBe("2:03.46");
    expect(formatTimestamp(0)).toBe("0:00.00");
  });
});

describe("generateTimestampsJson", () => {
  it("converts timestamped words to formatted entries", () => {
    const words: TimestampedWord[] = [
      { text: "Hello", start: 0.08 },
      { text: "world", start: 1.5 },
    ];
    const result = generateTimestampsJson(words);
    expect(result).toEqual([
      { text: "Hello", start: "0:00.08" },
      { text: "world", start: "0:01.50" },
    ]);
  });
});

describe("generateMarkdown", () => {
  it("generates markdown with YAML frontmatter", () => {
    const md = generateMarkdown({
      title: "AI Self Improvement - Computerphile",
      channel: "Computerphile",
      url: "https://www.youtube.com/watch?v=5qfIgCiYlfY",
      body: "First paragraph.\n\nSecond paragraph.",
    });
    expect(md).toBe(
      "---\n" +
        'title: "AI Self Improvement - Computerphile"\n' +
        'channel: "Computerphile"\n' +
        'url: "https://www.youtube.com/watch?v=5qfIgCiYlfY"\n' +
        "---\n" +
        "\n" +
        "First paragraph.\n" +
        "\n" +
        "Second paragraph.\n",
    );
  });
});

// Private videos: the Lens platform shows a file with `private:` set to
// anything but false only to cohort members of a course that uses it
// (lens-platform content_processor isPrivateVideo).
describe("private videos", () => {
  const params = { title: "Lecture", channel: "Iliad", url: "https://www.youtube.com/watch?v=abc" };

  it("writes private: true only when asked", () => {
    expect(generateMarkdown({ ...params, body: "Words.", private: true })).toBe(
      '---\ntitle: "Lecture"\nchannel: "Iliad"\nurl: "https://www.youtube.com/watch?v=abc"\nprivate: true\n---\n\nWords.\n',
    );
    expect(generateMarkdown({ ...params, body: "Words." })).not.toContain("private");
    expect(generateVideoStubMarkdown({ ...params, private: true })).toContain('watch?v=abc"\nprivate: true\ntags:');
  });

  it.each([
    ["private: true", true],
    ["private: yes", true],
    ['private: "true"', true],
    ["private:", true],
    ["private: false", false],
    ["", false],
  ])("reads %j as private=%s, like the platform", (line, expected) => {
    expect(isPrivateVideoMarkdown(`---\ntitle: x\n${line}\n---\n\nBody.\n`)).toBe(expected);
  });

  it("counts a private: line in a frontmatter that does not parse as private", () => {
    expect(isPrivateVideoMarkdown("---\ntitle: [unclosed\nprivate: false\n---\n")).toBe(true);
    expect(isPrivateVideoMarkdown("No frontmatter. private: true\n")).toBe(false);
    expect(isPrivateVideoMarkdown("Text\n\n---\nprivate: [x\n---\n")).toBe(false);
    expect(isPrivateVideoMarkdown("\uFEFF---\ntitle: x\nprivate: true\n---\n")).toBe(true);
  });

  it("adds the flag last in the frontmatter, keeping everything else byte for byte", () => {
    const md = '---\ntitle: "Lecture"\nurl: "u"\ntags:\n  - "a"\n---\n\n%%\nnote\n%%\n\nprivate: false in the body\n';
    expect(withPrivateFlag(md)).toBe(
      '---\ntitle: "Lecture"\nurl: "u"\ntags:\n  - "a"\nprivate: true\n---\n\n%%\nnote\n%%\n\nprivate: false in the body\n',
    );
  });

  // Prevents: a hand-edited file whose flag only looked added (a url wrapped
  // onto its next line lost; a later or quoted `private: false` still winning).
  it("replaces every private key, keeps a wrapped url, and leaves a private file alone", () => {
    expect(withPrivateFlag("---\ntitle: x\nprivate: false\n---\nBody\n")).toBe("---\ntitle: x\nprivate: true\n---\nBody\n");
    expect(withPrivateFlag("---\nprivate: true\nprivate: false\n---\nBody\n")).toBe("---\nprivate: true\n---\nBody\n");
    expect(withPrivateFlag('---\n"private": false\n---\nBody\n')).toBe("---\nprivate: true\n---\nBody\n");
    expect(withPrivateFlag('---\nurl:\n  "https://y/v"\n---\n')).toBe('---\nurl:\n  "https://y/v"\nprivate: true\n---\n');
    expect(withPrivateFlag("\uFEFF---\r\ntitle: x\r\n---\r\nBody\r\n")).toBe("---\ntitle: x\nprivate: true\n---\nBody\r\n");
    const already = "---\ntitle: x\nprivate: yes\n---\nBody\n";
    expect(withPrivateFlag(already)).toBe(already);
    expect(withPrivateFlag("Body only.\n")).toBe("---\nprivate: true\n---\n\nBody only.\n");
  });
});

describe("generateFilenameBase", () => {
  it("generates lowercase hyphenated filename", () => {
    expect(
      generateFilenameBase(
        "Computerphile",
        "AI Self Improvement - Computerphile",
      ),
    ).toBe("computerphile-ai-self-improvement");
  });

  it("strips special characters", () => {
    expect(generateFilenameBase("Channel", "What's the Deal? (Part 1)")).toBe(
      "channel-whats-the-deal-part-1",
    );
  });

  it("removes channel name suffix from title", () => {
    expect(
      generateFilenameBase("Computerphile", "AI Safety - Computerphile"),
    ).toBe("computerphile-ai-safety");
  });
});
