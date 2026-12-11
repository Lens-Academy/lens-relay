import { describe, expect, it, vi } from "vitest";
import { memoryFiles } from "../__fixtures__/files/course";
import type { Snapshot, Worksheet } from "../types";
import { exerciseOnly, ONLINE_RULES, onlineLayout, withoutPieces } from "./build";
import { syncOnlineCourse } from "./sync";
import { assignKeys, isVideoUrl, weekVersion, withoutVideoLinks, type Week, type WeekBlock, type WeekDay, type WeekStep } from "./week";

const LAYOUT = onlineLayout("Lens Edu/courses/in-development/iliad-intensive-online.md");
const COURSE = LAYOUT.course;
const MONDAY = "Lens Edu/modules/Iliad Online/Iliad Online 1 - Monday.md";
const TUESDAY = "Lens Edu/modules/Iliad Online/Iliad Online 2 - Tuesday.md";
const lensPath = (day: string, name: string) => `Lens Edu/Lenses/Iliad Online/${day}/Iliad Online ${name}.md`;
const KICKOFF = lensPath("1 Monday", "MON-1 - Kick-off");
const LECTURE = lensPath("1 Monday", "MON-2 - Alignment intro");
const EXERCISES = lensPath("1 Monday", "MON-3 - Exercises");
const READING = lensPath("2 Tuesday", "TUE-1 - Reading");

const PAGE = [
  "## 1. Setup",
  "",
  "Intro text about the setup.",
  "",
  "### 1.1 Detail",
  "",
  "Detail text.",
  "",
  '<Exercise id="prob-a">',
  "**Exercise 1.1.** Show A.",
  "</Exercise>",
  "",
  "<Solution>",
  "Because A.",
  "</Solution>",
  "",
  "**Definition 1.2.** Text that follows the exercise on the page.",
  "",
  '<Exercise id="prob-b">',
  "**Exercise 1.3.** Show B.",
  "</Exercise>",
  "",
  "## 2. Next",
  "",
  "The next section.",
  "",
].join("\n");

const worksheet = (mdx = PAGE): Worksheet => ({
  slug: "one",
  cluster: { id: "B", label: "B — Learning", urlSlug: "learning" },
  dayCode: "B.1",
  dayTitle: "One",
  code: "B.1",
  title: "One",
  summary: null,
  contributors: ["Ada L"],
  slides: null,
  pageUrl: "https://iliad-intensive.org/learning/one/",
  mdx,
});

function source(commit: string, mdx = PAGE) {
  const snapshot = vi.fn(async (): Promise<Snapshot> => ({ commit, worksheets: [worksheet(mdx)], asset: async () => new Uint8Array(), warnings: [], deployedAt: new Date(0) }));
  return { commit: async () => commit, snapshot };
}

const step = (over: Partial<WeekStep>): WeekStep => ({ kind: "read", title: "", link: null, minutes: null, note: null, material: null, url: null, more: [], noSolution: null, ...over });
const block = (over: Partial<WeekBlock> & Pick<WeekBlock, "id" | "type" | "title">): WeekBlock => ({
  key: over.id,
  minutes: 30,
  intro: null,
  questions: null,
  video: null,
  furtherWatching: [],
  steps: [],
  extra: [],
  ...over,
});

const WEEK = (): Week => ({
  site: "https://intensive-online.pages.dev",
  material: "c0",
  days: [
    {
      code: "MON",
      title: "Monday 14 December",
      theme: "The problem",
      blocks: [
        block({ id: "MON-1", type: "live", title: "Kick-off", steps: [step({ kind: "discuss", title: "Welcome, how a day runs" })] }),
        block({ id: "MON-2", type: "watch", title: "Alignment intro", minutes: 45, questions: "#online-questions, post Alignment", video: { title: "AI Alignment Introduction", speakers: "George Robinson", minutes: null } }),
        block({
          id: "MON-3",
          type: "group",
          title: "Exercises",
          intro: "Work with your group.",
          steps: [
            step({
              title: "1. Setup",
              material: "one#1-setup",
              url: "https://iliad-intensive.org/learning/one/#1-setup",
              more: [
                { text: "Exercise 1.1", url: "https://iliad-intensive.org/learning/one/#prob-a" },
                { text: "Exercise 1.3", url: "https://iliad-intensive.org/learning/one/#prob-b" },
              ],
            }),
            step({ kind: "exercise", title: "Exercise 1.1 [10]", material: "one#prob-a", url: "https://iliad-intensive.org/learning/one/#prob-a" }),
          ],
          extra: [step({ kind: "exercise", title: "Colab", link: { text: "Colab: notebook", url: "https://colab.research.google.com/x" } })],
        }),
      ],
    },
    {
      code: "TUE",
      title: "Tuesday 15 December",
      theme: "Agents",
      blocks: [block({ id: "TUE-1", type: "study", title: "Reading", steps: [step({ title: "Gone", material: "one#gone", url: "https://iliad-intensive.org/learning/one/#gone" })] })],
    },
  ],
});

let ids = 0;
const newId = () => `id-${++ids}`;

describe("syncOnlineCourse", () => {
  it("makes the course file, a module per day and a lens per block, the course file last", async () => {
    const files = memoryFiles({});
    const report = await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });

    expect(report.written).toEqual([KICKOFF, LECTURE, EXERCISES, READING, MONDAY, TUESDAY, COURSE]);
    expect(files.calls.at(-1)).toBe(`write ${COURSE}`);
    const course = files.files.get(COURSE)!;
    expect(course).toContain("upstream_commit: 'c1'");
    expect(course).toContain(`sync_rules: '${ONLINE_RULES}'`);
    expect(course).toContain("# Module: [[../../modules/Iliad Online/Iliad Online 1 - Monday|Monday: The problem]]\n# Module: [[../../modules/Iliad Online/Iliad Online 2 - Tuesday|Tuesday: Agents]]\n");
    expect(files.files.get(MONDAY)).toContain(
      "# Lens: Kick-off (live call)\nsource:: [[../../Lenses/Iliad Online/1 Monday/Iliad Online MON-1 - Kick-off]]\n\n# Lens: Alignment intro\nsource:: [[../../Lenses/Iliad Online/1 Monday/Iliad Online MON-2 - Alignment intro]]\n",
    );
    const kickoff = files.files.get(KICKOFF)!;
    expect(kickoff).toContain('upstream_key: "iliad-online#MON-1"');
    expect(kickoff).toContain("duration_minutes: 30");
    expect(kickoff).toContain("*A live call, 30 minutes.*");
    expect(kickoff).toContain("**Discuss:** Welcome, how a day runs.");
  });

  it("shows a section with the text between its exercises but not them, and an exercise with its solution but not the text after it", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    const lens = files.files.get(EXERCISES)!;

    // The section: its own heading is the step's, the one under it moves up under that.
    expect(lens).toContain("\\## 1. Setup\n\nIntro text about the setup.\n\n\\### 1.1 Detail\n\nDetail text.\n\n**Definition 1.2.** Text that follows the exercise on the page.");
    expect(lens).not.toContain("1.3** Show B");
    expect(lens.match(/Text that follows the exercise/g)).toHaveLength(1);
    // Exercises the block shows itself are not linked again; the others are.
    expect(lens).toContain("More from this section, on iliad-intensive.org: [Exercise 1.3](https://iliad-intensive.org/learning/one/#prob-b).");
    expect(lens).toContain("\\## Exercise 1.1\n");
    expect(lens.slice(lens.indexOf("\\## Exercise 1.1"))).toContain("Because A.");
    expect(lens.slice(lens.indexOf("\\## Exercise 1.1"))).not.toContain("Text that follows the exercise");
    expect(lens).toContain("\\## If you have time\n\n**Exercise:** [Colab: notebook](https://colab.research.google.com/x).");
    expect(lens).toContain("authors:\n  - \"Ada L\"");
  });

  it("links to a section the site no longer has, and says so", async () => {
    const files = memoryFiles({});
    const report = await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });

    expect(files.files.get(READING)).toContain("[Read it on iliad-intensive.org](https://iliad-intensive.org/learning/one/#gone)");
    expect(report.warnings.some((w) => w.includes("one#gone is not on iliad-intensive.org"))).toBe(true);
  });

  it("says a lecture is coming, with no address, until a person adds a Video segment, which it keeps with the person's fields", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    const before = files.files.get(LECTURE)!;
    expect(before).toContain("The recording of *AI Alignment Introduction*, by George Robinson, will be here before the session starts.");
    expect(before).toContain("Post your questions in **#online-questions** on Iliad's Discord, in the post **Alignment**.");
    // What learners see has no address: the recording is not public.
    expect(before.slice(before.indexOf("\n---\n", 4))).not.toMatch(/https?:\/\//);

    const video = "#### Video\nsource:: [[../../../video_transcripts/Alignment intro]]\nfrom:: 0:10\n";
    files.files.set(LECTURE, before.replace("upstream_key:", 'tldr: "Set by hand."\nupstream_key:') + `\n${video}`);
    const report = await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c2"), newId });

    const after = files.files.get(LECTURE)!;
    expect(report.written).toContain(LECTURE);
    expect(after).toContain(video);
    expect(after).not.toContain("will be here before the session starts");
    expect(after).toContain('tldr: "Set by hand."');
    expect(after.match(/^id: .*$/m)?.[0]).toBe(before.match(/^id: .*$/m)?.[0]);
    // Under the introduction.
    expect(after.indexOf("#### Video")).toBeLessThan(after.indexOf("**Discuss") === -1 ? Infinity : after.indexOf("**Discuss"));
    expect(after.indexOf("#### Video")).toBeGreaterThan(after.indexOf("Post your questions"));
  });

  it("does nothing, and reads only the course file, when it records the commit, the week and the rules", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    files.calls.length = 0;
    const again = source("c1");
    const read = vi.spyOn(files, "read");

    expect(await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: again, newId })).toMatchObject({ changed: false, written: [] });
    expect(again.snapshot).not.toHaveBeenCalled();
    expect(read.mock.calls).toEqual([[COURSE]]);
  });

  it("writes nothing when it runs again on what it wrote", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    files.calls.length = 0;

    expect(await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId, force: true })).toMatchObject({ changed: false, written: [] });
    expect(files.calls).toEqual([]);
  });

  it("plans again when the week changes, keeping ids, and leaves the lens of a block that left the week where it is", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    const kickoffId = files.files.get(KICKOFF)!.match(/^id: .*$/m)![0];
    const week = WEEK();
    week.days[0].blocks = week.days[0].blocks.filter((b) => b.id !== "MON-3");
    week.days[0].blocks[0].title = "Welcome";

    const report = await syncOnlineCourse({ files, layout: LAYOUT, week, source: source("c1"), newId });

    // The renamed block keeps its file and id; its title follows the week.
    expect(files.files.get(KICKOFF)).toContain(kickoffId);
    expect(files.files.get(KICKOFF)).toContain('title: "Welcome (live call)"');
    expect(files.files.get(MONDAY)).toContain("# Lens: Welcome (live call)\nsource:: [[../../Lenses/Iliad Online/1 Monday/Iliad Online MON-1 - Kick-off]]");
    expect(files.files.get(MONDAY)).not.toContain("MON-3");
    expect(files.files.has(EXERCISES)).toBe(true);
    expect(report.warnings.some((w) => w.startsWith("The block MON-3 is no longer in the week"))).toBe(true);
    expect(files.calls.some((call) => /^(move|trash) /.test(call))).toBe(false);
  });

  it("keeps what a person added to a module and to the course file", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    files.files.set(MONDAY, files.files.get(MONDAY)!.replace(/^title: .*$/m, '$&\ntags:\n  - pilot') + "\n# Lens: Extra reading\nsource:: [[../../Lenses/Extra]]\n");
    files.files.set(COURSE, files.files.get(COURSE)!.replace(/(# Module: .*Monday.*\n)/, "$1# Meeting: Monday call\n"));
    const week = WEEK();
    week.days[0].theme = "The alignment problem";

    await syncOnlineCourse({ files, layout: LAYOUT, week, source: source("c1"), newId });

    const monday = files.files.get(MONDAY)!;
    expect(monday).toContain("tags:\n  - pilot");
    expect(monday).toContain('title: "Monday: The alignment problem"');
    expect(monday.trimEnd().endsWith("# Lens: Extra reading\nsource:: [[../../Lenses/Extra]]")).toBe(true);
    expect(files.files.get(COURSE)).toContain("# Module: [[../../modules/Iliad Online/Iliad Online 1 - Monday|Monday: The alignment problem]]\n# Meeting: Monday call\n# Module: [[../../modules/Iliad Online/Iliad Online 2 - Tuesday|Tuesday: Agents]]\n");
  });

  it("leaves a file a person saved while the run worked, and keeps the old week so the next run plans again", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    const read = files.read;
    let saved = false;
    files.read = async (path) => {
      const content = await read(path);
      // The person saves the lens just after the run read it.
      if (path === KICKOFF && !saved) {
        saved = true;
        files.files.set(KICKOFF, `${content}\nA person's line.\n`);
      }
      return content;
    };
    const week = WEEK();
    week.days[0].blocks[0].minutes = 20;

    const report = await syncOnlineCourse({ files, layout: LAYOUT, week, source: source("c1"), newId });

    expect(report.skipped).toEqual([KICKOFF, COURSE]);
    expect(files.files.get(KICKOFF)).toContain("A person's line.");
    expect(files.files.get(COURSE)).toContain(`week: '${weekVersion(WEEK())}'`);
    expect(files.files.get(COURSE)).not.toContain(`week: '${weekVersion(week)}'`);
  });
});

describe("exerciseOnly", () => {
  it("keeps the exercise box and the hint and solution boxes after it, and nothing after them", () => {
    const md = ['<callout title="Exercise">', "Q", "</callout>", "", '<callout title="Solution" collapse="closed">', "A", "</callout>", "", '<callout title="Definition">', "D", "</callout>", "", "Prose."].join("\n");
    expect(exerciseOnly(md)).toBe(['<callout title="Exercise">', "Q", "</callout>", "", '<callout title="Solution" collapse="closed">', "A", "</callout>"].join("\n"));
  });

  it("keeps an exercise that does not open with a box whole", () => {
    expect(exerciseOnly("**Exercise 1.** Q.\n\nMore.")).toBe("**Exercise 1.** Q.\n\nMore.");
  });
});

describe("the cases the review found", () => {
  const idOf = (content: string | undefined) => content?.match(/^id: .*$/m)?.[0];

  it("keeps each lens with its block when Leonard adds a block above it and renumbers the day", async () => {
    const files = memoryFiles({});
    const v1 = WEEK();
    await syncOnlineCourse({ files, layout: LAYOUT, week: v1, source: source("c1"), newId });
    const video = "#### Video\nsource:: [[../../../video_transcripts/Alignment intro]]\n";
    files.files.set(LECTURE, files.files.get(LECTURE)!.replace(/#### Text\ncontent::\n\\## Lecture[\s\S]*?%%\n/, video));
    const lectureId = idOf(files.files.get(LECTURE));
    const exercisesId = idOf(files.files.get(EXERCISES));

    // A new block is MON-2; the lecture becomes MON-3 and the exercises MON-4.
    const v2 = WEEK();
    const monday = v2.days[0].blocks;
    monday.splice(1, 0, block({ id: "MON-2", type: "live", title: "Warm-up" }));
    monday.forEach((b, i) => (b.id = `MON-${i + 1}`));
    for (const b of monday) b.key = "";
    for (const b of v2.days[1].blocks) b.key = "";
    expect(assignKeys(v2.days, v1)).toEqual([
      'MON-2 "Warm-up" is new: its lens is keyed MON-2.2',
      'MON-3 "Alignment intro" keeps the lens of MON-2 (MON-2 "Alignment intro" before; the same title)',
      'MON-4 "Exercises" keeps the lens of MON-3 (MON-3 "Exercises" before; the same title)',
    ]);

    await syncOnlineCourse({ files, layout: LAYOUT, week: v2, source: source("c1"), newId });

    expect(idOf(files.files.get(LECTURE))).toBe(lectureId);
    expect(files.files.get(LECTURE)).toContain(video);
    expect(idOf(files.files.get(EXERCISES))).toBe(exercisesId);
    expect(files.files.get(EXERCISES)).toContain("\\## Exercise 1.1");
    expect(files.files.get(MONDAY)).toMatch(/Kick-off[\s\S]*Warm-up[\s\S]*Alignment intro[\s\S]*Exercises/);
  });

  it("keeps lines a person put under the sync's entries in a module, and blocks between them in place", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    const monday = files.files
      .get(MONDAY)!
      .replace("Iliad Online MON-1 - Kick-off]]\n", "Iliad Online MON-1 - Kick-off]]\noptional:: true\n")
      .replace("\n# Lens: Alignment intro", "\n# Meeting: Morning call\n\n# Lens: Alignment intro");
    files.files.set(MONDAY, monday);

    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId, force: true });

    expect(files.files.get(MONDAY)).toBe(monday);
  });

  it("does not repeat the last module line of a course file without a final line break", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    files.files.set(COURSE, files.files.get(COURSE)!.trimEnd());

    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c2"), newId });

    expect(files.files.get(COURSE)!.match(/# Module: /g)).toHaveLength(2);
  });

  it("takes its own lens back when a person removed its key, and goes around a file that is not its own", async () => {
    const files = memoryFiles({ [READING]: "---\ntitle: Someone else's\n---\nText.\n" });
    const first = await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    const elsewhere = READING.replace(/\.md$/, " 2.md");
    expect(first.written).toContain(elsewhere);
    expect(files.files.get(READING)).toBe("---\ntitle: Someone else's\n---\nText.\n");
    expect(files.files.get(COURSE)).toContain("upstream_commit: 'c1'");

    const kickoffId = idOf(files.files.get(KICKOFF));
    files.files.set(KICKOFF, files.files.get(KICKOFF)!.replace(/^upstream_key: .*\n/m, ""));
    const again = await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c2"), newId });

    expect(again.skipped).toEqual([]);
    expect(idOf(files.files.get(KICKOFF))).toBe(kickoffId);
    expect(files.files.get(KICKOFF)).toContain('upstream_key: "iliad-online#MON-1"');
    expect([...files.files.keys()].filter((path) => path.includes("MON-1"))).toEqual([KICKOFF]);
  });

  it("rewrites only the course file when a new commit of the site changes none of the text", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });

    const report = await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c2"), newId });

    expect(report.written).toEqual([COURSE]);
    expect(files.files.get(KICKOFF)).toContain("upstream_commit: 'c1'");
  });

  it("keeps only a Video segment's fields, not text a person left under it", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    // The placeholder's header became a Video segment, and its text was left below.
    files.files.set(LECTURE, files.files.get(LECTURE)!.replace("#### Text\ncontent::\n\\## Lecture", "#### Video\nsource:: [[../../../video_transcripts/A]]\n\\## Lecture"));

    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId, force: true });
    const once = files.files.get(LECTURE)!;
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId, force: true });

    expect(files.files.get(LECTURE)).toBe(once);
    expect(once).toContain("#### Video\nsource:: [[../../../video_transcripts/A]]\n");
    expect(once).not.toContain("Lecture: AI Alignment Introduction");
    expect(once.match(/Post your questions/g)).toHaveLength(1);
  });

  it("writes no video address that reaches the week, in any field", async () => {
    const files = memoryFiles({});
    const week = WEEK();
    const mon = week.days[0].blocks;
    mon[0].intro = "Watch https://f.io/abc first, or [the recording](https://drive.google.com/file/d/x/view).";
    mon[0].steps.push(step({ kind: "watch", title: "Recording", link: { text: "Recording", url: "https://youtu.be/xyz" }, note: "Also https://docs.google.com/file/d/y" }));
    mon[2].steps[0].more.push({ text: "Lecture", url: "https://vimeo.com/1" });
    mon[1].video!.speakers = "George Robinson, f.io/abc";
    mon[0].title = "Kick-off https://f.io/x";
    week.days[0].theme = "The problem youtu.be/abc";
    week.days[1].blocks[0].steps[0].url = "https://drive.google.com/file/d/1/view";

    await syncOnlineCourse({ files, layout: LAYOUT, week, source: source("c1"), newId });

    for (const [path, content] of files.files) {
      for (const token of `${path}\n${content}`.split(/[\s()<>[\]"'|]+/)) expect(isVideoUrl(token), token).toBe(false);
    }
    expect(files.files.get(KICKOFF)).toContain("or the recording.");
  });

  it("gives a course file that has no id, slug or title its own, and a module without a final line break a well-formed body", async () => {
    const files = memoryFiles({ [COURSE]: "---\ndescription: x\n---\n", [MONDAY]: "---\nid: 'm'\nslug: s\ntitle: \"t\"\n---" });
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });

    expect(files.files.get(COURSE)).toMatch(/^---\ndescription: x\nid: '[^']+'\nslug: iliad-intensive-online\ntitle: "Iliad Intensive Online"\n/);
    expect(files.files.get(MONDAY)).toMatch(/^---\nid: 'm'\nslug: iliad-online-monday\ntitle: "Monday: The problem"\n---\n# Lens: Kick-off/);
  });

  it("keeps authors a person gave a lens the sync has none for", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    files.files.set(KICKOFF, files.files.get(KICKOFF)!.replace("duration_minutes: 30\n", 'duration_minutes: 30\nauthors:\n  - "Leonard Bereska"\n'));

    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId, force: true });

    expect(files.files.get(KICKOFF)).toContain('authors:\n  - "Leonard Bereska"');
  });
});

describe("video addresses", () => {
  it("knows the hosts of recordings", () => {
    for (const url of ["https://f.io/KX3e", "https://app.frame.io/x", "https://drive.google.com/file/d/1/view", "https://docs.google.com/file/d/1", "https://drive.usercontent.google.com/download?id=1", "https://www.youtube-nocookie.com/embed/x", "https://youtu.be/x", "https://player.vimeo.com/video/1", "https://www.loom.com/share/x"]) {
      expect(isVideoUrl(url)).toBe(true);
    }
    for (const url of ["https://docs.google.com/document/d/1/edit", "https://iliad-intensive.org/agency/aixi/", "https://colab.research.google.com/github/x"]) expect(isVideoUrl(url)).toBe(false);
  });

  it("knows recordings in meeting tools and file stores, under any case of scheme, and without one", () => {
    for (const url of [
      "https://us02web.zoom.us/rec/share/x",
      "https://www.dropbox.com/s/x/lecture.mp4",
      "https://onedrive.live.com/?id=1",
      "https://1drv.ms/v/s!x",
      "https://iliad-my.sharepoint.com/:v:/x",
      "https://app.box.com/s/x",
      "https://docs.google.com/a/iliad.ac/file/d/1/view",
      "HTTPS://YOUTU.BE/x",
      "f.io/abc",
      "drive.google.com/file/d/1/view",
    ]) {
      expect(isVideoUrl(url)).toBe(true);
    }
    expect(withoutVideoLinks("Watch HTTPS://F.IO/x, or f.io/abc, or [it](drive.google.com/file/d/1) now.")).toBe("Watch , or , or it now.");
  });

  it("takes them out of text and leaves other links", () => {
    expect(withoutVideoLinks("See [it](https://f.io/x) and [notes](https://iliad-intensive.org/a/) at https://youtu.be/y now.")).toBe("See it and [notes](https://iliad-intensive.org/a/) at now.");
  });
});

describe("which block is the same block (assignKeys)", () => {
  const lecture = (id: string, title: string, recording: string | null): WeekBlock => block({ id, type: "watch", title, video: recording ? { title: recording, speakers: "", minutes: null } : null });
  const monday = (blocks: WeekBlock[]): Week => ({ site: "", material: "", days: [{ code: "MON", title: "Monday", theme: "", blocks } satisfies WeekDay] });
  const v1 = () =>
    monday([
      block({ id: "MON-1", type: "live", title: "Kick-off" }),
      lecture("MON-2", "Alignment intro", "AI Alignment Introduction"),
      lecture("MON-3", "Alignment in practice", "Alignment in Practice"),
      block({ id: "MON-4", type: "live", title: "Questions" }),
    ]);
  /** The week after `edit`, numbered again and without keys, as the copy script reads it. */
  const v2 = (edit: (blocks: WeekBlock[]) => void): Week => {
    const week = v1();
    edit(week.days[0].blocks);
    week.days[0].blocks.forEach((b, i) => {
      b.id = `MON-${i + 1}`;
      b.key = "";
    });
    return week;
  };
  const keys = (week: Week) => week.days[0].blocks.map((b) => b.key);

  it("follows a lecture that was renamed in the same edit that removed the block above it, by its recording", () => {
    const week = v2((blocks) => {
      blocks.splice(1, 1);
      blocks[1].title = "Alignment in practice (post-training)";
    });
    const lines = assignKeys(week.days, v1());
    expect(keys(week)).toEqual(["MON-1", "MON-3", "MON-4"]);
    expect(lines).toEqual([
      'MON-2 "Alignment in practice (post-training)" keeps the lens of MON-3 (MON-3 "Alignment in practice" before; the same recording)',
      'MON-3 "Questions" keeps the lens of MON-4 (MON-4 "Questions" before; the same title)',
      'MON-2 "Alignment intro" (MON-2 before) is no longer in the week: its lens leaves its module',
    ]);
  });

  it("follows a block by a title much like its own when there is no recording", () => {
    const week = v2((blocks) => {
      blocks.splice(1, 1);
      blocks[1].video = null;
      blocks[1].title = "Alignment in practice, part 2";
    });
    const old = v1();
    old.days[0].blocks[2].video = null;
    assignKeys(week.days, old);
    expect(keys(week)).toEqual(["MON-1", "MON-3", "MON-4"]);
  });

  it("gives a block inserted above a renamed one a new key, not the renamed one's lens", () => {
    const week = v2((blocks) => {
      blocks.splice(1, 0, lecture("", "Interpretability intro", "Interpretability"));
      blocks[2].title = "Alignment intro (2026)";
    });
    const lines = assignKeys(week.days, v1());
    expect(keys(week)).toEqual(["MON-1", "MON-2.2", "MON-2", "MON-3", "MON-4"]);
    expect(lines[0]).toBe('MON-2 "Interpretability intro" is new: its lens is keyed MON-2.2');
  });

  it("keeps a block's lens with it when one of the same title is added above it", () => {
    const week = v2((blocks) => blocks.splice(1, 0, block({ id: "", type: "live", title: "Questions" })));
    assignKeys(week.days, v1());
    expect(keys(week)).toEqual(["MON-1", "MON-2.2", "MON-2", "MON-3", "MON-4"]);
  });

  it("takes a block renamed in its place, with nothing else alike, as the same block", () => {
    const week = v2((blocks) => (blocks[3].title = "Q&A"));
    const lines = assignKeys(week.days, v1());
    expect(keys(week)).toEqual(["MON-1", "MON-2", "MON-3", "MON-4"]);
    expect(lines).toEqual(['MON-4 "Q&A" keeps the lens of MON-4 (MON-4 "Questions" before; renamed in its place)']);
  });

  it("follows a block that changed kind: a lecture that became study time", () => {
    const week = v2((blocks) => {
      blocks[2].type = "study";
      blocks[2].video = null;
    });
    expect(assignKeys(week.days, v1())).toEqual([]);
    expect(keys(week)).toEqual(["MON-1", "MON-2", "MON-3", "MON-4"]);
  });

  it("does not hand a lens to a block on another day because of a title several blocks share", () => {
    const day = (code: string, blocks: WeekBlock[]): WeekDay => ({ code, title: code, theme: "", blocks });
    const end = (id: string) => block({ id, type: "live", title: "End of day" });
    const before: Week = { site: "", material: "", days: [day("MON", [block({ id: "MON-1", type: "live", title: "A" }), end("MON-2")]), day("TUE", [block({ id: "TUE-1", type: "live", title: "B" }), end("TUE-2")]), day("THU", [block({ id: "THU-1", type: "live", title: "D" })])] };
    const after: Week = { site: "", material: "", days: [day("MON", [block({ id: "MON-1", type: "live", title: "A" }), end("MON-2")]), day("TUE", [block({ id: "TUE-1", type: "live", title: "B" })]), day("THU", [block({ id: "THU-1", type: "live", title: "D" }), end("THU-2")])] };
    for (const b of after.days.flatMap((d) => d.blocks)) b.key = "";

    const lines = assignKeys(after.days, before);

    expect(after.days[2].blocks[1].key).toBe("THU-2");
    expect(lines).toContain('THU-2 "End of day" is new: its lens is keyed THU-2');
    expect(lines).toContain('TUE-2 "End of day" (TUE-2 before) is no longer in the week: its lens leaves its module');
  });

  it("gives a new key, rather than guess, when two blocks left a place and one unlike either came", () => {
    const week = v2((blocks) => blocks.splice(1, 2, lecture("", "Something else", null)));
    const lines = assignKeys(week.days, v1());
    expect(keys(week)).toEqual(["MON-1", "MON-2.2", "MON-4"]);
    expect(lines.filter((line) => line.includes("no longer in the week"))).toHaveLength(2);
  });
});

describe("the cases the blind reviews found", () => {
  const changedWeek = () => {
    const week = WEEK();
    week.days[0].blocks[0].minutes = 25;
    return week;
  };

  it("works on, and keeps, a pending suggestion that adds a frontmatter field", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    const suggested = files.files.get(LECTURE)!.replace(/^title: .*\n/m, '$&{++{"author":"ai:x"}@@tldr: "Short."\n++}');
    files.files.set(LECTURE, suggested);

    const report = await syncOnlineCourse({ files, layout: LAYOUT, week: changedWeek(), source: source("c1"), newId });

    expect(report.written).toContain(KICKOFF);
    expect(files.files.get(LECTURE)).toBe(suggested);
    expect(report.warnings.some((w) => w.includes("are gone"))).toBe(false);
  });

  it("stops, naming the file, at a lens of its own whose frontmatter is broken, and goes around another's", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    files.files.set(KICKOFF, files.files.get(KICKOFF)!.replace(/^title: .*$/m, "title: [unclosed"));
    files.calls.length = 0;

    await expect(syncOnlineCourse({ files, layout: LAYOUT, week: changedWeek(), source: source("c1"), newId })).rejects.toThrow(KICKOFF);
    expect(files.calls.filter((call) => call.startsWith("write"))).toEqual([]);

    const other = memoryFiles({ [READING]: "---\ntitle: [unclosed\n---\nText.\n" });
    const report = await syncOnlineCourse({ files: other, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    expect(report.written).toContain(READING.replace(/\.md$/, " 2.md"));
  });

  it("keeps a person's own entry for one of its lenses, on another day or twice on one, and drops its own entry of a block that moved", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    const review = "# Lens: Review the lecture\nsource:: [[../../Lenses/Iliad Online/1 Monday/Iliad Online MON-2 - Alignment intro]]\noptional:: true\n";
    const again = "# Lens: Kick-off, once more\nsource:: [[../../Lenses/Iliad Online/1 Monday/Iliad Online MON-1 - Kick-off]]\n";
    files.files.set(TUESDAY, `${files.files.get(TUESDAY)}\n${review}`);
    files.files.set(MONDAY, `${files.files.get(MONDAY)}\n${again}`);

    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId, force: true });
    expect(files.files.get(TUESDAY)).toContain(review);
    expect(files.files.get(MONDAY)).toContain(again);

    // The exercises move to Tuesday.
    const week = WEEK();
    week.days[1].blocks.push(week.days[0].blocks.pop()!);
    await syncOnlineCourse({ files, layout: LAYOUT, week, source: source("c1"), newId });
    expect(files.files.get(MONDAY)).not.toContain("MON-3 - Exercises");
    expect(files.files.get(MONDAY)).toContain(again);
    expect(files.files.get(TUESDAY)).toContain(review);
    expect(files.files.get(TUESDAY)).toContain("# Lens: Exercises\nsource:: [[../../Lenses/Iliad Online/1 Monday/Iliad Online MON-3 - Exercises]]");
  });

  it("keeps a Video segment whole: a note between its fields, and a field that runs on to another line", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    const video = "#### Video\nsource:: [[../../../video_transcripts/A]]\n%% cut agreed with Aron %%\nfrom:: 1:00\nto:: 2:00\nskip::\n0:30-0:40\n";
    files.files.set(LECTURE, files.files.get(LECTURE)!.replace("#### Text\ncontent::\n\\## Lecture", `${video}\\## Lecture`));

    await syncOnlineCourse({ files, layout: LAYOUT, week: changedWeek(), source: source("c1"), newId });
    const once = files.files.get(LECTURE)!;
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId, force: true });

    expect(once).toContain(video);
    expect(once).not.toContain("will be here before the session starts");
    expect(files.files.get(LECTURE)).toBe(once);
  });

  it("stops, rather than make a second course, when the course file was moved", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    files.files.set("Lens Edu/courses/iliad-intensive-online.md", files.files.get(COURSE)!);
    files.files.delete(COURSE);
    files.calls.length = 0;

    await expect(syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c2"), newId })).rejects.toThrow(/does not exist, but the course does/);
    expect(files.calls.filter((call) => call.startsWith("write"))).toEqual([]);
  });

  it("goes around every file that stands where a new lens would go, and finishes the run", async () => {
    const theirs = "---\ntitle: Someone else's\n---\nText.\n";
    const files = memoryFiles({ [READING]: theirs, [READING.replace(/\.md$/, " 2.md")]: theirs });

    const report = await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });

    expect(report.written).toContain(READING.replace(/\.md$/, " 3.md"));
    expect(report.skipped).toEqual([]);
    expect(files.files.get(COURSE)).toContain("upstream_commit: 'c1'");
  });

  it("leaves out of a section a box the site lists apart, which the lens links to instead", () => {
    const md = ["Text.", "", '<callout title="Definition" tone="blue">', "", "**Definition 3.1 (LLC).** Let w.", "", "</callout>", "", "More text.", "", '<callout title="Definition" tone="blue">', "**Definition 3.10.** Other.", "</callout>"].join("\n");
    expect(withoutPieces(md, ["Definition 3.1"])).toBe(["Text.", "", "More text.", "", '<callout title="Definition" tone="blue">', "**Definition 3.10.** Other.", "</callout>"].join("\n"));
  });

  it("warns that suggestions are gone only when they are, and keeps them in what it keeps", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    files.files.set(MONDAY, `${files.files.get(MONDAY)}\n# Meeting: Monday call{++ at 3pm++}\n`);
    const week = WEEK();
    week.days[0].theme = "The alignment problem";

    const report = await syncOnlineCourse({ files, layout: LAYOUT, week, source: source("c1"), newId });

    expect(files.files.get(MONDAY)).toContain("# Meeting: Monday call{++ at 3pm++}");
    expect(files.files.get(MONDAY)).toContain('title: "Monday: The alignment problem"');
    expect(report.warnings.some((w) => w.includes("are gone"))).toBe(false);
  });

  it("keeps a lecture split in parts, with a question between them, and a part that plays on from the one before", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    const parts = "#### Video\nsource:: [[../../../video_transcripts/A]]\nfrom:: 0:00\nto:: 20:00\n\n#### Question\ncontent:: What is the main claim?\n\n#### Video\nfrom:: 20:00\nto:: 45:00\n";
    files.files.set(LECTURE, files.files.get(LECTURE)!.replace(/#### Text\ncontent::\n\\## Lecture[\s\S]*?%%\n/, parts));

    await syncOnlineCourse({ files, layout: LAYOUT, week: changedWeek(), source: source("c1"), newId });
    const once = files.files.get(LECTURE)!;
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId, force: true });

    expect(once).toContain(parts);
    expect(once).not.toContain("will be here before the session starts");
    expect(files.files.get(LECTURE)).toBe(once);
  });

  it("keeps a person's entry of another day's lens under that lens's own title", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    const review = "# Lens: Alignment intro\nsource:: [[../../Lenses/Iliad Online/1 Monday/Iliad Online MON-2 - Alignment intro]]\noptional:: true\n";
    files.files.set(TUESDAY, `${files.files.get(TUESDAY)}\n${review}`);

    await syncOnlineCourse({ files, layout: LAYOUT, week: changedWeek(), source: source("c1"), newId });

    expect(files.files.get(TUESDAY)).toContain(review);
    expect(files.files.get(MONDAY)).toContain("# Lens: Alignment intro\nsource:: [[../../Lenses/Iliad Online/1 Monday/Iliad Online MON-2 - Alignment intro]]");
  });

  it("puts a day's line on a line of its own after a person's line that has no line break", async () => {
    const files = memoryFiles({});
    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c1"), newId });
    const course = files.files.get(COURSE)!;
    files.files.set(COURSE, course.replace(/# Module: [^\n]*Tuesday[^\n]*\n/, "").replace(/(# Module: [^\n]*Monday[^\n]*)\n/, "$1\noptional:: true"));

    await syncOnlineCourse({ files, layout: LAYOUT, week: WEEK(), source: source("c2"), newId });

    expect(files.files.get(COURSE)).toContain("optional:: true\n# Module: [[../../modules/Iliad Online/Iliad Online 2 - Tuesday|Tuesday: Agents]]\n");
  });

  it("refuses a week that gives two blocks one key", async () => {
    const files = memoryFiles({});
    const week = WEEK();
    week.days[1].blocks[0].key = "MON-1";

    await expect(syncOnlineCourse({ files, layout: LAYOUT, week, source: source("c1"), newId })).rejects.toThrow(/two blocks one key/);
    expect(files.files.size).toBe(0);
  });
});
