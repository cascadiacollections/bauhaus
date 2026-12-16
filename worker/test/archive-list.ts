/**
 * A list() for hand-written test buckets: every day that has any object is a
 * published day, listed as its metadata key, the way the production adapter
 * lists dates.json. The date routes check the archive before a lookup, so a
 * bucket without list() would answer every dated request with a 503.
 */
export function listDaysOf(keys: () => Iterable<string>): (options?: R2ListOptions) => Promise<R2Objects> {
  return async (options?: R2ListOptions) => {
    const prefix = options?.prefix ?? "";
    const days = new Set<string>();
    for (const key of keys()) {
      const match = key.match(/^(?:originals|stylized|metadata|manifests)\/(\d{4}\/\d{2}\/\d{2})\./);
      if (match) days.add(`metadata/${match[1]}.json`);
    }
    const objects = [...days].sort().filter((key) => key.startsWith(prefix)).map((key) => ({ key }));
    return { objects, delimitedPrefixes: [], truncated: false } as unknown as R2Objects;
  };
}
