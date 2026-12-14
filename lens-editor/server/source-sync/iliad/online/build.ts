/**
 * The Iliad Intensive Online course, built from Leonard's week (week.ts) and
 * the text of iliad-intensive.org (the converter the full Iliad sync uses).
 *
 * What it makes, in the course file's Relay folder:
 *
 *   courses/in-development/iliad-intensive-online.md   the course: one `# Module:` per day
 *   modules/Iliad Online/Iliad Online 1 - Monday.md    a day: one `# Lens:` per block, in the day's order
 *   Lenses/Iliad Online/1 Monday/Iliad Online MON-7 - RL exercises.md
 *                                                      a block: what to do, and the sections and
 *                                                      exercises of iliad-intensive.org it uses
 *
 * A block's lens is keyed on the block's lasting key (`upstream_key:
 * iliad-online#MON-7`, see WeekBlock.key): it keeps its id, and so learners'
 * progress, through any change to the block. Its file keeps the name it was
 * made with. Days are named by their code (MON is Monday), never by the
 * title on Leonard's site, so their files stay where they are.
 *
 * What a person may add, and the sync keeps:
 *   - in a lens, every segment that is not a Text segment (the sync writes
 *     only Text segments): a `#### Video` (the recordings are imported by
 *     hand, as private videos, since the lectures are for course participants
 *     only), a `#### Question` between two parts of a lecture, a `#### Chat`.
 *     They stay whole, in their order, under the introduction. Until a lens
 *     has a Video segment, a lecture's lens says the recording is coming, in
 *     a Text segment of its own that the Video segment replaces;
 *   - frontmatter fields the sync does not write (`tldr`, `summary_for_tutor`,
 *     `tags`), and `authors` or `source_url` on a lens the sync has none for;
 *   - in a module or the course file: lines under the sync's own entries
 *     (`optional:: true`, a note) and every block it did not write (a
 *     `# Meeting:`, an extra `# Lens:`), each after the entry it followed.
 *
 * It never moves, trashes or deletes a file. A lens whose block left the week
 * is taken out of its module, and the run says so.
 *
 * Nothing from the week that is a video's address is written (week.ts,
 * withoutVideoLinks): the copy script leaves them out, and this file takes
 * out any that got through.
 */

import { randomUUID } from "node:crypto";
import { yamlQuote } from "../../../yaml";
import { SYNC_MARKER_KEY } from "../../../../shared/source-sync";
import { inert, linkTo, plainTitle, safeName } from "../layout";
import { blockFile, field, lensEntry, moduleLine, parseBlocks, setFrontmatter, splitFrontmatter, withoutSuggestions, type Block, type MarkdownFile } from "../module-file";
import type { Atom, CourseFiles, Worksheet } from "../types";
import { isVideoUrl, withoutVideoLinks, type Week, type WeekBlock, type WeekDay, type WeekLink, type WeekStep } from "./week";

/** The `synced_from.source` of every file this sync writes. */
export const ONLINE_SOURCE = "iliad-online";

/**
 * The version of the rules by which the course is laid out, recorded in the
 * course file (`sync_rules`). Increase it with a change that must reach the
 * course before Iliad or the week next changes.
 */
export const ONLINE_RULES = "1";

export const ONLINE_COURSE = "Lens Edu/courses/in-development/iliad-intensive-online.md";

const DAY_NAMES: Record<string, string> = { MON: "Monday", TUE: "Tuesday", WED: "Wednesday", THU: "Thursday", FRI: "Friday", SAT: "Saturday", SUN: "Sunday" };
const dayName = (day: WeekDay): string => DAY_NAMES[day.code.toUpperCase()] ?? day.code;

export interface OnlineLayout {
  course: string;
  moduleDir: string;
  /** The module file of a day; `n` counts from 1. */
  modulePath(day: WeekDay, n: number): string;
  /** The folder of a day's lenses. */
  lensDir(day: WeekDay, n: number): string;
}

export function onlineLayout(course: string): OnlineLayout {
  const folder = course.slice(0, course.indexOf("/"));
  const moduleDir = `${folder}/modules/Iliad Online`;
  return {
    course,
    moduleDir,
    modulePath: (day, n) => `${moduleDir}/${safeName(`Iliad Online ${n} - ${dayName(day)}`)}.md`,
    lensDir: (day, n) => `${folder}/Lenses/Iliad Online/${safeName(`${n} ${dayName(day)}`)}`,
  };
}

/**
 * Lens modules a block points to by name only on Leonard's site, by block
 * key. The block's "read" step gets a card that opens the module.
 */
export const LENS_MODULES: Record<string, { module: string; heading: string; text: string }> = {
  "FRI-6": {
    module: "Lens Edu/modules/C-Acc L1 M5 AI Safety ecosystem.md",
    heading: "The AI safety ecosystem",
    text: "Work through sections 5.1 to 5.5 of this Lens module. It maps the organisations of the field, how to tell what an organisation actually does, where the money goes, the events and norms of the community, and how to stay informed.",
  },
};

export const lensKeyOf = (block: WeekBlock): string => `${ONLINE_SOURCE}#${block.key}`;

// ------------------------------------------------------------------ state

/** A file as the run read it. */
export interface ReadFile {
  path: string;
  content: string;
}

export interface OnlineState {
  course: ReadFile | null;
  /** Each day's module file, by path, when it exists. */
  modules: Map<string, ReadFile>;
  /** Lens files the sync wrote, by `upstream_key`. */
  lenses: Map<string, ReadFile>;
  /** Other files that stand where a block's new lens would go, by path. */
  others: Map<string, ReadFile>;
}

/** A file's frontmatter values as Lens shows them, without pending suggestions; null when the frontmatter is not valid YAML. */
export function valuesOf(content: string): Record<string, unknown> | null {
  try {
    return splitFrontmatter(withoutSuggestions(content)).data;
  } catch {
    return null;
  }
}

/**
 * A file split to be rewritten: as it is, so that pending suggestions in what
 * the sync keeps stay; as Lens shows it when a suggestion breaks the
 * frontmatter (one that adds a field, say). Null when neither is valid YAML.
 */
export function partsOf(content: string): MarkdownFile | null {
  try {
    return splitFrontmatter(content);
  } catch {
    try {
      return splitFrontmatter(withoutSuggestions(content));
    } catch {
      return null;
    }
  }
}

/** The error that stops a run at a file of the course whose frontmatter is not valid YAML. */
function invalidYaml(path: string, content: string, why: string): Error {
  let problem = "";
  try {
    splitFrontmatter(withoutSuggestions(content));
  } catch (err) {
    problem = ` (${(err as Error).message.split("\n")[0]})`;
  }
  return new Error(`"${path}" has frontmatter that is not valid YAML${problem}. ${why} The sync stopped and changed nothing. To do: open the file and correct the lines between the two ---.`);
}

const syncSource = (content: string): string | null => {
  const marker = valuesOf(content)?.[SYNC_MARKER_KEY];
  return marker && typeof marker === "object" && typeof (marker as Record<string, unknown>).source === "string" ? ((marker as Record<string, unknown>).source as string) : null;
};

/**
 * The course as it is: the course file, the module of each day and every
 * module of the sync's folder the course file lists, and every lens file one
 * of those modules lists or that stands where a block's lens would be made.
 */
export async function readOnlineState(files: CourseFiles, layout: OnlineLayout, week: Week): Promise<OnlineState> {
  const read = async (path: string): Promise<ReadFile | null> => {
    const content = await files.read(path);
    return content === null ? null : { path, content };
  };
  const state: OnlineState = { course: await read(layout.course), modules: new Map(), lenses: new Map(), others: new Map() };
  const modulePaths = new Set(week.days.map((day, i) => layout.modulePath(day, i + 1)));
  if (state.course) {
    const course = partsOf(state.course.content);
    if (!course || !valuesOf(state.course.content)) throw invalidYaml(layout.course, state.course.content, "Without it the sync cannot tell which run it last finished.");
    for (const block of parseBlocks(course.body)) {
      const path = blockFile(block, layout.course);
      if (path?.startsWith(`${layout.moduleDir}/`)) modulePaths.add(path);
    }
  }
  const listed: string[] = [];
  for (const path of modulePaths) {
    const module = await read(path);
    if (!module) continue;
    const parts = partsOf(module.content);
    if (!parts || !valuesOf(module.content)) throw invalidYaml(path, module.content, "Without it the sync would give the day's module a new id and lose the lenses it lists.");
    state.modules.set(path, module);
    for (const block of parseBlocks(parts.body)) {
      const lens = blockFile(block, path);
      if (lens) listed.push(lens);
    }
  }
  const fresh = week.days.flatMap((day, i) => day.blocks.map((block) => newLensPath(layout, day, i + 1, block)));
  /** Note a lens file: the sync's, by its key, or another file that stands where a lens would go. */
  const note = (path: string, lens: ReadFile, standsInTheWay: boolean): void => {
    const values = valuesOf(lens.content);
    if (!values && lens.content.includes(`${ONLINE_SOURCE}#`)) {
      throw invalidYaml(path, lens.content, "It looks like a lens of the sync's, and without it the sync would make a new lens for its block, with a new id, and learners would lose their progress on it.");
    }
    const key = values ? field(values, "upstream_key") : null;
    if (key?.startsWith(`${ONLINE_SOURCE}#`) && !state.lenses.has(key)) state.lenses.set(key, lens);
    else if (standsInTheWay) state.others.set(path, lens);
  };
  for (const path of new Set([...listed, ...fresh])) {
    const lens = await read(path);
    if (lens) note(path, lens, fresh.includes(path));
  }
  // A new lens whose path is taken goes to "<path> 2.md", or 3, ...: read those too, up to the first that is free.
  for (const path of fresh) {
    if (!state.others.has(path)) continue;
    for (let n = 2; ; n++) {
      const next = path.replace(/\.md$/, ` ${n}.md`);
      const lens = await read(next);
      if (!lens) break;
      note(next, lens, true);
    }
  }
  return state;
}

const newLensPath = (layout: OnlineLayout, day: WeekDay, n: number, block: WeekBlock): string =>
  `${layout.lensDir(day, n)}/${safeName(`Iliad Online ${block.key} - ${withoutVideoLinks(block.title)}`)}.md`;

// --------------------------------------------------------------- building

/** A worksheet of iliad-intensive.org, converted. */
export interface Sheet {
  worksheet: Worksheet;
  atoms: Atom[];
}

export interface BuildInput {
  week: Week;
  /** The worksheets the week uses, by slug. */
  sheets: ReadonlyMap<string, Sheet>;
  /** The commit of iliad-intensive.org the sheets were read at. */
  commit: string;
  /** The week's version (weekVersion). */
  version: string;
  layout: OnlineLayout;
  state: OnlineState;
  newId?: () => string;
}

/** One file to write: its new content, and what it held when the run read it (null: it did not exist). */
export interface FileWrite {
  path: string;
  content: string;
  expects: string | null;
}

export interface OnlineBuild {
  /** Every file that changes, lenses first, then modules, the course file last. */
  writes: FileWrite[];
  warnings: string[];
}

const suggestionsGone = (path: string): string =>
  `Pending suggestions or comments in "${path}" are gone: the sync rewrote the part of the file they were in. To do: if one is still wanted, make it again; the file's history in the Lens Editor has it.`;

/** How many pending suggestions and comments a text holds (CriticMarkup openers). */
const marks = (text: string): number => (text.match(/\{(\+\+|--|~~|>>|==)/g) ?? []).length;

const norm = (title: string): string => title.trim().replace(/\s+/g, " ").toLowerCase();

export function buildOnlineCourse({ week, sheets, commit, version, layout, state, newId = randomUUID }: BuildInput): OnlineBuild {
  const keys = week.days.flatMap((day) => day.blocks.map((block) => block.key));
  const twice = keys.filter((key, i) => !key || keys.indexOf(key) !== i);
  if (twice.length) throw new Error(`week.json gives two blocks one key, or a block none (${[...new Set(twice)].map((key) => key || '""').join(", ")}): they would share a lens. The sync stopped and changed nothing. To do: run scripts/iliad-online-week.ts again, or correct the keys in week.json.`);
  const warnings: string[] = [];
  const writes: FileWrite[] = [];
  // A file that differs only by its pending suggestions, which the sync never writes, is unchanged: they stay.
  const same = (content: string, was: ReadFile | null | undefined) => !!was && (was.content === content || withoutSuggestions(was.content) === content);
  const write = (path: string, content: string, was: ReadFile | null | undefined) => {
    if (same(content, was)) return;
    if (was && marks(content) < marks(was.content)) warnings.push(suggestionsGone(path));
    writes.push({ path, content, expects: was?.content ?? null });
  };

  const syncLenses = new Set([...state.lenses.values()].map((lens) => lens.path));
  const used = new Set<string>();
  const days: { day: WeekDay; path: string; title: string; entries: { title: string; path: string }[] }[] = [];
  const placed = new Set<string>();
  for (const [i, day] of week.days.entries()) {
    const entries: { title: string; path: string }[] = [];
    for (const block of day.blocks) {
      const key = lensKeyOf(block);
      let old = state.lenses.get(key) ?? null;
      let path = old?.path;
      if (!path) {
        const fresh = newLensPath(layout, day, i + 1, block);
        const other = state.others.get(fresh);
        if (other && syncSource(other.content) === ONLINE_SOURCE && !used.has(fresh)) {
          // The sync's own file, whose key a person took out: it is this block's.
          old = other;
          path = fresh;
        } else {
          path = fresh;
          for (let n = 2; state.others.has(path) || used.has(path) || syncLenses.has(path); n++) path = fresh.replace(/\.md$/, ` ${n}.md`);
        }
      }
      used.add(path);
      const title = lensTitle(block);
      // The id is drawn once, so that composing twice gives one id.
      const id = (old && field(valuesOf(old.content) ?? {}, "id")) ?? newId();
      const compose = (at: string, sink: string[]) => composeBlockLens({ block, path, title, old, sheets, commit: at, newId: () => id, warnings: sink });
      const now = compose(commit, warnings);
      // A lens keeps the commit of the run that last changed it, so a new commit of the site rewrites only the lenses it changed.
      const previous = old ? field(valuesOf(old.content) ?? {}, "upstream_commit") : null;
      const unchanged = previous && previous !== commit ? compose(previous, []) : null;
      write(path, unchanged !== null && same(unchanged, old) ? unchanged : now, old);
      entries.push({ title, path });
      placed.add(key);
    }
    days.push({ day, path: layout.modulePath(day, i + 1), title: plainTitle(`${dayName(day)}: ${withoutVideoLinks(day.theme)}`), entries });
  }
  for (const [key, lens] of state.lenses) {
    if (!placed.has(key)) {
      warnings.push(`The block ${key.slice(ONLINE_SOURCE.length + 1)} is no longer in the week, so its lens "${lens.path}" is no longer in its day's module. The file stays: trash it in the Lens Editor once nobody needs it.`);
    }
  }
  // Each lens file of the sync's, with the titles its module entries have had: the one it had, the one it gets.
  const ours = new Map<string, Set<string>>();
  for (const lens of state.lenses.values()) {
    const had = valuesOf(lens.content)?.title;
    ours.set(lens.path, new Set(typeof had === "string" ? [norm(had)] : []));
  }
  for (const { entries } of days) for (const entry of entries) ours.set(entry.path, (ours.get(entry.path) ?? new Set()).add(norm(entry.title)));
  // The sync's own entry of a lens it no longer places in that module (its block moved to another day, or left the
  // week): the first entry, in day order, that lists the lens under a title the sync gave it, unless the module the
  // lens belongs in lists it already. Every other entry of one of its lenses is a person's own, and stays.
  const home = new Map(days.flatMap(({ path, entries }) => entries.map((entry) => [entry.path, path] as const)));
  const listings = new Map<string, { module: string; at: number; named: boolean }[]>();
  for (const { path } of days) {
    const was = state.modules.get(path);
    for (const [at, block] of (was ? parseBlocks(partsOf(was.content)?.body ?? "") : []).entries()) {
      const file = block.type === "lens" ? blockFile(block, path) : null;
      if (file && ours.has(file)) listings.set(file, [...(listings.get(file) ?? []), { module: path, at, named: ours.get(file)!.has(norm(block.title)) }]);
    }
  }
  const stale = new Map<string, Set<number>>();
  for (const [file, list] of listings) {
    if (list.some((entry) => entry.module === home.get(file))) continue;
    const left = list.find((entry) => entry.named);
    if (left) stale.set(left.module, (stale.get(left.module) ?? new Set()).add(left.at));
  }
  for (const { day, path, title, entries } of days) {
    const was = state.modules.get(path) ?? null;
    write(path, composeModule({ path, title, slug: `iliad-online-${dayName(day).toLowerCase()}`, entries, old: was, ours, stale: stale.get(path) ?? new Set(), newId }), was);
  }
  write(layout.course, composeCourse({ layout, modules: days.map(({ path, title }) => ({ path, title })), old: state.course, commit, version, newId }), state.course);
  return { writes, warnings };
}

/** A lens title: the block's, with "(live call)" for a call whose title does not say so. */
function lensTitle(block: WeekBlock): string {
  const name = withoutVideoLinks(block.title);
  const live = block.type === "live" && !/\bcall\b/i.test(name);
  return plainTitle(live ? `${name} (live call)` : name);
}

const minutes = (n: number): string => (n === 1 ? "1 minute" : `${n} minutes`);

const HOW: Record<WeekBlock["type"], string> = {
  live: "A live call",
  watch: "Watch",
  group: "With your group",
  study: "On your own",
};

/** Text from the week, safe to write: no video address, no markup that reaches past its line. */
const fromWeek = (text: string): string => inert(withoutVideoLinks(text));

interface LensInput {
  block: WeekBlock;
  path: string;
  title: string;
  old: ReadFile | null;
  sheets: ReadonlyMap<string, Sheet>;
  commit: string;
  newId: () => string;
  warnings: string[];
}

/** A Text segment. */
const text = (paragraphs: string[]): string => `#### Text\ncontent::\n${paragraphs.filter(Boolean).join("\n\n")}\n`;

/**
 * A block's lens: what the block is and how long it takes, where questions
 * go, the recording (a Video segment a person added, or a note that it is
 * coming), then one Text segment per step.
 */
export function composeBlockLens({ block, path, title, old, sheets, commit, newId, warnings }: LensInput): string {
  const segments: string[] = [];
  const intro = [`*${HOW[block.type]}, ${minutes(block.minutes)}.*`];
  if (block.intro) intro.push(...block.intro.split(/\n\s*\n/).map(fromWeek));
  const questions = block.questions?.match(/^(#[\w-]+),\s*post\s+(.+)$/);
  if (questions) intro.push(`Post your questions in **${fromWeek(questions[1])}** on Iliad's Discord, in the post **${fromWeek(questions[2])}**.`);
  else if (block.questions) intro.push(`Questions: ${fromWeek(block.questions)}.`);
  segments.push(text(intro));

  // The recordings and questions a person added stay, in their order, under the introduction.
  const kept = old ? keptSegments(old.content, recordingsComing(block) ?? []) : [];
  const coming = recordingsComing(block);
  if (coming && !kept.some((segment) => /^(\{\+\+(\{[^}\n]*\}@@)?)?####\s+video\b/i.test(segment))) segments.push(text(coming));
  segments.push(...kept);

  const materials = [...block.steps, ...block.extra].flatMap((step) => (step.material ? [step.material] : []));
  // A block that takes exercises from several worksheets names the worksheet: "Exercise 1" alone would repeat.
  const mixed = new Set(materials.map((material) => material.split("#")[0])).size > 1;
  const authors = new Set<string>(block.video?.speakers ? withoutVideoLinks(block.video.speakers).split(/\s*,\s*/) : []);
  let sourceUrl: string | null = null;
  const plain: string[] = [];
  const flush = () => {
    if (plain.length) segments.push(text(plain.splice(0)));
  };
  const steps = (list: WeekStep[]) => {
    for (const step of list) {
      const lensModule = !step.material && step.kind === "read" ? LENS_MODULES[block.key] : undefined;
      if (!step.material && !lensModule) {
        plain.push(plainStep(step));
        continue;
      }
      flush();
      if (lensModule) {
        segments.push(text(lensModuleStep(lensModule, step, path)));
        continue;
      }
      const [slug, anchor] = step.material!.split("#");
      const sheet = sheets.get(slug);
      const shown = sheet ? materialAtoms(sheet.atoms, anchor) : null;
      if (sheet) {
        for (const name of sheet.worksheet.contributors) authors.add(name);
        sourceUrl ??= sheet.worksheet.pageUrl;
      }
      if (!shown) {
        warnings.push(`${block.key} "${block.title}": ${step.material} is not on iliad-intensive.org at commit ${commit.slice(0, 7)}. The lens links to it instead of showing it. To do: run scripts/iliad-online-week.ts again once Leonard's site picks from that commit, or ask Leonard which section it became.`);
      }
      segments.push(text(materialStep(step, shown, sheet?.worksheet ?? null, new Set(materials), mixed)));
    }
    flush();
  };
  steps(block.steps);
  if (block.extra.length) {
    plain.push("\\## If you have time");
    steps(block.extra);
  }

  const was = old ? partsOf(old.content) : null;
  const id = (old && field(valuesOf(old.content) ?? {}, "id")) ?? newId();
  const names = [...authors].map(plainTitle).filter(Boolean);
  const fields: Record<string, string | null> = {
    id: `id: '${id}'`,
    title: `title: ${yamlQuote(title)}`,
    duration_minutes: `duration_minutes: ${block.minutes}`,
    upstream_key: `upstream_key: ${yamlQuote(lensKeyOf(block))}`,
    upstream_commit: `upstream_commit: '${commit}'`,
    // Where the text is edited. Not Leonard's block page: it links to the recordings.
    [SYNC_MARKER_KEY]: [`${SYNC_MARKER_KEY}:`, `  source: ${yamlQuote(ONLINE_SOURCE)}`, `  url: ${yamlQuote(inert(sourceUrl ?? "https://iliad-intensive.org/"))}`].join("\n"),
  };
  // Set only when the sync has a value: a person may give a lens of its own these fields.
  if (names.length) fields.authors = ["authors:", ...names.map((name) => `  - ${yamlQuote(name)}`)].join("\n");
  if (sourceUrl) fields.source_url = `source_url: ${yamlQuote(inert(sourceUrl))}`;
  const head = setFrontmatter(was?.head ?? "", fields).replace(/\n?$/, "\n");
  return `${head}\n${segments.join("\n")}`;
}

/** A fence line's marker, and whether it closes the fence `open` (CommonMark: the same character, at least as long, nothing else on the line). */
function fenceOf(line: string, open: string | null): { marker: string; closes: boolean } | null {
  const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
  if (!marker) return null;
  return { marker, closes: open !== null && marker[0] === open[0] && marker.length >= open.length && line.trim() === marker };
}

/** Lines the sync writes while a lecture's recording is not there yet (recordingsComing), in any version of the week. */
const COMING = [/^\\#{2,4}\s+(Lecture|Watch)\b/, /will be here before the session starts\.$/, /^%% To play a recording here,/];

/** A segment heading, also one a pending suggestion inserts: its type. */
const SEGMENT = /^(?:\{\+\+(?:\{[^}\n]*\}@@)?)?####\s+([A-Za-z][\w-]*)\s*(?::.*)?$/;

/**
 * Every segment of a lens file that is not a Text segment (the sync writes
 * only those), as it is written, pending suggestions too: the heading and
 * everything up to the next heading (fields, a field's value that runs on to
 * more lines, `%%` notes). A Video segment has no `source::` when it plays
 * on from the one before. Less what the sync wrote while the recording was
 * coming (`coming`, and those lines in any version), which is left behind
 * when a person turns that segment into a Video segment.
 */
export function keptSegments(content: string, coming: string[] = []): string[] {
  const body = partsOf(content)?.body ?? "";
  const placeholder = new Set(coming.flatMap((part) => part.split("\n")).map((line) => line.trim()).filter(Boolean));
  const out: string[] = [];
  let current: string[] | null = null;
  let open: string | null = null;
  const end = () => {
    if (current) out.push(`${current.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "")}\n`);
    current = null;
  };
  for (const line of body.split("\n")) {
    const fence = fenceOf(line, open);
    if (fence) open = open === null ? fence.marker : fence.closes ? null : open;
    const heading = open === null && !fence && (/^#{1,6}\s/.test(line) || SEGMENT.test(line.trim()));
    if (heading) {
      end();
      const type = line.trim().match(SEGMENT)?.[1].toLowerCase();
      if (type && type !== "text") current = [line];
      continue;
    }
    if (!current) continue;
    if (open === null && !fence && (placeholder.has(line.trim()) || COMING.some((re) => re.test(line.trim())))) continue;
    current.push(line);
  }
  end();
  return out;
}

/** What the lens says while its recordings are not there yet; null for a block with none to watch. */
function recordingsComing(block: WeekBlock): string[] | null {
  const note =
    '%% To play a recording here, import it into Lens Edu as a private video, then replace this Text segment with one "#### Video" segment whose source:: field links to its transcript. To play only some sections of the recording, keep it one segment, so it plays in one player: from:: the start of the first section, to:: the end of the last, and skip:: the gaps between them (e.g. skip:: 7:24-16:25, 24:10-44:16). The sync keeps every segment that is not a Text segment (Video, Question, ...), under the introduction, in their order. %%';
  if (block.video) {
    const name = plainTitle(withoutVideoLinks(block.video.title));
    const by = block.video.speakers ? `, by ${fromWeek(block.video.speakers)}` : "";
    return [`\\## Lecture: ${name}`, `The recording of *${name}*${by}, will be here before the session starts.`, note];
  }
  if (block.type === "study" && block.furtherWatching.length && block.steps.some((step) => /watch/i.test(step.title))) {
    const list = block.furtherWatching.map((r) => `- *${plainTitle(withoutVideoLinks(r.title))}*${r.speakers ? `, ${fromWeek(r.speakers)}` : ""}${r.minutes ? ` (${minutes(r.minutes)})` : ""}`);
    return ["\\## Watch", list.join("\n"), "The recordings will be here before the session starts.", note];
  }
  return null;
}

/** A link from the week, as markdown; its text alone when it goes to a video. */
const linkOf = (link: WeekLink): string => withoutVideoLinks(`[${plainTitle(link.text)}](${link.url})`);

/** A step that is only an instruction or a link: one paragraph. */
function plainStep(step: WeekStep): string {
  const verb = step.kind ? `**${step.kind[0].toUpperCase()}${step.kind.slice(1)}:** ` : "";
  const what = step.link ? linkOf(step.link) : fromWeek(step.title);
  const sentence = `${verb}${what}${step.minutes ? ` (${minutes(step.minutes)})` : ""}`;
  return `${sentence}${/[.?!]$/.test(sentence) ? "" : "."}${step.note ? ` ${fromWeek(step.note)}` : ""}`;
}

/** A step that points to a Lens module: a card that opens it. */
function lensModuleStep({ module, heading, text: about }: (typeof LENS_MODULES)[string], step: WeekStep, path: string): string[] {
  const length = step.minutes ? ` About ${minutes(step.minutes)}.` : "";
  return [`\\## ${plainTitle(heading)}`, `${about}${length}`, `<card>[[${linkTo(path, module)}]]</card>`];
}

/** What a step shows of a worksheet: an exercise, or a section. */
export interface Shown {
  kind: "exercise" | "section";
  atoms: Atom[];
}

/**
 * The atoms that show a section or an exercise of a worksheet, as Leonard's
 * site shows it: an exercise alone, with its hints and solution; a section
 * with the headings under it and the text between its exercises, but not the
 * exercises, which the block shows as steps of their own or links to. An
 * exercise's atom runs on to the next heading or exercise, so the text after
 * an exercise is in its atom: materialMarkdown splits the two. Null when the
 * worksheet has no such anchor.
 */
export function materialAtoms(atoms: Atom[], anchor: string): Shown | null {
  const at = atoms.findIndex((atom) => atom.anchor === anchor);
  if (at < 0) return null;
  const first = atoms[at];
  if (first.level === 5 || first.level === 0) return { kind: first.level === 5 ? "exercise" : "section", atoms: [first] };
  const out = [first];
  for (const atom of atoms.slice(at + 1)) {
    if (atom.level !== 5 && atom.level <= first.level) break;
    out.push(atom);
  }
  return { kind: "section", atoms: out };
}

/** A step with a section or an exercise: its heading, its notes, the text, and the section's other exercises. */
function materialStep(step: WeekStep, shown: Shown | null, worksheet: Worksheet | null, own: ReadonlySet<string>, mixed: boolean): string[] {
  // "Exercise 1.2 (Mixture is a predictor) [10]": the site's mark of how long it takes is not part of the name.
  let title = plainTitle(withoutVideoLinks(step.title).replace(/\s*\[\d+\]\s*$/, ""));
  if (mixed && worksheet && /^Exercise\b/.test(title) && !title.includes("(")) title = plainTitle(`${title} (${worksheet.title})`);
  const out = [`\\## ${title}`];
  const about = [step.minutes ? `${minutes(step.minutes)}.` : "", step.note ? fromWeek(step.note) : ""].filter(Boolean).join(" ");
  if (about) out.push(`*${about}*`);
  // The site lists some definitions and remarks of a section apart, as it does its exercises: so does the lens.
  const apart = step.more.map((link) => plainTitle(link.text)).filter((label) => !/^Exercise\b/i.test(label));
  if (shown) out.push(shown.kind === "section" ? withoutPieces(materialMarkdown(shown), apart) : materialMarkdown(shown));
  else out.push(`[Read it on iliad-intensive.org](${(step.url && !isVideoUrl(step.url) ? step.url : null) ?? worksheet?.pageUrl ?? "https://iliad-intensive.org"})`);
  if (step.noSolution) out.push(`*${fromWeek(step.noSolution)}*`);
  const keyOf = (url: string): string => {
    try {
      const parsed = new URL(url);
      return `${parsed.pathname.split("/").filter(Boolean).pop() ?? ""}#${parsed.hash.slice(1)}`;
    } catch {
      return "";
    }
  };
  const more = step.more.filter((link) => !own.has(keyOf(link.url))).map(linkOf);
  if (more.length) out.push(`More from this section, on iliad-intensive.org: ${more.join(", ")}.`);
  return out;
}

/**
 * The text a step shows. An exercise: its boxes (exerciseOnly). A section:
 * its heading dropped (the step's heading names it), the headings below it
 * moved up under the step's, and of each exercise in it only the text after
 * the exercise's boxes.
 */
function materialMarkdown({ kind, atoms }: Shown): string {
  const base = kind === "section" && atoms[0].level >= 2 && atoms[0].level <= 4 ? atoms[0].level : null;
  const parts = atoms.flatMap((atom, i) =>
    atom.parts.map((part, j) => {
      if (part.kind === "video") return `[Video: ${plainTitle(part.title ?? "") || "watch on YouTube"}](https://www.youtube.com/watch?v=${part.youtubeId.replace(/[^\w-]/g, "")})`;
      let markdown = part.markdown;
      if (atom.level === 5) {
        const boxes = j === 0 ? exerciseOnly(markdown) : "";
        if (kind === "exercise") return boxes.trim();
        // In a section: what follows the exercise, which is the section's text.
        markdown = j === 0 ? (boxes === markdown ? "" : markdown.slice(boxes.length)) : markdown;
      }
      if (i === 0 && j === 0 && base !== null) markdown = markdown.replace(/^\s*\\#{2,4}[^\n]*\n*/, "");
      if (base !== null) markdown = markdown.replace(/^\\(#{2,4})(?=\s)/gm, (_, hashes: string) => `\\${"#".repeat(Math.min(4, Math.max(3, hashes.length - base + 2)))}`);
      return markdown.trim();
    }),
  );
  return parts.filter(Boolean).join("\n\n");
}

/**
 * Section text without the boxes the site lists apart (`labels`, such as
 * "Definition 3.1"): a box at the top level whose text opens with the label
 * in bold, "**Definition 3.1 (Local learning coefficient).**".
 */
export function withoutPieces(markdown: string, labels: string[]): string {
  if (!labels.length) return markdown;
  const named = (line: string) => labels.some((label) => line.startsWith(`**${label}`) && /^[\s.(:*]|^$/.test(line.slice(label.length + 2)));
  const lines = markdown.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^<callout\b/.test(lines[i].trim())) {
      // Find the box's end, and the first line of its text.
      let depth = 0;
      let j = i;
      let first: string | null = null;
      for (; j < lines.length; j++) {
        const trimmed = lines[j].trim();
        if (/^<callout\b/.test(trimmed)) depth++;
        else if (trimmed === "</callout>") depth--;
        else if (first === null && depth === 1 && trimmed) first = trimmed;
        if (depth === 0) break;
      }
      if (j < lines.length && first !== null && named(first)) {
        i = j;
        continue;
      }
    }
    out.push(lines[i]);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * An exercise without the text that follows it on its page: the box it
 * opens with, then the hint and solution boxes after it, and nothing after
 * the last of them. An exercise that does not open with a box is kept whole.
 */
export function exerciseOnly(markdown: string): string {
  const lines = markdown.split("\n");
  let depth = 0;
  let end = -1;
  for (const [i, line] of lines.entries()) {
    const trimmed = line.trim();
    if (depth === 0 && trimmed) {
      const title = trimmed.match(/^<callout\b[^>]*\btitle="([^"]*)"/)?.[1];
      // The first box is the exercise; after it, only its hints and solutions.
      if (title === undefined || (end !== -1 && !/^(Hint|Solution|Answer)s?\b/i.test(title))) break;
    }
    if (/^<callout\b/.test(trimmed)) depth++;
    else if (trimmed === "</callout>") {
      depth--;
      if (depth === 0) end = i;
    }
  }
  return end === -1 ? markdown : lines.slice(0, end + 1).join("\n");
}

// ---------------------------------------------------------------- modules

interface ModuleInput {
  path: string;
  title: string;
  slug: string;
  entries: { title: string; path: string }[];
  old: ReadFile | null;
  /**
   * Every lens file the sync wrote or writes, with the titles (normalised) its
   * entries have had. An entry is the sync's when it is the one entry of a
   * lens this module places (the first with such a title, else the first), or
   * when it is `stale`. Any other entry, a person's own listing of one of
   * those lenses, stays.
   */
  ours: ReadonlyMap<string, ReadonlySet<string>>;
  /** The blocks of the module (by their place) that are the sync's entries of lenses it no longer places here. */
  stale: ReadonlySet<number>;
  newId: () => string;
}

/** `head` ending in a line break, so that a block can follow it. */
const closed = (head: string): string => (head.endsWith("\n") ? head : `${head}\n`);

/**
 * A day's module: a `# Lens:` per block in the day's order. The lines a
 * person put under one of those entries stay under it; every other block of
 * the file stays after the entry it followed (or first, when it came before
 * them all).
 */
export function composeModule({ path, title, slug, entries, old, ours, stale, newId }: ModuleInput): string {
  const was = old ? partsOf(old.content) : null;
  const extras = new Map<string, string>();
  const after = new Map<string, string[]>();
  const placed = new Set(entries.map((entry) => entry.path));
  const blocks = was ? parseBlocks(was.body) : [];
  const files = blocks.map((block) => (block.type === "lens" ? blockFile(block, path) : null));
  const named = (i: number) => !!files[i] && !!ours.get(files[i]!)?.has(norm(blocks[i].title));
  // The sync's entry of each lens this module places: the first with one of its titles, else the first.
  const own = new Map<string, number>();
  for (const file of placed) {
    const all = files.flatMap((f, i) => (f === file ? [i] : []));
    const pick = all.find(named) ?? all[0];
    if (pick !== undefined) own.set(file, pick);
  }
  let anchor = ""; // the last of the sync's entries still in the module; "" before them all
  for (const [i, block] of blocks.entries()) {
    const file = files[i];
    if (file && own.get(file) === i) {
      const lines = block.raw.split("\n").slice(1).filter((line) => !/^source::/.test(line));
      const extra = lines.join("\n").trim();
      if (extra) extras.set(file, extra);
      anchor = file;
      continue;
    }
    // The sync's entry of a lens whose block moved to another day or left the week.
    if (stale.has(i)) continue;
    if (!block.raw.trim()) continue;
    after.set(anchor, [...(after.get(anchor) ?? []), block.raw.replace(/\n*$/, "\n\n")]);
  }
  const head = closed(
    setFrontmatter(was?.head ?? "", {
      id: `id: '${(old && field(valuesOf(old.content) ?? {}, "id")) ?? newId()}'`,
      slug: `slug: ${slug}`,
      title: `title: ${yamlQuote(title)}`,
    }),
  );
  const body = [
    ...(after.get("") ?? []),
    ...entries.flatMap((entry) => {
      const extra = extras.get(entry.path);
      const own = lensEntry(entry.title, linkTo(path, entry.path));
      return [extra ? `${own.replace(/\n+$/, "\n")}${extra}\n\n` : own, ...(after.get(entry.path) ?? [])];
    }),
  ].join("");
  return `${head}${body.replace(/\n+$/, "\n")}`;
}

// ----------------------------------------------------------------- course

interface CourseInput {
  layout: OnlineLayout;
  modules: { path: string; title: string }[];
  old: ReadFile | null;
  commit: string;
  version: string;
  newId: () => string;
}

/**
 * The course file: its frontmatter with the run's commit and week version
 * (and an id, slug and title when it has none), and a `# Module:` line per
 * day. A line the sync wrote is rewritten in its place, a day without one
 * is added after the day before it, and everything else (a `# Meeting:`,
 * fields, notes) stays where it is.
 */
export function composeCourse({ layout, modules, old, commit, version, newId }: CourseInput): string {
  const was = old ? partsOf(old.content) : null;
  const has = (key: string) => (was ? key in was.data : false);
  const fields: Record<string, string> = {};
  if (!has("id")) fields.id = `id: '${newId()}'`;
  if (!has("slug")) fields.slug = "slug: iliad-intensive-online";
  if (!has("title")) fields.title = 'title: "Iliad Intensive Online"';
  if (!was) {
    fields.description = `description: ${yamlQuote("A full-time online week of Iliad's technical AI safety curriculum, 14 to 18 December 2026: recorded lectures, exercises and calls with your group.")}`;
    fields["partner-name"] = "partner-name: Iliad";
    fields["partner-logo"] = "partner-logo: iliad-lockup.svg";
    fields["partner-logo-small"] = "partner-logo-small: iliad-small.svg";
    fields["partner-url"] = "partner-url: https://www.iliad.ac/";
  }
  fields.upstream_commit = `upstream_commit: '${commit}'`;
  fields.week = `week: '${version}'`;
  fields.sync_rules = `sync_rules: '${ONLINE_RULES}'`;
  const head = closed(setFrontmatter(was?.head ?? "", fields));

  const line = (module: { path: string; title: string }) => moduleLine(module.title, linkTo(layout.course, module.path));
  const blocks = was ? parseBlocks(was.body) : [];
  const ownAt = (block: Block) => {
    const file = block.type === "module" ? blockFile(block, layout.course) : null;
    return file ? modules.findIndex((module) => module.path === file) : -1;
  };
  const out: string[] = [];
  const written = new Set<number>();
  for (const block of blocks) {
    const at = ownAt(block);
    if (at === -1 || written.has(at)) {
      out.push(block.raw.endsWith("\n") ? block.raw : `${block.raw}\n`);
      continue;
    }
    // Days missing before this one go first, so the days stay in order.
    for (let i = 0; i < at; i++) {
      if (!written.has(i) && !blocks.some((other) => ownAt(other) === i)) {
        out.push(line(modules[i]));
        written.add(i);
      }
    }
    // The line, with whatever followed it on its own lines (fields, a note) kept.
    const nl = block.raw.indexOf("\n");
    const rest = nl === -1 ? "" : block.raw.slice(nl + 1);
    out.push(line(modules[at]) + (rest && !rest.endsWith("\n") ? `${rest}\n` : rest));
    written.add(at);
  }
  const missing = modules.filter((_, i) => !written.has(i)).map(line);
  if (missing.length) out.push(missing.join(""));
  return `${head}${out.join("")}`.replace(/\n*$/, "\n");
}
