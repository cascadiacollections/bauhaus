/**
 * Fuzzing git-commit.ts: the hand-rolled Git object encoder, packfile writer
 * and pkt-line reader behind the daily history commit.
 *
 * Two directions are covered. What the Worker sends must be a pack a Git server
 * can accept: every object in it decodes, hashes to its own id, and the pushed
 * commit plus what the server already holds is exactly the old tree with the
 * new files written over it. And whatever the server answers — any bytes at
 * all — must end the push with a result or a described error, never a hang.
 *
 * The object encoding is checked against an independent implementation below.
 * test/history.test.ts pins that encoding to hashes produced by real Git.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { commitFiles } from "../../src/git-commit";
import { fc, FUZZ_TIMEOUT, runs } from "./config";

const REMOTE = "https://acct.artifacts.cloudflare.net/git/default/bauhaus-history.git";
const AUTHOR = { name: "bauhaus", email: "bauhaus@cascadiacollections.com" };
const NOW_MS = 1_750_000_000_000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// An independent model of Git's object format
// ---------------------------------------------------------------------------

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const fromHex = (hex: string) => Uint8Array.from({ length: hex.length / 2 }, (_, i) => parseInt(hex.substr(i * 2, 2), 16));

async function sha1(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
}

type ObjectType = "commit" | "tree" | "blob";
interface GitObject {
  type: ObjectType;
  body: Uint8Array;
}

async function objectId(type: ObjectType, body: Uint8Array): Promise<string> {
  return toHex(await sha1(concat([encoder.encode(`${type} ${body.byteLength}\0`), body])));
}

/** A directory: name → file bytes or subdirectory. */
type Dir = Map<string, Uint8Array | Dir>;

/** Writes one file, replacing whatever was at that path or in its way. */
function writeFile(root: Dir, path: string[], data: Uint8Array): void {
  let dir = root;
  for (const name of path.slice(0, -1)) {
    let next = dir.get(name);
    if (!(next instanceof Map)) {
      next = new Map();
      dir.set(name, next);
    }
    dir = next;
  }
  dir.set(path[path.length - 1], data);
}

function byteOrder(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < a.length && i < b.length; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

/**
 * Hashes `dir` bottom-up and returns its tree id. Every object goes into
 * `store`; `trees` records which tree sits at which directory path.
 */
async function hashDir(
  dir: Dir,
  store: Map<string, GitObject>,
  trees = new Map<string, string>(),
  path = "",
): Promise<string> {
  const rows: { key: Uint8Array; line: Uint8Array }[] = [];
  for (const [name, node] of dir) {
    const isDir = node instanceof Map;
    const id = isDir ? await hashDir(node, store, trees, `${path}${name}/`) : await objectId("blob", node);
    if (!isDir) store.set(id, { type: "blob", body: node });
    rows.push({
      // Git compares names bytewise, a directory as if it ended in "/".
      key: encoder.encode(isDir ? `${name}/` : name),
      line: concat([encoder.encode(`${isDir ? "40000" : "100644"} ${name}\0`), fromHex(id)]),
    });
  }
  rows.sort((a, b) => byteOrder(a.key, b.key));
  const body = concat(rows.map((r) => r.line));
  const id = await objectId("tree", body);
  store.set(id, { type: "tree", body });
  trees.set(path, id);
  return id;
}

/** Reads every file reachable from a tree id back out of an object store. */
function readFiles(treeId: string, store: Map<string, GitObject>, prefix = "", out = new Map<string, string>()) {
  const tree = store.get(treeId);
  if (!tree || tree.type !== "tree") throw new Error(`missing tree ${treeId} at "${prefix}"`);
  for (let i = 0; i < tree.body.length; ) {
    const nul = tree.body.indexOf(0, i);
    const [mode, ...nameParts] = decoder.decode(tree.body.subarray(i, nul)).split(" ");
    const name = nameParts.join(" ");
    const id = toHex(tree.body.subarray(nul + 1, nul + 21));
    i = nul + 21;
    if (mode === "40000") {
      readFiles(id, store, `${prefix}${name}/`, out);
    } else {
      const blob = store.get(id);
      if (!blob || blob.type !== "blob") throw new Error(`missing blob ${id} at "${prefix}${name}"`);
      out.set(`${prefix}${name}`, toHex(blob.body));
    }
  }
  return out;
}

function flatten(dir: Dir, prefix = "", out = new Map<string, string>()): Map<string, string> {
  for (const [name, node] of dir) {
    if (node instanceof Map) flatten(node, `${prefix}${name}/`, out);
    else out.set(`${prefix}${name}`, toHex(node));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reading the pushed packfile
// ---------------------------------------------------------------------------

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (const byte of bytes) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

async function inflate(bytes: Uint8Array): Promise<Uint8Array | null> {
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

const TYPE_NAMES: Record<number, ObjectType> = { 1: "commit", 2: "tree", 3: "blob" };

/**
 * Decodes a version 2 packfile into id → object.
 *
 * A pack does not record where each zlib stream ends, and the Web Streams
 * inflater cannot say how much input it consumed. The stream's last four bytes
 * are the Adler-32 of its content, though, and the content can only be one of
 * `expected`, so the end is found by looking for that checksum and then
 * inflating exactly that slice. An object that is not one of `expected`
 * therefore fails the decode, which is itself part of what is asserted.
 */
async function readPack(pack: Uint8Array, expected: GitObject[]): Promise<Map<string, GitObject>> {
  expect(decoder.decode(pack.subarray(0, 4))).toBe("PACK");
  const view = new DataView(pack.buffer, pack.byteOffset, pack.byteLength);
  expect(view.getUint32(4)).toBe(2);
  const count = view.getUint32(8);
  const end = pack.byteLength - 20;
  expect(toHex(pack.subarray(end))).toBe(toHex(await sha1(pack.subarray(0, end))));

  const objects = new Map<string, GitObject>();
  let offset = 12;
  for (let n = 0; n < count; n++) {
    let byte = pack[offset++];
    const type = TYPE_NAMES[(byte >> 4) & 7];
    let size = byte & 0x0f;
    for (let shift = 4; byte & 0x80; shift += 7) {
      byte = pack[offset++];
      size += (byte & 0x7f) * 2 ** shift;
    }
    expect(type, `object ${n} has an unknown type`).toBeDefined();

    let found: { body: Uint8Array; next: number } | null = null;
    for (const candidate of expected) {
      if (found || candidate.type !== type || candidate.body.byteLength !== size) continue;
      const sum = adler32(candidate.body);
      const trailer = [sum >>> 24, (sum >>> 16) & 0xff, (sum >>> 8) & 0xff, sum & 0xff];
      for (let at = offset + 2; at + 4 <= end && !found; at++) {
        if (trailer.some((b, i) => pack[at + i] !== b)) continue;
        const body = await inflate(pack.subarray(offset, at + 4));
        if (body && toHex(body) === toHex(candidate.body)) found = { body, next: at + 4 };
      }
    }
    if (!found) throw new Error(`pack object ${n} (${type}, ${size} bytes) is not one the commit needs`);
    objects.set(await objectId(type, found.body), { type, body: found.body });
    offset = found.next;
  }
  expect(offset, "bytes between the last object and the pack checksum").toBe(end);
  expect(objects.size, "the pack repeats an object").toBe(count);
  return objects;
}

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

const pkt = (s: string) => `${(encoder.encode(s).byteLength + 4).toString(16).padStart(4, "0")}${s}`;
const ACCEPTED = `${pkt("unpack ok\n")}${pkt("ok refs/heads/main\n")}0000`;

interface Head {
  hash: string;
  treeHash: string;
}

/** An Artifacts repo whose readTree serves `server`'s trees, in no useful order. */
function makeRepo(head: Head | null, server: Map<string, GitObject>): ArtifactsRepo {
  return {
    log: async () => (head ? [head] : []),
    readTree: async (hash: string) => {
      const tree = server.get(hash);
      if (!tree || tree.type !== "tree") return null;
      const entries: ArtifactsTreeEntry[] = [];
      for (let i = 0; i < tree.body.length; ) {
        const nul = tree.body.indexOf(0, i);
        const header = decoder.decode(tree.body.subarray(i, nul));
        const mode = header.slice(0, header.indexOf(" "));
        entries.push({
          name: header.slice(header.indexOf(" ") + 1),
          mode,
          hash: toHex(tree.body.subarray(nul + 1, nul + 21)),
          type: mode === "40000" ? "tree" : "blob",
        } as ArtifactsTreeEntry);
        i = nul + 21;
      }
      return entries.reverse();
    },
    info: async () => ({ remote: REMOTE }),
    createToken: async () => ({ plaintext: "art_test_token" }),
  } as unknown as ArtifactsRepo;
}

function stubPush(response: () => Response) {
  const mock = vi.fn(async (_url: string, _init: RequestInit) => response());
  vi.stubGlobal("fetch", mock);
  return mock;
}

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

/**
 * Path segments. The fixed names sit either side of "/" (0x2F) in byte order
 * and either side of the UTF-16/UTF-8 ordering difference, which is where a
 * tree sort goes wrong; the rest is arbitrary well-formed text.
 */
const segment = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom("a", "b", "B", "a.b", "a-b", "a b", "a0", "06", "06-notes", "...", ".gitignore") },
  { weight: 1, arbitrary: fc.constantFrom("é", "￿", "😀", "á", "~", "!", "+") },
  {
    weight: 1,
    arbitrary: fc
      .string({ unit: "grapheme", minLength: 1, maxLength: 6 })
      .filter((s) => !/[/\0]/.test(s) && ![".", "..", ".git"].includes(s)),
  },
);

const fileContent = fc.oneof(
  fc.uint8Array({ maxLength: 64 }),
  fc.string({ maxLength: 40 }).map((s) => encoder.encode(s)),
  // Long enough to need a two- or three-byte size in the pack object header.
  // One repeated byte, so a failure shrinks in a few steps rather than 5000.
  fc.tuple(fc.integer({ min: 100, max: 5000 }), fc.integer({ min: 0, max: 255 })).map(([n, b]) => new Uint8Array(n).fill(b)),
);

type Write = [path: string[], data: Uint8Array];

const write: fc.Arbitrary<Write> = fc.tuple(fc.array(segment, { minLength: 1, maxLength: 4 }), fileContent);

/** A file tree, as writes applied in order. */
const fileWrites = (maxFiles: number) => fc.array(write, { maxLength: maxFiles });

/**
 * The writes of one commit: new files, and files written again exactly as the
 * repository already has them (an index into its writes). The second kind is
 * what leaves a directory, or the whole tree, unchanged.
 */
const commitWrites = (maxFiles: number) =>
  fc.array(fc.oneof({ weight: 2, arbitrary: write }, { weight: 1, arbitrary: fc.nat() }), { maxLength: maxFiles });

/** Writes applied to a fresh directory; later writes win, as in writeFile. */
function toDir(writes: Write[], into: Dir = new Map()): Dir {
  for (const [path, data] of writes) writeFile(into, path, data);
  return into;
}

function cloneDir(dir: Dir): Dir {
  return new Map([...dir].map(([name, node]) => [name, node instanceof Map ? cloneDir(node) : node]));
}

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

describe("fuzz: commitFiles", () => {
  it(
    "pushes a pack that turns the old tree into the old tree with the new files written over it",
    { timeout: FUZZ_TIMEOUT },
    async () => {
      vi.useFakeTimers({ now: NOW_MS, toFake: ["Date"] });
      await fc.assert(
        fc.asyncProperty(
          fc.option(fileWrites(8), { nil: null }),
          commitWrites(6),
          fc.string({ maxLength: 40 }),
          async (existingWrites, commit, message) => {
            // What the server holds before the push.
            const server = new Map<string, GitObject>();
            const serverTrees = new Map<string, string>();
            const existing = existingWrites === null ? null : toDir(existingWrites);
            const head = existing
              ? { hash: "c".repeat(40), treeHash: await hashDir(existing, server, serverTrees) }
              : null;

            // The commit's files, with file/directory clashes among them
            // resolved up front so that each path it is given names a file.
            const newWrites = commit.flatMap((w): Write[] => {
              if (typeof w !== "number") return [w];
              return existingWrites?.length ? [existingWrites[w % existingWrites.length]] : [];
            });
            const written = flatten(toDir(newWrites));
            const files: Record<string, Uint8Array> = {};
            for (const [path, hex] of written) files[path] = fromHex(hex);

            // What the repository must contain afterwards.
            const wanted = existing ? cloneDir(existing) : (new Map() as Dir);
            for (const [path, hex] of written) writeFile(wanted, path.split("/"), fromHex(hex));
            const wantedObjects = new Map<string, GitObject>();
            const wantedTrees = new Map<string, string>();
            const wantedTree = await hashDir(wanted, wantedObjects, wantedTrees);

            const push = stubPush(() => new Response(ACCEPTED));
            const result = await commitFiles(makeRepo(head, server), files, message, AUTHOR);

            if (head && wantedTree === head.treeHash) {
              // Nothing changed: no commit, and nothing is sent.
              expect(result).toEqual({ commit: null, parent: head.hash });
              expect(push).not.toHaveBeenCalled();
              return;
            }

            const ident = `${AUTHOR.name} <${AUTHOR.email}> ${NOW_MS / 1000} +0000`;
            const commitBody = encoder.encode(
              [
                `tree ${wantedTree}`,
                ...(head ? [`parent ${head.hash}`] : []),
                `author ${ident}`,
                `committer ${ident}`,
                "",
                message.endsWith("\n") ? message : `${message}\n`,
              ].join("\n"),
            );
            const commitId = await objectId("commit", commitBody);
            expect(result).toEqual({ commit: commitId, parent: head?.hash ?? null });

            // The request: one ref update command, a flush, then the pack.
            expect(push).toHaveBeenCalledTimes(1);
            const [url, init] = push.mock.calls[0];
            expect(url).toBe(`${REMOTE}/git-receive-pack`);
            const body = init.body as Uint8Array;
            const command = pkt(`${head?.hash ?? "0".repeat(40)} ${commitId} refs/heads/main\0report-status\n`);
            expect(decoder.decode(body.subarray(0, command.length + 4))).toBe(`${command}0000`);

            const pack = await readPack(body.subarray(command.length + 4), [
              { type: "commit", body: commitBody },
              ...wantedObjects.values(),
            ]);

            // The pack and the server's objects together hold the whole new
            // tree, and reading it back gives exactly the wanted files.
            const afterPush = new Map([...server, ...pack]);
            expect(readFiles(wantedTree, afterPush)).toEqual(flatten(wanted));

            // And the pack is no bigger than it has to be: the commit, a blob
            // per written file, and each directory whose tree changed. A tree
            // the server already has at the same path is not resent.
            const needed = new Set([commitId]);
            for (const data of Object.values(files)) needed.add(await objectId("blob", data));
            for (const [dir, id] of wantedTrees) {
              if (serverTrees.get(dir) !== id) needed.add(id);
            }
            expect([...pack.keys()].sort()).toEqual([...needed].sort());
          },
        ),
        runs(0.25),
      );
    },
  );

  it("refuses any path with an empty, dot, dot-dot or .git segment before touching the network", { timeout: FUZZ_TIMEOUT }, async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(segment, { maxLength: 3 }),
        fc.constantFrom("", ".", "..", ".git"),
        fc.array(segment, { maxLength: 3 }),
        async (before, bad, after) => {
          const push = stubPush(() => new Response(ACCEPTED));
          const path = [...before, bad, ...after].join("/");
          await expect(commitFiles(makeRepo(null, new Map()), { [path]: "x" }, "m", AUTHOR)).rejects.toThrow(
            /^Invalid repository path: /,
          );
          expect(push).not.toHaveBeenCalled();
        },
      ),
    );
  });
});

/** Four characters where a pkt-line length belongs: mostly hex, sometimes not. */
const lengthField = fc.oneof(
  { weight: 3, arbitrary: fc.integer({ min: 0, max: 40 }).map((n) => n.toString(16).padStart(4, "0")) },
  { weight: 2, arbitrary: fc.string({ unit: fc.constantFrom(..."0123456789abcdefABCDEF-+ x."), minLength: 4, maxLength: 4 }) },
  { weight: 1, arbitrary: fc.constantFrom("-004", "-001", "+004", "0x04", " 004", "4   ", "ffff", "FFFF", "0001", "0002", "0003") },
);

const lineText = fc.oneof(
  fc.constantFrom("unpack ok\n", "ok refs/heads/main\n", "ng refs/heads/main fetch first\n", "unpack error\n", "ok refs/heads/main", ""),
  fc.string({ maxLength: 12 }),
);

/** A receive-pack response body that may or may not be valid pkt-line framing. */
const responseBody = fc
  .array(
    fc.oneof(
      { weight: 4, arbitrary: lineText.map(pkt) },
      { weight: 2, arbitrary: fc.constant("0000") },
      { weight: 2, arbitrary: fc.tuple(lengthField, lineText).map(([length, text]) => `${length}${text}`) },
      { weight: 1, arbitrary: fc.string({ maxLength: 8 }) },
    ),
    { maxLength: 8 },
  )
  .map((chunks) => chunks.join(""));

/** The lines of a body that is strictly valid pkt-line framing, else null. */
function strictPktLines(body: string): string[] | null {
  const bytes = encoder.encode(body);
  const lines: string[] = [];
  let i = 0;
  while (i < bytes.length) {
    const header = decoder.decode(bytes.subarray(i, i + 4));
    if (!/^[0-9a-f]{4}$/.test(header)) return null;
    const length = parseInt(header, 16);
    if (length === 0) {
      i += 4;
      continue;
    }
    if (length < 4 || i + length > bytes.length) return null;
    lines.push(decoder.decode(bytes.subarray(i + 4, i + length)).replace(/\n$/, ""));
    i += length;
  }
  return lines;
}

describe("fuzz: receive-pack responses", () => {
  const push = (body: string | Uint8Array, status: number) => {
    stubPush(() => new Response(body, { status }));
    return commitFiles(makeRepo(null, new Map()), { "a.txt": "a" }, "m", AUTHOR);
  };

  it("any response ends the push: success only when the server said so, otherwise a described error", { timeout: FUZZ_TIMEOUT }, async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(responseBody, fc.uint8Array({ maxLength: 64 })),
        fc.constantFrom(200, 200, 200, 201, 400, 401, 403, 404, 500, 503),
        async (body, status) => {
          const outcome = await push(body, status).then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          );
          const ok = status >= 200 && status < 300;
          const lines = typeof body === "string" ? strictPktLines(body) : null;

          if ("error" in outcome) {
            expect(outcome.error).toBeInstanceOf(Error);
            expect((outcome.error as Error).message).toMatch(
              ok ? /^Push rejected: / : new RegExp(`^git-receive-pack failed: HTTP ${status}`),
            );
            // A well-framed acceptance is never reported as a failure.
            if (ok && lines) expect(lines.includes("unpack ok") && lines.includes("ok refs/heads/main")).toBe(false);
            return;
          }
          expect(ok).toBe(true);
          expect(outcome.value.commit).toMatch(/^[0-9a-f]{40}$/);
          // A well-framed response only counts as success with both lines.
          if (lines) expect(lines).toEqual(expect.arrayContaining(["unpack ok", "ok refs/heads/main"]));
        },
      ),
      runs(2),
    );
  });
});
