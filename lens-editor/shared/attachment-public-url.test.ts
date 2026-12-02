import { describe, expect, it } from "vitest";
import { folderPathOfPublicUrl } from "./attachment-public-url";

const BASE = "https://raw.githubusercontent.com/Lens-Academy/lens-edu-staging/staging";

describe("folderPathOfPublicUrl", () => {
  it("maps a hosted attachment URL back to its relay file", () => {
    expect(folderPathOfPublicUrl(`${BASE}/attachments/fig%20one-1a2b3c4d.png?editor=1`)).toEqual({
      folder: "Lens Edu",
      path: "/attachments/fig one-1a2b3c4d.png",
    });
  });

  it("ignores other URLs", () => {
    expect(folderPathOfPublicUrl("https://example.com/attachments/a.png")).toBeNull();
    expect(folderPathOfPublicUrl(`${BASE}x/attachments/a.png`)).toBeNull();
    expect(folderPathOfPublicUrl(`${BASE}/attachments/%E0%A4%A.png`)).toBeNull();
  });
});
