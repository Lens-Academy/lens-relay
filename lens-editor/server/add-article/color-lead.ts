import { JSDOM } from "jsdom";

/**
 * Markdown keeps no colour, so turndown (and the fallback table cells in
 * extract.ts) drop it without a trace. That is fine for decoration, but a table
 * whose legend reads "green = most credible, red = least" loses its content.
 * When the article's own words mention colour, list what the source coloured,
 * so the reviewer can put it into words.
 */

const HUE = "red|green|blue|yellow|orange|purple|pink|gr[ae]y";
/** The article's text speaks of colour, shading or highlighting. */
const COLOR_TALK = new RegExp(
  String.raw`\bcolou?r[- ]?(?:scale|cod(?:e|ed|ing)|key)\b|\bcolou?red\b|\bshad(?:ed|ing)\b|\bhighlighted\b|` +
    String.raw`\b(?:${HUE})\s*(?:=|(?:means?|indicates?|denotes?|represents?|cells?|rows?|columns?|text)\b)|\bin (?:${HUE})\b`,
  "i",
);

/** Inline colour, LaTeXML's (arXiv HTML) included. */
const COLOR_STYLE = /(?:^|;)\s*(?:background(?:-color)?|color|--ltx-[bf]g-color)\s*:\s*([^;]+)/gi;
/** Not a colour a reader would notice, or one only a stylesheet knows. */
const PLAIN = /^(?:#0{3,8}|#f{3,8}|black|white|none|transparent|inherit|initial|unset|currentcolor|rgba?\((?:0, ?0, ?0|255, ?255, ?255)\b.*|.*(?:var|light-dark|url|gradient)\(.*)$/i;

/** Only a plain colour value goes into the reviewer's prompt: the attribute is
 *  the page's own text and could otherwise carry instructions. */
const COLOR_VALUE = /^(?:#[0-9a-f]{3,8}|[a-z]{3,20}|(?:rgb|hsl)a?\([\d.,%/ ]{1,40}\))$/i;

const MAX_LEAD_ITEMS = 60;

const squash = (text: string) => text.replace(/\s+/g, " ").trim();
const letters = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, "");

function colorsOf(el: Element): string[] {
  const colors = [...(el.getAttribute("style") || "").matchAll(COLOR_STYLE)].map((m) => m[1]);
  colors.push(el.getAttribute("bgcolor") || "", (el.nodeName === "FONT" && el.getAttribute("color")) || "");
  return [...new Set(colors.map((c) => c.replace(/!important/i, "").trim()))].filter((c) => COLOR_VALUE.test(c) && !PLAIN.test(c));
}

/** The coloured passages of `html` that `body` (Markdown) kept without their
 *  colour, as `"text": colour`; a table cell is named by its row's first cell too.
 *  Empty when `body` never mentions colour. */
export function lostColors(html: string | undefined, body: string): string[] {
  const words = body.replace(/\]\([^)]*\)/g, "]").replace(/<\/?[a-z][^<>]*>/gi, " ");
  if (!html || !COLOR_TALK.test(words)) return [];
  const kept = letters(words);
  const found = new Set<string>();
  for (const el of new JSDOM(html).window.document.body.querySelectorAll("[style], [bgcolor], font[color]")) {
    if (el.closest("nav, header, footer, aside, button, a, svg, pre")) continue;
    // A colour the element around it already has says nothing new.
    const around = el.parentElement?.closest("[style], [bgcolor]");
    const colors = colorsOf(el).filter((color) => !around || !colorsOf(around).includes(color));
    const text = squash(el.textContent || "");
    // Text the article does not hold is page chrome.
    if (colors.length === 0 || !letters(text) || !kept.includes(letters(text).slice(0, 40))) continue;
    const rowName = squash(el.closest("tr")?.firstElementChild?.textContent || "");
    const row = rowName && !rowName.startsWith(text) ? ` (row ${JSON.stringify(rowName.slice(0, 60))})` : "";
    found.add(`${JSON.stringify(text.slice(0, 80))}${row}: ${colors.join(", ")}`);
  }
  return [...found];
}

/** The reviewer's lead for `lostColors` hits, or "" when there are none. */
export function lostColorsLead(items: string[]): string {
  if (items.length === 0) return "";
  const listed = items.slice(0, MAX_LEAD_ITEMS).map((item) => `- ${item}`);
  if (items.length > listed.length) listed.push(`- …and ${items.length - listed.length} more`);
  return `LEAD from the importer: the article mentions colour, and Markdown lost the colour of these passages (quoted from the page):
${listed.join("\n")}
Where the reader needs a colour to follow the article (a legend, "the shaded cells"), write it in front of the passage as a square, for example "🟩 ", and say once, where the article explains its colours, which word each square stands for. Leave decoration out, and never guess a colour.`;
}
