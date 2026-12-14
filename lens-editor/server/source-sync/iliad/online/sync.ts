/**
 * One run of the Iliad Intensive Online sync (build.ts says what it makes),
 * and the loop that repeats it.
 *
 * A run does nothing when the course file already records the commit
 * iliad-intensive.org was built from, the week's version and the rules'
 * version: one request to the site and one file read. Otherwise it converts
 * the worksheets the week uses, builds every file and writes those that
 * differ: lenses, then modules, then the course file, whose commit is
 * written last, so a run that stops early is done again by the next.
 *
 * A file that a person saved after the run read it is not overwritten, and
 * then the course file keeps its old commit: the next run plans again from
 * what the person saved.
 */

import { repeatEvery, type SyncLog } from "../../runner";
import { convertWorksheet } from "../convert";
import { field } from "../module-file";
import { publishedCommit, readSnapshot } from "../snapshot";
import { figureHost } from "../sync";
import type { CourseFiles, Snapshot } from "../types";
import { buildOnlineCourse, ONLINE_COURSE, ONLINE_RULES, onlineLayout, readOnlineState, valuesOf, type OnlineLayout, type Sheet } from "./build";
import { WEEK, weekVersion, type Week } from "./week";

export interface OnlineSyncOptions {
  files: CourseFiles;
  layout?: OnlineLayout;
  week?: Week;
  /** The source; the live site unless a test or the preview script says otherwise. */
  source?: { commit(): Promise<string>; snapshot(): Promise<Snapshot> };
  /** Work out and report the writes without making them. Figures are still hosted. */
  dryRun?: boolean;
  /** Run although the course file already records the commit and the week. */
  force?: boolean;
  newId?: () => string;
}

export interface OnlineReport {
  commit: string;
  /** True when the run wrote a file, or in a dry run would have. */
  changed: boolean;
  written: string[];
  /** Files a person changed while the run worked: left as they are. */
  skipped: string[];
  warnings: string[];
}

const LIVE = { commit: () => publishedCommit(), snapshot: () => readSnapshot() };

/** The worksheets of iliad-intensive.org a week shows, by slug. */
export function worksheetsOf(week: Week): Set<string> {
  return new Set(week.days.flatMap((day) => day.blocks.flatMap((block) => [...block.steps, ...block.extra].flatMap((step) => (step.material ? [step.material.split("#")[0]] : [])))));
}

export async function syncOnlineCourse({
  files,
  layout = onlineLayout(ONLINE_COURSE),
  week = WEEK,
  source = LIVE,
  dryRun = false,
  force = false,
  newId,
}: OnlineSyncOptions): Promise<OnlineReport> {
  const commit = await source.commit();
  const version = weekVersion(week);
  const course = await files.read(layout.course);
  if (!force && course !== null) {
    const data = valuesOf(course) ?? {};
    if (field(data, "upstream_commit") === commit && field(data, "week") === version && field(data, "sync_rules") === ONLINE_RULES) {
      return { commit, changed: false, written: [], skipped: [], warnings: [] };
    }
  }

  const snapshot = await source.snapshot();
  const warnings: string[] = [...snapshot.warnings];
  const hostImage = figureHost(snapshot, files, warnings);
  const sheets = new Map<string, Sheet>();
  for (const slug of worksheetsOf(week)) {
    const worksheet = snapshot.worksheets.find((sheet) => sheet.slug === slug);
    if (!worksheet) {
      warnings.push(`The week uses the worksheet "${slug}", which iliad-intensive.org no longer lists at commit ${snapshot.commit.slice(0, 7)}. Its steps link to the site instead.`);
      continue;
    }
    const converted = await convertWorksheet(worksheet, hostImage);
    warnings.push(...converted.warnings.map((warning) => `${worksheet.code} ${worksheet.title}: ${warning}`));
    sheets.set(slug, { worksheet, atoms: converted.atoms });
  }

  const state = await readOnlineState(files, layout, week);
  if (!state.course && (state.modules.size || state.lenses.size)) {
    const found = [...state.modules.keys(), ...[...state.lenses.values()].map((lens) => lens.path)][0];
    throw new Error(
      `the course file "${layout.course}" does not exist, but the course does ("${found}" is one of its files): it was moved, renamed or trashed. The sync stopped and changed nothing, so that it does not make a second course with the same slug. To do: if it was moved, set ILIAD_ONLINE_COURSE to its new path and restart the lens-editor container; if it was trashed, restore it from the folder's trash (_trash/)`,
    );
  }
  const build = buildOnlineCourse({ week, sheets, commit: snapshot.commit, version, layout, state, newId });
  warnings.push(...build.warnings);

  const written: string[] = [];
  const skipped: string[] = [];
  for (const step of build.writes) {
    if (step.path === layout.course && skipped.length) {
      skipped.push(step.path);
      continue;
    }
    if (dryRun) {
      written.push(step.path);
      continue;
    }
    if ((await files.read(step.path)) !== step.expects) {
      skipped.push(step.path);
      warnings.push(`"${step.path}" changed while the run was working, so the run left it as it is. The next run plans again from what is there.`);
      continue;
    }
    await files.write(step.path, step.content);
    written.push(step.path);
  }
  return { commit: snapshot.commit, changed: written.length > 0, written, skipped, warnings };
}

export function logOnlineReport(report: OnlineReport, log: SyncLog): void {
  const did = report.changed ? `${report.written.length} written${report.skipped.length ? `, ${report.skipped.length} left for the next run` : ""}` : "unchanged";
  log.log(`[iliad-online] ${report.commit.slice(0, 7)}: ${did}${report.warnings.length ? `, ${report.warnings.length} warning(s)` : ""}`);
  for (const warning of report.warnings) log.log(`[iliad-online]   ${warning.replace(/\n/g, "\n[iliad-online]   ")}`);
}

/** Sync now, then again `intervalMs` after each run finishes. A failed run is logged and the next one tries again. */
export function startOnlineCourseSync(options: OnlineSyncOptions, intervalMs: number, log: SyncLog = console): () => void {
  log.log(`[iliad-online] ${(options.layout ?? onlineLayout(ONLINE_COURSE)).course}, every ${Math.round(intervalMs / 60_000)} min`);
  return repeatEvery(intervalMs, async () => {
    try {
      logOnlineReport(await syncOnlineCourse(options), log);
    } catch (err) {
      log.error(`[iliad-online] failed: ${(err as Error).message}. Nothing was recorded as done; the next run, in ${Math.round(intervalMs / 60_000)} min, tries again.`);
    }
  });
}
