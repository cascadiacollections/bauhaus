/**
 * A Git server for one Artifacts repo, in memory: it decodes each pushed
 * pack, keeps the objects, and moves `main` only when the push names the head
 * it last saw. Shared by the cron's end-to-end tests and the history
 * properties, which check a run's effect in the repo itself rather than in a
 * mock's call list.
 */

export const REMOTE = "https://acct.artifacts.cloudflare.net/git/default/bauhaus-history.git";
const ZERO = "0".repeat(40);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

async function inflate(bytes: Uint8Array): Promise<Uint8Array | null> {
  try {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

async function objectId(type: string, body: Uint8Array): Promise<string> {
  const header = encoder.encode(`${type} ${body.byteLength}\0`);
  const all = new Uint8Array(header.byteLength + body.byteLength);
  all.set(header);
  all.set(body, header.byteLength);
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-1", all)));
}

const TYPES: Record<number, string> = { 1: "commit", 2: "tree", 3: "blob" };

/**
 * A Git server for one repo. A pack does not record where each zlib stream
 * ends, so each object is the shortest slice that inflates to its stated
 * size; the packs here are a few hundred bytes.
 */
export class GitServer {
  readonly objects = new Map<string, { type: string; body: Uint8Array }>();
  head: { hash: string; treeHash: string; message: string } | null = null;
  pushes = 0;
  /** Answer the next push with this instead of applying it. */
  failNext: Response | null = null;

  repo(): ArtifactsRepo {
    return {
      log: async () => (this.head ? [this.head] : []),
      readTree: async (hash: string) => this.readTree(hash),
      info: async () => ({ remote: REMOTE }),
      createToken: async () => ({ plaintext: "art_test_token" }),
      [Symbol.dispose]: () => {},
    } as unknown as ArtifactsRepo;
  }

  readTree(hash: string): ArtifactsTreeEntry[] | null {
    const tree = this.objects.get(hash);
    if (!tree || tree.type !== "tree") return null;
    const entries: ArtifactsTreeEntry[] = [];
    for (let i = 0; i < tree.body.length; ) {
      const nul = tree.body.indexOf(0, i);
      const [mode, name] = decoder.decode(tree.body.subarray(i, nul)).split(" ");
      entries.push({
        name,
        mode,
        hash: toHex(tree.body.subarray(nul + 1, nul + 21)),
        type: mode === "40000" ? "tree" : "blob",
      } as ArtifactsTreeEntry);
      i = nul + 21;
    }
    return entries;
  }

  /** path → text of every file at `main`. */
  files(treeHash = this.head?.treeHash, prefix = ""): Record<string, string> {
    const out: Record<string, string> = {};
    for (const e of (treeHash && this.readTree(treeHash)) || []) {
      if (e.type === "tree") Object.assign(out, this.files(e.hash, `${prefix}${e.name}/`));
      else out[`${prefix}${e.name}`] = decoder.decode(this.objects.get(e.hash)!.body);
    }
    return out;
  }

  private queue: Promise<unknown> = Promise.resolve();

  /** One push at a time, as a server's ref lock makes them. */
  receive(body: Uint8Array): Promise<Response> {
    const res = this.queue.then(() => this.apply(body));
    this.queue = res.catch(() => {});
    return res;
  }

  private async apply(body: Uint8Array): Promise<Response> {
    this.pushes++;
    if (this.failNext) {
      const res = this.failNext;
      this.failNext = null;
      return res;
    }
    const pkt = (s: string) => `${(s.length + 4).toString(16).padStart(4, "0")}${s}`;
    const len = parseInt(decoder.decode(body.subarray(0, 4)), 16);
    const [oldOid, newOid, ref] = decoder.decode(body.subarray(4, len)).split("\0")[0].split(" ");
    if (oldOid !== (this.head?.hash ?? ZERO)) {
      return new Response(`${pkt("unpack ok\n")}${pkt(`ng ${ref} fetch first\n`)}0000`);
    }

    const pack = body.subarray(len + 4);
    const count = new DataView(pack.buffer, pack.byteOffset).getUint32(8);
    let offset = 12;
    for (let n = 0; n < count; n++) {
      let byte = pack[offset++];
      const type = TYPES[(byte >> 4) & 7];
      let size = byte & 0x0f;
      for (let shift = 4; byte & 0x80; shift += 7) {
        byte = pack[offset++];
        size += (byte & 0x7f) * 2 ** shift;
      }
      let next = -1;
      for (let end = offset + 2; end <= pack.byteLength - 20 && next < 0; end++) {
        const data = await inflate(pack.subarray(offset, end));
        if (data && data.byteLength === size) {
          this.objects.set(await objectId(type, data), { type, body: data });
          next = end;
        }
      }
      if (next < 0) throw new Error(`could not decode pack object ${n}`);
      offset = next;
    }

    const commit = decoder.decode(this.objects.get(newOid)!.body);
    this.head = {
      hash: newOid,
      treeHash: commit.match(/^tree ([0-9a-f]{40})$/m)![1],
      message: commit.slice(commit.indexOf("\n\n") + 2).trimEnd(),
    };
    return new Response(`${pkt("unpack ok\n")}${pkt(`ok ${ref}\n`)}0000`);
  }
}
