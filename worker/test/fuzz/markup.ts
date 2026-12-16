/**
 * Strict readers for the two kinds of markup the feed emits, for the fuzz tests.
 *
 * Both accept only the subset the feed is allowed to produce and throw on
 * anything else, which makes them stricter than a feed reader's parser: a raw
 * "<" or "&", a control character, an unquoted attribute or an unexpected
 * construct (CDATA, comments, processing instructions) is an error here even
 * where a lenient parser would recover.
 */

export interface Element {
  name: string;
  attributes: Record<string, string>;
  children: Element[];
  /** Concatenated, entity-decoded character data directly inside this element. */
  text: string;
}

/** The XML 1.0 `Char` production: what a document may contain at all. */
function isXmlChar(codePoint: number): boolean {
  return (
    codePoint === 0x9 ||
    codePoint === 0xa ||
    codePoint === 0xd ||
    (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
    (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
    (codePoint >= 0x10000 && codePoint <= 0x10ffff)
  );
}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const HTML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };

const NAME = /[A-Za-z_][A-Za-z0-9_:.-]*/y;

class Reader {
  at = 0;
  constructor(
    readonly source: string,
    private readonly entities: Record<string, string>,
  ) {}

  fail(message: string): never {
    throw new Error(`${message} at offset ${this.at}: ${JSON.stringify(this.source.slice(this.at, this.at + 40))}`);
  }

  peek(literal: string): boolean {
    return this.source.startsWith(literal, this.at);
  }

  take(literal: string): boolean {
    if (!this.peek(literal)) return false;
    this.at += literal.length;
    return true;
  }

  expect(literal: string): void {
    if (!this.take(literal)) this.fail(`expected ${JSON.stringify(literal)}`);
  }

  name(): string {
    NAME.lastIndex = this.at;
    const match = NAME.exec(this.source);
    if (!match) this.fail("expected a name");
    this.at += match[0].length;
    return match[0];
  }

  space(): boolean {
    const start = this.at;
    while (" \t\r\n".includes(this.source[this.at] ?? "x")) this.at += 1;
    return this.at > start;
  }

  /** "&name;" at the cursor, decoded. Only the entities the feed is allowed to use. */
  reference(): string {
    this.expect("&");
    const end = this.source.indexOf(";", this.at);
    const name = end === -1 ? "" : this.source.slice(this.at, end);
    if (!Object.hasOwn(this.entities, name)) this.fail("unknown or unterminated entity");
    this.at = end + 1;
    return this.entities[name];
  }

  /** Character data up to (not including) any of `stop`, with references decoded. */
  text(stop: string): string {
    let out = "";
    while (this.at < this.source.length && !stop.includes(this.source[this.at])) {
      if (this.source[this.at] === "&") out += this.reference();
      else out += this.source[this.at++];
    }
    return out;
  }

  attributes(): Record<string, string> {
    const attributes: Record<string, string> = {};
    while (this.space() && !this.peek(">") && !this.peek("/>")) {
      const name = this.name();
      if (Object.hasOwn(attributes, name)) this.fail(`duplicate attribute ${name}`);
      this.expect('="');
      const value = this.text('"<');
      this.expect('"');
      attributes[name] = value;
    }
    return attributes;
  }
}

/**
 * Parses a whole XML document: the declaration, then exactly one root element
 * made of elements, attributes, text and the five predefined entities.
 */
export function parseXml(source: string): Element {
  for (const char of source) {
    if (!isXmlChar(char.codePointAt(0)!)) {
      throw new Error(`character U+${char.codePointAt(0)!.toString(16).toUpperCase()} is not allowed in XML`);
    }
  }
  // Literal "]]>" may not appear in character data. Nothing here has a reason
  // to write it anywhere, so it is rejected outright.
  if (source.includes("]]>")) throw new Error('literal "]]>" in the document');
  const reader = new Reader(source, XML_ENTITIES);
  reader.expect('<?xml version="1.0" encoding="utf-8"?>');
  reader.space();

  const element = (): Element => {
    reader.expect("<");
    const name = reader.name();
    const node: Element = { name, attributes: reader.attributes(), children: [], text: "" };
    if (reader.take("/>")) return node;
    reader.expect(">");
    for (;;) {
      node.text += reader.text("<");
      if (reader.at >= reader.source.length) reader.fail(`<${name}> is never closed`);
      if (reader.take("</")) {
        if (reader.name() !== name) reader.fail(`mismatched end tag for <${name}>`);
        reader.space();
        reader.expect(">");
        return node;
      }
      if (reader.peek("<!") || reader.peek("<?")) reader.fail("unexpected markup declaration");
      node.children.push(element());
    }
  };

  const root = element();
  reader.space();
  if (reader.at !== source.length) reader.fail("content after the root element");
  return root;
}

const HTML_VOID = new Set(["img", "input", "meta", "link"]);

/**
 * Parses an HTML fragment made only of `allowed` elements with double-quoted
 * attributes and escaped text, and returns every element in document order.
 */
export function parseHtmlFragment(source: string, allowed: ReadonlySet<string>): Element[] {
  const reader = new Reader(source, HTML_ENTITIES);
  const all: Element[] = [];
  const open: Element[] = [];

  while (reader.at < source.length) {
    const text = reader.text("<>");
    if (open.length > 0) open[open.length - 1].text += text;
    if (reader.at >= source.length) break;
    if (reader.peek(">")) reader.fail('unescaped ">"');

    if (reader.take("</")) {
      const name = reader.name();
      if (open.pop()?.name !== name) reader.fail(`unbalanced </${name}>`);
      reader.expect(">");
      continue;
    }
    reader.expect("<");
    const name = reader.name();
    if (!allowed.has(name)) reader.fail(`<${name}> is not an element the feed emits`);
    const node: Element = { name, attributes: reader.attributes(), children: [], text: "" };
    reader.expect(">");
    all.push(node);
    open[open.length - 1]?.children.push(node);
    if (!HTML_VOID.has(name)) open.push(node);
  }
  if (open.length > 0) reader.fail(`<${open[open.length - 1].name}> is never closed`);
  return all;
}

/** Every element the day viewer (src/page.ts) writes inside <html>. */
export const PAGE_ELEMENTS = new Set([
  "head", "meta", "title", "link", "style", "body", "div", "header", "p", "a", "nav", "form", "label",
  "input", "button", "span", "main", "h1", "cite", "time", "figure", "img", "figcaption", "dl", "dt",
  "dd", "footer",
]);

/**
 * Parses a whole day-viewer page: the doctype, then `<html lang="en">` holding
 * only PAGE_ELEMENTS, with the same strictness as parseHtmlFragment. Returns
 * the root's elements in document order.
 */
export function parsePage(source: string): Element[] {
  const prefix = '<!doctype html>\n<html lang="en">\n';
  const suffix = "\n</html>\n";
  if (!source.startsWith(prefix)) throw new Error("page does not start with the doctype and <html lang>");
  if (!source.endsWith(suffix)) throw new Error("page does not end with </html>");
  return parseHtmlFragment(source.slice(prefix.length, -suffix.length), PAGE_ELEMENTS);
}
