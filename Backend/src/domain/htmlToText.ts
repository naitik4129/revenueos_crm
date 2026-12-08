/**
 * An email's HTML -> clean plain text, to show a sent campaign email in the CRM. The result is only
 * ever shown as text (never rendered as HTML), so it must read well, not be safe markup.
 * Elements hidden from the reader (display:none / mso-hide:all / max-height:0, e.g. the preheader)
 * are dropped. Paragraphs, divs, headings, table rows and lists are separated by a blank line, list
 * items start a line ("- "); <br> is a newline; a link keeps its address after the label;
 * head/style/script and comments are dropped; entities are decoded in one pass (so "&amp;lt;" stays
 * "&lt;"); invisible characters (zero-width, BOM, soft hyphen) are removed.
 */
// shortcut: the named entities emails actually use, not all ~2,200 of HTML5 (no dependency for it);
// an unknown name stays as written. Add names here if one shows up in a body.
const NAMED: Record<string, string> = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  zwnj: "‌", zwj: "‍", ZeroWidthSpace: "​", NoBreak: "⁠", shy: "­", ensp: " ", emsp: " ", thinsp: " ",
  ndash: "–", mdash: "—", hellip: "…", bull: "•", middot: "·", lsquo: "‘", rsquo: "’", sbquo: "‚",
  ldquo: "“", rdquo: "”", bdquo: "„", laquo: "«", raquo: "»", lsaquo: "‹", rsaquo: "›",
  copy: "©", reg: "®", trade: "™", deg: "°", plusmn: "±", times: "×", divide: "÷", micro: "µ",
  para: "¶", sect: "§", dagger: "†", Dagger: "‡", permil: "‰", prime: "′", Prime: "″",
  euro: "€", pound: "£", yen: "¥", cent: "¢", curren: "¤", iexcl: "¡", iquest: "¿",
  frac12: "½", frac14: "¼", frac34: "¾", sup1: "¹", sup2: "²", sup3: "³", ordf: "ª", ordm: "º",
  larr: "←", rarr: "→", uarr: "↑", darr: "↓", harr: "↔", check: "✓", hearts: "♥", star: "☆",
  agrave: "à", aacute: "á", acirc: "â", atilde: "ã", auml: "ä", aring: "å", aelig: "æ", ccedil: "ç",
  egrave: "è", eacute: "é", ecirc: "ê", euml: "ë", igrave: "ì", iacute: "í", icirc: "î", iuml: "ï",
  ntilde: "ñ", ograve: "ò", oacute: "ó", ocirc: "ô", otilde: "õ", ouml: "ö", oslash: "ø",
  ugrave: "ù", uacute: "ú", ucirc: "û", uuml: "ü", yacute: "ý", yuml: "ÿ", szlig: "ß",
  Agrave: "À", Aacute: "Á", Acirc: "Â", Atilde: "Ã", Auml: "Ä", Aring: "Å", AElig: "Æ", Ccedil: "Ç",
  Egrave: "È", Eacute: "É", Ecirc: "Ê", Euml: "Ë", Igrave: "Ì", Iacute: "Í", Icirc: "Î", Iuml: "Ï",
  Ntilde: "Ñ", Ograve: "Ò", Oacute: "Ó", Ocirc: "Ô", Otilde: "Õ", Ouml: "Ö", Oslash: "Ø",
  Ugrave: "Ù", Uacute: "Ú", Ucirc: "Û", Uuml: "Ü", Yacute: "Ý",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, entity: string) => {
    // Names are case-sensitive (&Eacute; vs &eacute;); &NBSP; and friends still read as meant.
    if (entity[0] !== "#") return NAMED[entity] ?? NAMED[entity.toLowerCase()] ?? match;
    const code = /^#x/i.test(entity) ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

const stripTags = (html: string) => html.replace(/<[^>]*>/g, "");

// Zero-width space / non-joiner / joiner, word joiner, BOM, combining grapheme joiner, soft hyphen.
const INVISIBLE = /[​-‍⁠﻿͏­]/g;
const HIDDEN_STYLE = /(?:^|;)\s*(?:display\s*:\s*none|mso-hide\s*:\s*all|max-height\s*:\s*0(?:px|em|rem|%)?)\s*(?:!important\s*)?(?:;|$)/i;
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

/** Removes each element whose inline style hides it, with everything inside (nested same tags counted). */
function dropHidden(html: string): string {
  const open = /<([a-z][a-z0-9]*)\b([^>]*)>/gi;
  let out = "";
  let from = 0;
  let m: RegExpExecArray | null;
  while ((m = open.exec(html))) {
    const [tag, name, attrs] = m as unknown as [string, string, string];
    const style = attrs.match(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
    if (!style || !HIDDEN_STYLE.test(style[1] ?? style[2] ?? "")) continue;
    let end = open.lastIndex; // a void or self-closed element: just the tag
    if (!VOID.has(name.toLowerCase()) && !tag.endsWith("/>")) {
      const same = new RegExp(`<(/?)${name}\\b[^>]*>`, "gi");
      same.lastIndex = open.lastIndex;
      let depth = 1;
      let s: RegExpExecArray | null;
      while (depth && (s = same.exec(html))) depth += s[1] ? -1 : s[0].endsWith("/>") ? 0 : 1;
      // Never closed: drop only the tag rather than hide the rest of the email.
      if (!depth) end = same.lastIndex;
    }
    out += html.slice(from, m.index);
    from = open.lastIndex = end;
  }
  return out + html.slice(from);
}

export function htmlToText(html: string): string {
  const text = dropHidden(
    html.replace(/<!--[\s\S]*?-->/g, "").replace(/<(head|style|script|title)\b[\s\S]*?<\/\1\s*>/gi, ""),
  )
    // Source line breaks are only spaces in HTML; the tags below decide where lines end.
    .replace(/\s+/g, " ")
    .replace(/<a\b[^>]*?\shref\s*=\s*["']?(https?:[^"'\s>]+)["']?[^>]*>([\s\S]*?)<\/a\s*>/gi, (_m, href: string, label: string) => {
      const plain = decodeEntities(stripTags(label)).replace(INVISIBLE, "").trim();
      const url = decodeEntities(href);
      return !plain || plain === url ? url : `${label} (${url})`;
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    // </li> is left out: the next <li> (or the list's end) already starts a new line.
    .replace(/<\/(p|div|h[1-6]|tr|table|ul|ol|blockquote)\s*>/gi, "\n\n");
  return decodeEntities(stripTags(text))
    .replace(INVISIBLE, "")
    .replace(/[^\S\n]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
