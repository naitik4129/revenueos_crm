/**
 * An email's HTML -> clean plain text, to show a sent campaign email in the CRM. The result is only
 * ever shown as text (never rendered as HTML), so it must read well, not be safe markup.
 * Paragraphs, divs, headings, table rows and lists are separated by a blank line, list items start a
 * line ("- "); <br> is a newline; a link
 * keeps its address after the label; head/style/script and comments are dropped; entities are
 * decoded in one pass (so "&amp;lt;" stays "&lt;").
 */
const NAMED: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] !== "#") return NAMED[entity.toLowerCase()] ?? match;
    const code = /^#x/i.test(entity) ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

const stripTags = (html: string) => html.replace(/<[^>]*>/g, "");

export function htmlToText(html: string): string {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(head|style|script|title)\b[\s\S]*?<\/\1\s*>/gi, "")
    // Source line breaks are only spaces in HTML; the tags below decide where lines end.
    .replace(/\s+/g, " ")
    .replace(/<a\b[^>]*?\shref\s*=\s*["']?(https?:[^"'\s>]+)["']?[^>]*>([\s\S]*?)<\/a\s*>/gi, (_m, href: string, label: string) => {
      const plain = decodeEntities(stripTags(label)).trim();
      const url = decodeEntities(href);
      return !plain || plain === url ? url : `${label} (${url})`;
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    // </li> is left out: the next <li> (or the list's end) already starts a new line.
    .replace(/<\/(p|div|h[1-6]|tr|table|ul|ol|blockquote)\s*>/gi, "\n\n");
  return decodeEntities(stripTags(text))
    .replace(/[^\S\n]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
