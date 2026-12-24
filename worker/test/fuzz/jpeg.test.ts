/**
 * Fuzzing stripJpegMetadata — the hand-written marker walk behind ?strip=true.
 *
 * It reads bytes fetched from storage, so the contract under test is the one in
 * jpeg.ts's header comment: any input comes back either untouched (the very
 * same array) or as the same file minus its APP1/APP13 segments. It never
 * throws, never loops, and never returns a partial rewrite.
 */

import { describe, expect, it } from "vitest";

import { stripJpegMetadata } from "../../src/jpeg";
import { fc, FUZZ_TIMEOUT } from "./config";
import { JPEG_SEEDS } from "./jpeg-seeds";

const SOI = [0xff, 0xd8];
const EOI = [0xff, 0xd9];
const METADATA_MARKERS = [0xe1, 0xed];

function concat(parts: ArrayLike<number>[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reference model: the documented contract, restated independently of jpeg.ts
// ---------------------------------------------------------------------------

/** What the stripper must return: "unchanged", or the rewritten bytes. */
function model(bytes: Uint8Array): Uint8Array | "unchanged" {
  const n = bytes.length;
  if (n < 2 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return "unchanged";

  const kept: Uint8Array[] = [bytes.subarray(0, 2)];
  let dropped = 0;
  let segmentStart = 2;
  const finish = () => (dropped === 0 ? "unchanged" : concat(kept));

  while (segmentStart < n) {
    // 0xFF, any number of 0xFF fill bytes, then the marker code.
    let code = segmentStart;
    if (bytes[code] !== 0xff) return "unchanged";
    while (code < n && bytes[code] === 0xff) code += 1;
    if (code === n) return "unchanged";
    const marker = bytes[code];
    const afterMarker = code + 1;

    const standalone = marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9);
    if (standalone) {
      kept.push(bytes.subarray(segmentStart, afterMarker));
      if (marker === 0xd9) return finish();
      segmentStart = afterMarker;
      continue;
    }

    if (afterMarker + 2 > n) return "unchanged";
    const length = bytes[afterMarker] * 256 + bytes[afterMarker + 1];
    const segmentEnd = afterMarker + length;
    if (length < 2 || segmentEnd > n) return "unchanged";

    if (marker === 0xda) {
      kept.push(bytes.subarray(segmentStart));
      return finish();
    }
    if (METADATA_MARKERS.includes(marker)) dropped += 1;
    else kept.push(bytes.subarray(segmentStart, segmentEnd));
    segmentStart = segmentEnd;
  }
  return finish();
}

/** Every property that must hold for any input whatsoever. */
function checkAnyInput(input: Uint8Array): void {
  const before = input.slice();
  const out = stripJpegMetadata(input);

  // The input is never modified in place.
  expect(input).toEqual(before);

  const expected = model(input);
  if (expected === "unchanged") {
    // Same array, not a copy: index.ts relies on nothing being rewritten.
    expect(out).toBe(input);
    return;
  }
  expect(out).not.toBe(input);
  expect(out).toEqual(expected);
  // Stripping only ever removes bytes, and what is left is still a JPEG.
  expect(out.length).toBeLessThan(input.length);
  expect([out[0], out[1]]).toEqual(SOI);
  // Nothing is left to remove on a second pass.
  expect(stripJpegMetadata(out)).toBe(out);
}

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

const anyByte = fc.integer({ min: 0, max: 255 });

/** Marker codes weighted toward the ones the walk treats specially. */
const markerCode = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom(0xe1, 0xed) },
  { weight: 4, arbitrary: fc.constantFrom(0xe0, 0xe2, 0xee, 0xfe, 0xdb, 0xc0, 0xc2, 0xc4, 0xdd) },
  { weight: 2, arbitrary: fc.constantFrom(0xd8, 0xd9, 0xda, 0x01, 0xd0, 0xd7, 0x00, 0xff) },
  { weight: 1, arbitrary: anyByte },
);

/** Bytes that look like a marker stream: lots of 0xFF, marker codes and lengths. */
const markerSoup = fc
  .array(
    fc.oneof(
      { weight: 3, arbitrary: fc.constant([0xff]) },
      { weight: 3, arbitrary: markerCode.map((m) => [0xff, m]) },
      { weight: 2, arbitrary: fc.tuple(anyByte, anyByte).map(([hi, lo]) => [hi % 2, lo]) },
      { weight: 2, arbitrary: fc.array(anyByte, { maxLength: 8 }) },
    ),
    { maxLength: 40 },
  )
  .map((chunks) => concat([SOI, ...chunks]));

interface Segment {
  marker: number;
  payload: Uint8Array;
  fill: number;
}

function encodeSegment({ marker, payload, fill }: Segment, length = payload.length + 2): Uint8Array {
  return concat([[0xff], new Array<number>(fill).fill(0xff), [marker, length >> 8, length & 0xff], payload]);
}

/** A segment with a correct length field, as an encoder writes it. */
const segment = (marker: fc.Arbitrary<number>): fc.Arbitrary<Segment> =>
  fc.record({
    marker,
    payload: fc.uint8Array({ maxLength: 96 }),
    fill: fc.oneof({ weight: 5, arbitrary: fc.constant(0) }, { weight: 1, arbitrary: fc.integer({ min: 1, max: 3 }) }),
  });

const metadataSegment = segment(fc.constantFrom(...METADATA_MARKERS));

/** Segments that are not metadata, not standalone, and not the start of a scan. */
const otherSegment = segment(
  fc.oneof(
    fc.constantFrom(0xe0, 0xe2, 0xee, 0xfe, 0xdb, 0xc0, 0xc2, 0xc4, 0xdd),
    anyByte.filter((m) => m >= 0x02 && m <= 0xcf),
  ),
);

/**
 * A well-formed JPEG as [input, input without its metadata segments, number of
 * metadata segments]: SOI, header segments, a scan whose entropy-coded data
 * may itself contain marker-like bytes, EOI, and optionally trailing bytes.
 */
const wellFormedJpeg = fc
  .record({
    header: fc.array(
      fc.oneof(
        metadataSegment.map((s) => ({ metadata: true, bytes: encodeSegment(s) })),
        otherSegment.map((s) => ({ metadata: false, bytes: encodeSegment(s) })),
        // Standalone markers carry no length: TEM, RSTn, a nested SOI.
        fc.constantFrom(0x01, 0xd0, 0xd7, 0xd8).map((m) => ({ metadata: false, bytes: Uint8Array.of(0xff, m) })),
      ),
      { maxLength: 12 },
    ),
    scanHeader: fc.uint8Array({ maxLength: 12 }),
    scanData: fc.array(
      fc.oneof(fc.uint8Array({ maxLength: 24 }), fc.constantFrom([0xff, 0x00], [0xff, 0xe1, 0x00, 0x02], [0xff, 0xd0])),
      { maxLength: 8 },
    ),
    trailer: fc.uint8Array({ maxLength: 8 }),
  })
  .map(({ header, scanHeader, scanData, trailer }) => {
    const scan = concat([
      encodeSegment({ marker: 0xda, payload: scanHeader, fill: 0 }),
      ...scanData,
      EOI,
      trailer,
    ]);
    return {
      input: concat([SOI, ...header.map((s) => s.bytes), scan]),
      clean: concat([SOI, ...header.filter((s) => !s.metadata).map((s) => s.bytes), scan]),
      metadataSegments: header.filter((s) => s.metadata).length,
    };
  });

/** A segment stream where length fields may lie, and SOS/EOI may be missing. */
const brokenJpeg = fc
  .record({
    segments: fc.array(
      fc.tuple(
        segment(markerCode),
        fc.oneof(
          { weight: 4, arbitrary: fc.constant<number | null>(null) },
          { weight: 1, arbitrary: fc.constantFrom<number | null>(0, 1, 2, 3, 0xffff) },
          { weight: 1, arbitrary: fc.integer({ min: 0, max: 0xffff }) },
        ),
      ),
      { maxLength: 10 },
    ),
    tail: fc.constantFrom<number[]>(
      [],
      EOI,
      [0xff],
      [0xff, 0xff],
      [0xff, 0x01, ...EOI],
      [0xff, 0xda],
      [0xff, 0xda, 0x00],
      [0xff, 0xda, 0x00, 0x00],
      [0xff, 0xda, 0x00, 0x01],
      [0xff, 0xda, 0x00, 0x02],
      [0xff, 0xe1, 0x00],
    ),
    cut: fc.option(fc.nat(), { nil: null }),
  })
  .map(({ segments, tail, cut }) => {
    const bytes = concat([
      SOI,
      ...segments.map(([s, length]) => encodeSegment(s, length ?? s.payload.length + 2)),
      tail,
    ]);
    return cut === null ? bytes : bytes.subarray(0, cut % (bytes.length + 1));
  });

type Mutation =
  | { kind: "set"; at: number; value: number }
  | { kind: "truncate"; at: number }
  | { kind: "delete"; at: number; count: number }
  | { kind: "duplicate"; at: number; count: number }
  | { kind: "insert"; at: number; bytes: number[] };

const mutation: fc.Arbitrary<Mutation> = fc.oneof(
  fc.record({
    kind: fc.constant("set" as const),
    at: fc.nat(),
    value: fc.oneof(anyByte, fc.constantFrom(0x00, 0xff, 0xd8, 0xd9, 0xda, 0xe1, 0xed)),
  }),
  fc.record({ kind: fc.constant("truncate" as const), at: fc.nat() }),
  fc.record({ kind: fc.constant("delete" as const), at: fc.nat(), count: fc.integer({ min: 1, max: 64 }) }),
  fc.record({ kind: fc.constant("duplicate" as const), at: fc.nat(), count: fc.integer({ min: 1, max: 64 }) }),
  fc.record({
    kind: fc.constant("insert" as const),
    at: fc.nat(),
    bytes: fc.oneof(fc.array(anyByte, { minLength: 1, maxLength: 8 }), markerCode.map((m) => [0xff, m])),
  }),
);

function mutate(seed: Uint8Array, mutations: Mutation[]): Uint8Array {
  let bytes: Uint8Array = seed.slice();
  for (const m of mutations) {
    const at = bytes.length === 0 ? 0 : m.at % bytes.length;
    switch (m.kind) {
      case "set":
        if (bytes.length > 0) bytes[at] = m.value;
        break;
      case "truncate":
        bytes = bytes.slice(0, at);
        break;
      case "delete":
        bytes = concat([bytes.subarray(0, at), bytes.subarray(at + m.count)]);
        break;
      case "duplicate":
        bytes = concat([bytes.subarray(0, at + m.count), bytes.subarray(at)]);
        break;
      case "insert":
        bytes = concat([bytes.subarray(0, at), m.bytes, bytes.subarray(at)]);
        break;
    }
  }
  return bytes;
}

/** A real encoder's JPEG with a handful of byte-level mutations applied. */
const mutatedSeed = fc
  .tuple(fc.constantFrom(...JPEG_SEEDS.values()), fc.array(mutation, { minLength: 1, maxLength: 6 }))
  .map(([seed, mutations]) => mutate(seed, mutations));

/** Marker codes of the header segments, up to and including SOS or EOI. */
function headerMarkers(bytes: Uint8Array): number[] {
  const markers: number[] = [];
  let i = 2;
  while (i + 3 < bytes.length && bytes[i] === 0xff) {
    while (bytes[i] === 0xff) i += 1;
    const marker = bytes[i];
    markers.push(marker);
    if (marker === 0xda || marker === 0xd9) break;
    i += 1 + bytes[i + 1] * 256 + bytes[i + 2];
  }
  return markers;
}

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

describe("fuzz: stripJpegMetadata", () => {
  it("seed corpus: every seed parses, and only the ones with metadata are rewritten", () => {
    const rewritten: string[] = [];
    for (const [name, seed] of JPEG_SEEDS) {
      checkAnyInput(seed);
      const out = stripJpegMetadata(seed);
      if (out !== seed) rewritten.push(name);
      expect(headerMarkers(out).at(-1), name).toBe(0xda);
      expect(headerMarkers(out).filter((m) => METADATA_MARKERS.includes(m)), name).toEqual([]);
    }
    expect(rewritten.sort()).toEqual(["baselineExifGpsIcc", "cmykAdobeIptc", "progressiveExifXmp"]);
  });

  it("arbitrary bytes come back untouched or correctly rewritten, never an exception", { timeout: FUZZ_TIMEOUT }, async () => {
    await fc.assert(fc.property(fc.uint8Array({ maxLength: 256 }), checkAnyInput));
  });

  it("marker-shaped garbage after SOI is handled the same way", { timeout: FUZZ_TIMEOUT }, async () => {
    await fc.assert(fc.property(markerSoup, checkAnyInput));
  });

  it("segment streams with lying length fields and missing terminators", { timeout: FUZZ_TIMEOUT }, async () => {
    await fc.assert(fc.property(brokenJpeg, checkAnyInput));
  });

  it("mutated real JPEGs", { timeout: FUZZ_TIMEOUT }, async () => {
    await fc.assert(fc.property(mutatedSeed, checkAnyInput));
  });

  it("a well-formed JPEG loses exactly its APP1/APP13 segments and nothing else", { timeout: FUZZ_TIMEOUT }, async () => {
    await fc.assert(
      fc.property(wellFormedJpeg, ({ input, clean, metadataSegments }) => {
        const out = stripJpegMetadata(input);
        if (metadataSegments === 0) {
          expect(out).toBe(input);
          return;
        }
        // Byte-for-byte: every other segment, its fill bytes, the scan (even
        // where it contains marker-like bytes) and anything after EOI survive.
        expect(out).toEqual(clean);
        expect(headerMarkers(out).filter((m) => METADATA_MARKERS.includes(m))).toEqual([]);
        checkAnyInput(input);
      }),
    );
  });
});
