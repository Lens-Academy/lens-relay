import { JSDOM } from "jsdom";
import { normalizeDate, settledDate } from "./fetch";

const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";
const DAY = "\\d{1,2}(?:st|nd|rd|th)?";
/** Text that is a full date and nothing else, but for a "Published on" label or
 *  a short note after a dot ("May 4, 2026 · Safety"). */
const DATE_ONLY = new RegExp(
  `^(?:(?:first )?(?:published|posted)(?: on)?:?\\s*|date:\\s*)?(${MONTH}\\s+${DAY},?\\s+\\d{4}|${DAY}\\s+${MONTH},?\\s+\\d{4}|\\d{4}-\\d{2}-\\d{2})(?:\\s*[·•|].{1,40})?$`,
  "i",
);
/** A label just before a date that makes it some other date than publication. */
const OTHER_DATE_LABEL = /\b(?:updated?|modified|changed|revised|edit(?:ed)?|reviewed|accessed|retrieved|visited|archived|born|effective|as of|when|deadline|due|apply|event|expires?|opens?|closes?|starts?|ends?)(?:\W+date)?(?:\W+(?:on|by))?\W*$/i;
/** How much text may stand between the heading and its date: a byline or a
 *  standfirst, not a section of the article. */
const REACH = 500;
const SKIP = "script, style, noscript, template, nav, footer, aside";

/**
 * The date printed on its own beside the page's main heading, as YYYY-MM-DD, or
 * "". Some publishers state the date only there and in no tag: OpenAI's posts,
 * and Anthropic's until mid-2026. "" when dates near the heading disagree, and
 * for a date inside a link (a card for another post).
 */
export function dateBesideHeading(html: string, today = new Date()): string {
  if (!/<h1[\s>]/i.test(html)) return "";
  const { document, NodeFilter } = new JSDOM(html).window;
  const headings = [...document.querySelectorAll("h1")].filter((h) => !h.closest(SKIP) && h.textContent?.trim());
  if (headings.length !== 1) return "";
  const heading = headings[0];

  // The page's text in reading order, with each date-only element's place in it.
  let text = "";
  let sinceHeading = "";
  let headingStart = -1;
  let headingEnd = -1;
  const dates: { end: number; value: string }[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node && (headingEnd < 0 || text.length <= headingEnd + REACH); node = walker.nextNode()) {
    const parent = node.parentElement!;
    const words = (node.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!words || parent.closest(SKIP)) continue;
    if (heading.contains(node)) {
      if (headingStart < 0) headingStart = text.length;
      headingEnd = text.length + words.length;
      sinceHeading = "";
    } else {
      const stated = words.match(DATE_ONLY)?.[1];
      if (stated && !parent.closest("a") && !OTHER_DATE_LABEL.test(sinceHeading.slice(-60)) && parent.textContent?.replace(/\s+/g, " ").trim() === words) {
        const value = settledDate(normalizeDate(stated), today);
        if (value) dates.push({ end: text.length + words.length, value });
      }
      sinceHeading += `${words} `;
    }
    text += `${words} `;
  }
  const near = new Set(dates.filter((d) => d.end >= headingStart - REACH).map((d) => d.value));
  return near.size === 1 ? [...near][0] : "";
}
