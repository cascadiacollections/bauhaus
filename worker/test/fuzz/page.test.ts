/**
 * Fuzzing the day viewer's renderer (src/page.ts).
 *
 * The page prints the same metadata the feed does, into HTML that browsers
 * render on the Worker's own origin. The properties: any metadata and any
 * place in the archive render to a page the strict reader accepts, with
 * exactly the template's structure; metadata adds no element and no link
 * other than an absolute http(s) one; and the picker is bounded by the
 * archive it was given.
 */

import { describe, expect, it } from "vitest";

import { archivePosition, renderDayPage, renderMissingPage } from "../../src/page";
import { fc, FUZZ_TIMEOUT } from "./config";
import { parsePage, type Element } from "./markup";
import { date, metadataFor } from "./metadata-arbitraries";

const ORIGIN = "https://bauhaus.example";

/** A sorted, non-empty archive and a day in it. */
const archiveWithDay = fc
  .uniqueArray(date, { minLength: 1, maxLength: 8 })
  .map((dates) => dates.sort())
  .chain((dates) => fc.tuple(fc.constant(dates), fc.constantFrom(...dates)));

/** Same, but the day may be anywhere: in the archive, in a gap, or outside it. */
const archiveWithAnyDay = fc
  .uniqueArray(date, { minLength: 1, maxLength: 8 })
  .map((dates) => dates.sort())
  .chain((dates) => fc.tuple(fc.constant(dates), fc.oneof(fc.constantFrom(...dates), date)));

const named = (elements: Element[], name: string) => elements.filter((e) => e.name === name);

/** Every href is a site path (fixed by the template) or an absolute http(s) URL. */
function assertSafeLinks(elements: Element[]): void {
  for (const a of named(elements, "a")) {
    const href = a.attributes.href;
    if (href.startsWith("/")) {
      expect(href, "site paths are the template's own").toMatch(/^\/(\?date=\d{4}-\d{2}-\d{2}|api\/[\w./-]*)?$/);
    } else {
      expect(href).toMatch(/^https?:\/\//);
      expect(["http:", "https:"]).toContain(new URL(href).protocol);
    }
  }
  for (const link of named(elements, "link")) expect(link.attributes.href).toMatch(/^(https:\/\/|\/api\/feed\.atom$)/);
}

describe("fuzz: day viewer", () => {
  it("any metadata renders a well-formed page with the template's structure", { timeout: FUZZ_TIMEOUT }, async () => {
    await fc.assert(
      fc.property(
        archiveWithDay.chain(([dates, day]) => fc.tuple(fc.constant(dates), fc.constant(day), metadataFor(day))),
        ([dates, day, meta]) => {
          const position = archivePosition(dates, day)!;
          const page = parsePage(renderDayPage(day, meta, position, ORIGIN));

          // One of each landmark and heading, and the one image is the day's.
          for (const name of ["head", "title", "style", "body", "header", "nav", "main", "footer", "h1", "img", "form", "input"]) {
            expect(named(page, name), name).toHaveLength(1);
          }
          expect(named(page, "img")[0].attributes.src).toBe(`/api/${day}`);
          expect(named(page, "img")[0].attributes.alt).not.toBe("");
          assertSafeLinks(page);

          // The picker is bounded by the archive and starts on the day shown.
          expect(named(page, "input")[0].attributes).toMatchObject({
            min: dates[0],
            max: dates[dates.length - 1],
            value: day,
          });
          // Neighbours are published days, on the right side of this one.
          const rel = Object.fromEntries(
            named(page, "a").filter((a) => a.attributes.rel).map((a) => [a.attributes.rel, a.attributes.href.slice(7)]),
          );
          if (rel.prev !== undefined) expect(dates.includes(rel.prev) && rel.prev < day).toBe(true);
          if (rel.next !== undefined) expect(dates.includes(rel.next) && rel.next > day).toBe(true);
          expect(rel.prev === undefined).toBe(day === dates[0]);
          expect(rel.next === undefined).toBe(day === dates[dates.length - 1]);
        },
      ),
    );
  });

  it("a day anywhere relative to the archive gets a well-formed 404 page with its nearest days", { timeout: FUZZ_TIMEOUT }, async () => {
    await fc.assert(
      fc.property(archiveWithAnyDay, ([dates, day]) => {
        const position = archivePosition(dates, day)!;
        const page = parsePage(renderMissingPage(day, position, "missing"));
        expect(named(page, "h1")).toHaveLength(1);
        expect(named(page, "img")).toHaveLength(0);
        expect(named(page, "input")[0].attributes).not.toHaveProperty("value");
        assertSafeLinks(page);

        const before = dates.filter((d) => d < day);
        const after = dates.filter((d) => d > day);
        expect(position.prev).toBe(before.at(-1));
        expect(position.next).toBe(after[0]);
      }),
    );
  });
});
