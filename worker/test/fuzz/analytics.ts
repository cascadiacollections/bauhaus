/**
 * writeDataPoint() with the checks the production runtime makes.
 *
 * workerd (src/workerd/api/analytics-engine-impl.c++) throws a TypeError for a
 * data point past any of Analytics Engine's limits, and the Worker turns an
 * uncaught throw into a 503. A vi.fn() that accepts anything hid that: a
 * report whose page URL had a long host passed every test and failed in
 * production. Local `wrangler dev` does not check either.
 */

const MAX_BLOBS = 20;
const MAX_DOUBLES = 20;
const MAX_INDEXES = 1;
const MAX_INDEX_BYTES = 96;
const MAX_BLOB_BYTES_TOTAL = 16_384;

const utf8 = new TextEncoder();

function size(value: ArrayBuffer | string | null | undefined): number {
  if (value === null || value === undefined) return 0;
  return typeof value === "string" ? utf8.encode(value).byteLength : value.byteLength;
}

export function checkDataPoint(point: AnalyticsEngineDataPoint): void {
  const blobs = point.blobs ?? [];
  const doubles = point.doubles ?? [];
  const indexes = point.indexes ?? [];
  if (indexes.length > MAX_INDEXES) throw new TypeError(`Maximum of ${MAX_INDEXES} indexes supported.`);
  if (doubles.length > MAX_DOUBLES) throw new TypeError(`Maximum of ${MAX_DOUBLES} doubles supported.`);
  if (blobs.length > MAX_BLOBS) throw new TypeError(`Maximum of ${MAX_BLOBS} blobs supported.`);
  if (indexes.length === 1 && size(indexes[0]) > MAX_INDEX_BYTES) {
    throw new TypeError(`Size of indexes[0] exceeds ${MAX_INDEX_BYTES} bytes).`);
  }
  if (blobs.reduce((n, b) => n + size(b), 0) > MAX_BLOB_BYTES_TOTAL) {
    throw new TypeError(`Cumulative size of blobs exceeds ${MAX_BLOB_BYTES_TOTAL} bytes).`);
  }
}
