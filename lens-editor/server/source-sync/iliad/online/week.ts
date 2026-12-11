/**
 * The week of the Iliad Intensive Online (14 to 18 Dec 2026), as Leonard
 * Bereska planned it on https://intensive-online.pages.dev: five days, each a
 * list of blocks (a live call, a lecture to watch, exercises, ...), and in
 * each block the sections and exercises of iliad-intensive.org it uses.
 *
 * `week.json` is a copy of that plan, made by
 * `npx tsx scripts/iliad-online-week.ts`. It holds only what learners see:
 * Leonard's site also carries planning notes (who hosts, what is still to be
 * decided, the state of each recording) and links to the recordings, and
 * none of that is copied. A video's address in particular never goes into
 * Lens Edu, which is mirrored to a public repository: the lectures are
 * licensed to Lens for course participants only.
 *
 * Change the week by running the script again and reviewing the diff of
 * `week.json`; a run of the sync then brings the course to it.
 */

import { createHash } from "node:crypto";
import weekJson from "./week.json";

export interface WeekLink {
  text: string;
  url: string;
}

export interface WeekStep {
  /** What the learner does, as the site labels it, in lower case: "read", "exercise", "discuss", "write". */
  kind: string;
  /** The step's name ("Exercise 2.1 (Parametrising the space of constants)") or what to do ("Introductions: who you are, ..."). */
  title: string;
  /** A step that is a link: a form, a notebook. */
  link: WeekLink | null;
  minutes: number | null;
  /** A short instruction under the step: "Skim.", "Pick one prompt." */
  note: string | null;
  /** The section or exercise of iliad-intensive.org the step shows: "<worksheet slug>#<anchor>". */
  material: string | null;
  /** That section's address on iliad-intensive.org. */
  url: string | null;
  /** Further exercises of a section, which the step links to instead of showing. */
  more: WeekLink[];
  /** Set when an exercise has no written solution: what to do instead. */
  noSolution: string | null;
}

/** A recorded lecture, by its title. Never its address. */
export interface WeekRecording {
  title: string;
  /** "Pierre Peigné, David Zeidler" */
  speakers: string;
  minutes: number | null;
}

export type BlockType = "live" | "watch" | "group" | "study";

export interface WeekBlock {
  /** Leonard's id: the day and the block's place in it ("MON-7"). It changes when a block is added above. */
  id: string;
  /**
   * The block's lasting name, which its lens is keyed on: its id when it was
   * first copied. The copy script carries it over to the same block when
   * Leonard renumbers or renames (assignKeys says how it tells).
   */
  key: string;
  type: BlockType;
  title: string;
  minutes: number;
  /** What the block is about, for the learner. */
  intro: string | null;
  /** Where questions go: "#online-questions, post Alignment". */
  questions: string | null;
  /** The lecture a watch block plays. No address: see the top of this file. */
  video: WeekRecording | null;
  /** Other recordings on the topic; for a study block with no lecture of its own, what to watch. */
  furtherWatching: WeekRecording[];
  steps: WeekStep[];
  /** Steps under "If you have time". */
  extra: WeekStep[];
}

export interface WeekDay {
  /** "MON" */
  code: string;
  /** "Monday 14 December" */
  title: string;
  /** "The problem" */
  theme: string;
  blocks: WeekBlock[];
}

export interface Week {
  /** Where the plan was read. */
  site: string;
  /** The commit of iliad-intensive.org the plan's sections and exercises were picked from. */
  material: string;
  days: WeekDay[];
}

export const WEEK: Week = weekJson as Week;

/** A short hash of a week, recorded in the course file so that a run knows when the week changed. */
export function weekVersion(week: Week): string {
  return createHash("sha256").update(JSON.stringify(week)).digest("hex").slice(0, 12);
}

/** Hosts of video sites and of file stores a recording may sit in, as a regex alternation (lower case, dots escaped). */
const VIDEO_HOSTS = [
  "f\\.io",
  "frame\\.io",
  "youtube\\.com",
  "youtube-nocookie\\.com",
  "youtu\\.be",
  "vimeo\\.com",
  "loom\\.com",
  "wistia\\.com",
  "wistia\\.net",
  "vidyard\\.com",
  "zoom\\.us",
  "dropbox\\.com",
  "dropboxusercontent\\.com",
  "box\\.com",
  "onedrive\\.live\\.com",
  "1drv\\.ms",
  "sharepoint\\.com",
  "drive\\.google\\.com",
  "drive\\.usercontent\\.google\\.com",
].join("|");
const VIDEO_HOST = new RegExp(`(^|\\.)(${VIDEO_HOSTS})$`);

/**
 * Whether an address is a video's or a recording's: a video site, a meeting
 * recording, or a file on Google Drive or another file store. With or without
 * its scheme. No such address may reach Lens Edu (see the top of this file).
 */
export function isVideoUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(url) ? url : `https://${url}`);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  if (VIDEO_HOST.test(host)) return true;
  // Google Docs' old file links, also under a domain: docs.google.com/file/d/…, /uc?id=…, /a/<domain>/file/d/…
  return host === "docs.google.com" && /^(\/a\/[^/]+)?\/(file|uc)(\/|$)/i.test(parsed.pathname);
}

/** A bare address of a video host in running text, with or without its scheme: "f.io/abc", "HTTPS://youtu.be/x". */
const BARE_VIDEO_ADDRESS = new RegExp(`\\b(?:[a-z][a-z\\d+.-]*:\\/\\/)?(?:[\\w-]+\\.)*(?:${VIDEO_HOSTS}|docs\\.google\\.com\\/(?:a\\/[^/\\s]+\\/)?(?:file|uc)\\b)[^\\s<>"'\`)\\]]*`, "gi");

/** `text` with every link to a video made plain text and every bare video address taken out. */
export function withoutVideoLinks(text: string): string {
  return text
    .replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, (whole: string, label: string, url: string) => (isVideoUrl(url) ? label : whole))
    .replace(/\b[a-z][a-z\d+.-]*:\/\/[^\s<>"'`)\]]+/gi, (url) => {
      const [, core, end] = url.match(/^(.*?)([.,;:!?]*)$/)!;
      return isVideoUrl(core) ? end : url;
    })
    // What a sentence puts after an address (a comma, a full stop) stays.
    .replace(BARE_VIDEO_ADDRESS, (url) => url.match(/[.,;:!?]*$/)![0])
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/**
 * Give each block its lasting key (WeekBlock.key), which its lens is keyed
 * on: the key of the same block in the week as last copied, else a new one
 * (its id, or `<id>.<n>` when that key was another block's). Leonard's ids
 * count the blocks of a day, so a block added above another renumbers it;
 * without this, its lens, and learners' progress and the recording a person
 * added to it, would go to another block.
 *
 * Which block is the same is decided by evidence: the same title (on
 * another day only when no other block of either week has that title, since
 * "Questions" or "End of day" recur), the same recording, the same sections,
 * or, for a block of the same kind on the same day, a title much like it. A
 * block may change kind (a lecture whose recording is not ready becomes
 * study time). The strongest pairs go first; the kind, the day and the place
 * in the day only choose between equals. A block with no such evidence is
 * the same only when it was renamed in its place: the one block of its kind
 * left between the same two matched neighbours, before and after. Anything
 * else gets a new key rather than another block's lens.
 *
 * Sets `key` on every block of `days` (a block that has one keeps it) and
 * returns, a line each, every block that is new, takes the lens of a block
 * of another id or title, or left the week.
 */
export function assignKeys(days: WeekDay[], previous: Week | null): string[] {
  type Old = WeekBlock & { day: string; at: number };
  type Fresh = { block: WeekBlock; day: string; at: number };
  const old: Old[] = (previous?.days ?? []).flatMap((day) => day.blocks.map((block, at) => ({ ...block, key: block.key || block.id, day: day.code, at })));
  const fresh: Fresh[] = days.flatMap((day) => day.blocks.map((block, at) => ({ block, day: day.code, at })));
  const norm = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const words = (text: string) => new Set(norm(text).split(" ").filter((word) => word.length > 1));
  /** How alike two titles are, 0 to 1: the share of words they have in common, or 0.75 when one's words are all in the other. */
  const likeness = (a: string, b: string) => {
    const x = words(a);
    const y = words(b);
    if (!x.size || !y.size) return 0;
    const both = [...x].filter((word) => y.has(word)).length;
    const within = both === Math.min(x.size, y.size) && Math.min(x.size, y.size) >= 2;
    return Math.max(both / new Set([...x, ...y]).size, within ? 0.75 : 0);
  };
  const materials = (block: WeekBlock) => [...block.steps, ...block.extra].flatMap((step) => (step.material ? [step.material] : [])).sort().join(" ");
  const titles = (blocks: { title: string }[]) => blocks.reduce((n, b) => n.set(norm(b.title), (n.get(norm(b.title)) ?? 0) + 1), new Map<string, number>());
  const oldTitles = titles(old);
  const freshTitles = titles(fresh.map((f) => f.block));
  /** A title only one block has, in the old week and in the new: it names the block wherever it goes. */
  const unique = (title: string) => oldTitles.get(norm(title)) === 1 && freshTitles.get(norm(title)) === 1;

  const match = new Map<Fresh, { old: Old; why: string }>();
  const taken = new Set<Old>();
  for (const f of fresh) {
    if (!f.block.key) continue;
    const o = old.find((o) => o.key === f.block.key);
    if (o) {
      match.set(f, { old: o, why: "its key" });
      taken.add(o);
    }
  }

  // Pairs with evidence, strongest first.
  const pairs: { f: Fresh; o: Old; score: number; why: string }[] = [];
  for (const f of fresh) {
    if (f.block.key) continue;
    for (const o of old) {
      if (taken.has(o)) continue;
      const sameDay = o.day === f.day;
      const sameKind = o.type === f.block.type;
      const title = norm(o.title) === norm(f.block.title) && (sameDay || unique(o.title));
      const video = !!o.video && !!f.block.video && norm(o.video.title) === norm(f.block.video.title);
      const sections = materials(f.block) !== "" && materials(o) === materials(f.block);
      const alike = sameDay && sameKind ? likeness(o.title, f.block.title) : 0;
      if (!title && !video && !sections && alike < 0.5) continue;
      const why = title ? "the same title" : video ? "the same recording" : sections ? "the same sections" : "a title like it";
      const score = (title ? 100 : 0) + (video ? 80 : 0) + (sections ? 60 : 0) + 40 * alike + (sameKind ? 20 : 0) + (sameDay ? 10 + 5 / (1 + Math.abs(o.at - f.at)) : 0) + (o.id === f.block.id ? 1 : 0);
      pairs.push({ f, o, score, why });
    }
  }
  pairs.sort((a, b) => b.score - a.score);
  for (const { f, o, why } of pairs) {
    if (match.has(f) || taken.has(o)) continue;
    match.set(f, { old: o, why });
    taken.add(o);
  }

  // Renamed in place: the one block left between the same two matched neighbours.
  for (const day of days) {
    const row = fresh.filter((f) => f.day === day.code);
    const oldRow = old.filter((o) => o.day === day.code);
    let i = 0;
    while (i < row.length) {
      if (match.has(row[i]) || row[i].block.key) {
        i++;
        continue;
      }
      let j = i;
      while (j < row.length && !match.has(row[j]) && !row[j].block.key) j++;
      const before = i > 0 ? match.get(row[i - 1])?.old : undefined;
      const after = j < row.length ? match.get(row[j])?.old : undefined;
      const from = i === 0 ? -1 : before?.day === day.code ? before.at : null;
      const to = j === row.length ? oldRow.length : after?.day === day.code ? after.at : null;
      if (j - i === 1 && from !== null && to !== null && from < to) {
        const left = oldRow.filter((o) => o.at > from && o.at < to && !taken.has(o));
        if (left.length === 1 && left[0].type === row[i].block.type) {
          match.set(row[i], { old: left[0], why: "renamed in its place" });
          taken.add(left[0]);
        }
      }
      i = j;
    }
  }

  const keys = new Set([...old.map((o) => o.key), ...fresh.flatMap((f) => (f.block.key ? [f.block.key] : []))]);
  const lines: string[] = [];
  for (const f of fresh) {
    const found = match.get(f);
    if (found) {
      f.block.key = found.old.key;
      const o = found.old;
      if (o.id !== f.block.id || norm(o.title) !== norm(f.block.title)) {
        lines.push(`${f.block.id} "${f.block.title}" keeps the lens of ${o.key} (${o.id} "${o.title}" before; ${found.why})`);
      }
      continue;
    }
    if (f.block.key) continue;
    let key = f.block.id;
    for (let n = 2; keys.has(key); n++) key = `${f.block.id}.${n}`;
    f.block.key = key;
    keys.add(key);
    if (previous) lines.push(`${f.block.id} "${f.block.title}" is new: its lens is keyed ${key}`);
  }
  for (const o of old) {
    if (!taken.has(o)) lines.push(`${o.key} "${o.title}" (${o.id} before) is no longer in the week: its lens leaves its module`);
  }
  return lines;
}
