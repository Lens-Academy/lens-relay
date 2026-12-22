/**
 * Preview the Iliad Intensive Online sync by hand, against a copy of Lens Edu on disk:
 *
 *   npx tsx scripts/iliad-online.ts --content <dir> [--apply] [--force]
 *
 * <dir> holds Lens Edu's files (a checkout of lens-edu-relay, or an empty
 * folder). Without --apply the run reports what it would write and changes
 * nothing but figures, which are drawn into <dir>/attachments. With --apply
 * it writes the copy, so the result can be read and validated.
 *
 * It never writes to a relay: the course is synced only by the production
 * server (ILIAD_ONLINE_COURSE), so a machine with production credentials
 * cannot overwrite it from a terminal.
 */

import { dirCourseFiles } from "../server/source-sync/iliad/dir-course-files";
import { logOnlineReport, syncOnlineCourse } from "../server/source-sync/iliad/online/sync";

const args = process.argv.slice(2);
const content = args.includes("--content") ? args[args.indexOf("--content") + 1] : undefined;
if (!content) {
  console.error("usage: npx tsx scripts/iliad-online.ts --content <dir> [--apply] [--force]");
  process.exit(1);
}
try {
  const report = await syncOnlineCourse({ files: dirCourseFiles(content), dryRun: !args.includes("--apply"), force: args.includes("--force") });
  logOnlineReport(report, console);
  for (const path of report.written) console.log(`  written  ${path}`);
  for (const path of report.skipped) console.log(`  skipped  ${path}`);
} catch (err) {
  console.error(`[iliad-online] failed: ${(err as Error).message}`);
  process.exit(1);
}
