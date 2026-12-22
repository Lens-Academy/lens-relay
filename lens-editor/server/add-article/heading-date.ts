import { JSDOM } from "jsdom";
import { normalizeDate } from "./fetch";

const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?";
const DAY = "\\d{1,2}(?:st|nd|rd|th)?";
/** Text that is a full date and nothing else, but for a "Published on" label. */
const DATE_ONLY = new RegExp(
  `^(?:(?:first )?(?:published|posted)(?: on)?:?\\s*|date:\\s*)?(${MONTH}\\s+${DAY},?\\s+\\d{4}|${DAY}\\s+${MONTH},?\\s+\\d{4}|\\d{4}-\\d{2}-\\d{2})$`,
  "i",
);
/** A label just before a date that makes it some other date than publication. */
const OTHER_DATE_LABEL = /\b(?:updated|modified|revised|edited|reviewed|accessed|retrieved|deadline|due|expires?|starts?|ends?)\b[^a-z0-9]*(?:on\b)?[^a-z0-9]*$/i;
/** How much text may stand between the heading and its date: a byline or a
 *  standfirst, not a section of the article. */
const REACH = 500;
const SKIP = "script, style, noscript, template, nav, footer, aside";

/**
 * The date printed on its own beside the page's main heading, as YYYY-MM-DD, or
 * "". Some publishers state the date only there and in no tag: OpenAI's posts,
 * and Anthropic's until mid-2026. "" when dates near the heading disagree, and
 * for a date inside a link (a card for another post) or after today (an event).
 */
export function dateBesideHeading(html: string, url: string, today = new Date()): string {
  if (!/<h1[\s>]/i.test(html)) return "";
  const { document, NodeFilter } = new JSDOM(html, { url }).window;
  const headings = [...document.querySelectorAll("h1")].filter((h) => !h.closest(SKIP) && h.textContent?.trim());
  if (headings.length !== 1) return "";
  const heading = headings[0];

  // The page's text in reading order, with each date-only element's place in it.
  let text = "";
  let headingStart = -1;
  let headingEnd = -1;
  const dates: { at: number; end: number; value: string }[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement!;
    const words = (node.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!words || parent.closest(SKIP)) continue;
    if (heading.contains(node)) {
      if (headingStart < 0) headingStart = text.length;
      headingEnd = text.length + words.length;
    } else {
      const alone = (parent.textContent ?? "").replace(/\s+/g, " ").trim();
      const stated = alone === words && !parent.closest("a") ? words.match(DATE_ONLY)?.[1] : undefined;
      const value = stated && !OTHER_DATE_LABEL.test(text) ? normalizeDate(stated.replace(/(\d)(?:st|nd|rd|th)\b/i, "$1")) : "";
      if (value) dates.push({ at: text.length, end: text.length + words.length, value });
    }
    text += `${words} `;
  }
  const near = new Set(
    dates.filter((d) => d.end >= headingStart - REACH && d.at <= headingEnd + REACH).map((d) => d.value),
  );
  const [date] = near;
  return near.size === 1 && date <= today.toISOString().slice(0, 10) ? date : "";
}
