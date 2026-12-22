/**
 * Copy Leonard's plan of the Iliad Intensive Online week into
 * server/source-sync/iliad/online/week.json:
 *
 *   npx tsx scripts/iliad-online-week.ts [--site <url>] [--out <file>] [--previous <file>] [--first]
 *
 * It reads the site's day pages (/day/mon .. /day/fri) for the blocks of each
 * day, then each block's page (/block/MON-1) and its data file
 * (/block/MON-1/__data.json), which names the sections and exercises of
 * iliad-intensive.org the block uses. Only what learners see is copied
 * (online/week.ts says why): planning notes, the "Who" of each call, the
 * recordings' sources and every link to a video are left out.
 *
 * Each block keeps the key, and so the lens, of the same block in the
 * previous copy: the checked-in week.json, or --previous. Without a previous
 * copy it stops, unless --first says this is the first copy (every block then
 * gets its id as its key). The script prints
 * every block that is new, left the week, or takes the lens of a block with
 * another id or title. Review those lines and the diff of week.json before
 * you commit it: the site is a plan that changes, and the course follows the
 * file.
 */

import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { assignKeys, isVideoUrl, withoutVideoLinks, type BlockType, type Week, type WeekBlock, type WeekDay, type WeekLink, type WeekRecording, type WeekStep } from "../server/source-sync/iliad/online/week";

const args = process.argv.slice(2);
const value = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const SITE = (value("--site") ?? "https://intensive-online.pages.dev").replace(/\/$/, "");
const CHECKED_IN = fileURLToPath(new URL("../server/source-sync/iliad/online/week.json", import.meta.url));
const OUT = value("--out") ?? CHECKED_IN;
// The keys come from the checked-in copy even when --out writes elsewhere, so that a preview copied over week.json keeps them.
const PREVIOUS = value("--previous") ?? CHECKED_IN;
const DAYS = ["mon", "tue", "wed", "thu", "fri"];

async function get(path: string): Promise<string> {
  const resp = await fetch(`${SITE}${path}`);
  if (!resp.ok) throw new Error(`${SITE}${path}: ${resp.status}`);
  return resp.text();
}

const clean = (text: string | null | undefined): string => (text ?? "").replace(/\s+/g, " ").trim();

/** A link of the site as an address a learner can open: the site's own pages are relative. */
const absolute = (href: string): string => new URL(href, `${SITE}/`).toString();

/** The text of an element as markdown: links kept, everything else plain. A video's address, as a link or in the text, is left out. */
function markdownOf(el: Element): string {
  let out = "";
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === 3) out += node.textContent;
    else if (node.nodeType === 1) {
      const child = node as Element;
      if (child.tagName === "A") {
        const url = absolute(child.getAttribute("href") ?? "");
        out += isVideoUrl(url) ? clean(child.textContent) : `[${clean(child.textContent)}](${url})`;
      } else out += markdownOf(child);
    }
  }
  return withoutVideoLinks(clean(out));
}

const minutesIn = (text: string): number | null => {
  const m = text.match(/(\d+)\s*min/);
  return m ? Number(m[1]) : null;
};

function stepOf(li: Element, material: Record<string, { url: string }>): WeekStep {
  const head = li.querySelector("p.sh");
  const kind = clean(head?.querySelector(".k")?.textContent).toLowerCase();
  const link = head?.querySelector("a");
  const titleEl = head?.querySelector("b") ?? head?.querySelector(":scope > span:not(.k):not(.muted)");
  const muted = clean(head?.querySelector(".muted")?.textContent);
  const src = li.querySelector("p.src a")?.getAttribute("href") ?? null;
  const key = src ? (Object.entries(material).find(([, m]) => m.url === src)?.[0] ?? null) : null;
  if (src && !key) throw new Error(`a step links to ${src}, which the block's data does not name`);
  const note = Array.from(li.querySelectorAll("p.note"))
    .filter((p) => !p.classList.contains("tbc"))
    .map(markdownOf)
    .join(" ");
  const held = li.querySelector("p.held");
  const url = link ? absolute(link.getAttribute("href") ?? "") : null;
  return {
    kind,
    title: withoutVideoLinks(clean(titleEl?.textContent ?? link?.textContent)),
    link: link && url && !isVideoUrl(url) ? { text: withoutVideoLinks(clean(link.textContent)), url } : null,
    minutes: minutesIn(muted),
    note: note || null,
    material: key,
    url: src,
    more: held
      ? Array.from(held.querySelectorAll("a"))
          .map((a): WeekLink => ({ text: withoutVideoLinks(clean(a.textContent)), url: absolute(a.getAttribute("href") ?? "") }))
          .filter((a) => !isVideoUrl(a.url))
      : [],
    noSolution: clean(li.querySelector("p.nosol")?.textContent) || null,
  };
}

/**
 * A recording as the site lists it: "<a>Title</a>, Speaker, Speaker
 * <span class=muted>(MISO recording, 72 min)</span>". Its address is left out.
 */
function recordingOf(el: Element): WeekRecording {
  const a = el.querySelector("a");
  const muted = clean(el.querySelector(".muted")?.textContent);
  const copy = el.cloneNode(true) as Element;
  copy.querySelector(".muted")?.remove();
  const text = clean(copy.textContent);
  const title = a ? clean(a.textContent) : text;
  return { title, speakers: a ? clean(text.slice(text.indexOf(title) + title.length).replace(/^,\s*/, "")) : "", minutes: minutesIn(muted) };
}

const TYPES: Record<string, BlockType> = { "live call": "live", watch: "watch", group: "group", study: "study" };

async function blockOf(id: string): Promise<{ block: WeekBlock; commit: string | null }> {
  const html = await get(`/block/${id}`);
  const data = JSON.parse(await get(`/block/${id}/__data.json`)) as { nodes: ({ data: unknown[] } | null)[] };
  const material = resolveDevalue(data.nodes[1]?.data ?? []) as { material?: Record<string, { url: string }> };
  const doc = new JSDOM(html).window.document;
  const main = doc.querySelector("#main");
  if (!main) throw new Error(`/block/${id}: no #main`);
  const sub = clean(main.querySelector(".page-head p.sub")?.textContent);
  const typeLabel = clean(main.querySelector(".page-head p.sub .type")?.textContent).toLowerCase();
  const type = TYPES[typeLabel];
  if (!type) throw new Error(`/block/${id}: unknown block type "${typeLabel}"`);
  const minutes = minutesIn(sub);
  if (minutes === null) throw new Error(`/block/${id}: no length in "${sub}"`);

  let questions: string | null = null;
  for (const dt of Array.from(main.querySelectorAll("dl.facts dt"))) {
    if (clean(dt.textContent) === "Questions") questions = clean(dt.nextElementSibling?.textContent) || null;
  }
  const videoP = main.querySelector("section.video p");
  const video = videoP ? recordingOf(videoP) : null;
  const furtherWatching = Array.from(main.querySelectorAll("section"))
    .filter((section) => clean(section.querySelector("h2")?.textContent) === "Further watching")
    .flatMap((section) => Array.from(section.querySelectorAll("li")).map(recordingOf));
  const lists = Array.from(main.querySelectorAll("ol.steps"));
  const steps = lists.filter((ol) => !ol.classList.contains("extra")).flatMap((ol) => Array.from(ol.children).map((li) => stepOf(li, material.material ?? {})));
  const extra = lists.filter((ol) => ol.classList.contains("extra")).flatMap((ol) => Array.from(ol.children).map((li) => stepOf(li, material.material ?? {})));
  const intro = Array.from(main.querySelectorAll("p.show")).map(markdownOf).join("\n\n");
  const commit = html.match(/Commit%3A%20([0-9a-f]{7,40})/)?.[1] ?? null;
  return {
    block: { id, key: "", type, title: withoutVideoLinks(clean(main.querySelector("h1")?.textContent)), minutes, intro: intro || null, questions: questions && withoutVideoLinks(questions), video, furtherWatching, steps, extra },
    commit,
  };
}

/** SvelteKit's data format (devalue): every value is an index into one flat array. */
function resolveDevalue(flat: unknown[]): unknown {
  const at = (i: unknown): unknown => {
    if (typeof i !== "number" || i < 0) return undefined;
    const v = flat[i];
    if (Array.isArray(v)) return v.map(at);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, at(x)]));
    return v;
  };
  return at(0);
}

const days: WeekDay[] = [];
const commits = new Set<string>();
for (const code of DAYS) {
  const doc = new JSDOM(await get(`/day/${code}`)).window.document;
  const ids = [
    ...new Set(
      Array.from(doc.querySelectorAll("#main a[href]"))
        .map((a) => new URL(a.getAttribute("href")!, `${SITE}/`))
        .filter((url) => url.origin === new URL(SITE).origin && /^\/block\/[^/]+\/?$/.test(url.pathname))
        .map((url) => url.pathname.split("/")[2]),
    ),
  ];
  if (!ids.length) throw new Error(`/day/${code} lists no blocks: the site's markup changed, or the day is empty. week.json was not written.`);
  const blocks: WeekBlock[] = [];
  for (const id of ids) {
    const { block, commit } = await blockOf(id);
    if (commit) commits.add(commit);
    blocks.push(block);
  }
  days.push({
    code: code.toUpperCase(),
    title: withoutVideoLinks(clean(doc.querySelector("#main .page-head h1")?.textContent)),
    theme: withoutVideoLinks(clean(doc.querySelector("#main .page-head p.sub")?.textContent)),
    blocks,
  });
}
if (commits.size > 1) console.warn(`The blocks were picked from several commits of iliad-intensive.org: ${[...commits].join(", ")}`);
if (!existsSync(PREVIOUS) && !args.includes("--first")) {
  throw new Error(`There is no previous copy of the week at ${PREVIOUS}, so the blocks' keys cannot be carried over: every lens would be keyed again, and could go to another block. Pass --previous <file>, or --first if this is the first copy. Nothing was written.`);
}
for (const line of assignKeys(days, existsSync(PREVIOUS) ? (JSON.parse(readFileSync(PREVIOUS, "utf8")) as Week) : null)) console.log(line);
const keys = days.flatMap((day) => day.blocks.map((block) => block.key));
if (new Set(keys).size !== keys.length) throw new Error(`Two blocks were given one key: ${keys.filter((key, i) => keys.indexOf(key) !== i).join(", ")}. This is a fault in assignKeys; week.json was not written.`);
const week: Week = { site: SITE, material: [...commits][0] ?? "", days };
await writeFile(OUT, `${JSON.stringify(week, null, 2)}\n`);
console.log(`${OUT}: ${days.map((d) => `${d.code} ${d.blocks.length}`).join(", ")} blocks, material from ${week.material}`);

