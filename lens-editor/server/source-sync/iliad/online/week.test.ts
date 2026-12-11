import { describe, expect, it } from "vitest";
import { isVideoUrl, WEEK } from "./week";

// week.json is copied from Leonard's site, which also lists the recordings.
// Lens Edu is mirrored to a public repository, and the lectures are licensed
// for course participants only, so no recording's address may reach it.
describe("week.json", () => {
  const text = JSON.stringify(WEEK);

  it("holds no address of a video, in any field, with or without its scheme", () => {
    const strings: string[] = [];
    const walk = (value: unknown): void => {
      if (typeof value === "string") strings.push(value);
      else if (value && typeof value === "object") Object.values(value).forEach(walk);
    };
    walk(WEEK);
    for (const token of strings.flatMap((value) => value.split(/[\s()<>[\]"'`,]+/))) expect(isVideoUrl(token), token).toBe(false);
  });

  it("names every block once, and every section as <worksheet>#<anchor>", () => {
    const blocks = WEEK.days.flatMap((day) => day.blocks);
    expect(new Set(blocks.map((block) => block.id)).size).toBe(blocks.length);
    // A key is what a lens is found by: two blocks with one key would share a lens.
    expect(blocks.every((block) => /^[A-Z]{3}-\d+(\.\d+)?$/.test(block.key))).toBe(true);
    expect(new Set(blocks.map((block) => block.key)).size).toBe(blocks.length);
    for (const step of blocks.flatMap((block) => [...block.steps, ...block.extra])) {
      if (step.material) expect(step.material).toMatch(/^[a-z0-9-]+#[\w-]+$/);
    }
  });

  it("holds none of the site's planning notes", () => {
    expect(text).not.toMatch(/\bTBC\b|Cut timestamps|reviewed \(/);
  });
});
