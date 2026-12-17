/**
 * The parts of git's wire format the endpoint reads (`docs/forge.md`, "Crew
 * git through the app"): pkt-lines, the push's ref commands, the push
 * features a host offers and the report a push answers with. Git's own
 * documents are `gitprotocol-common`, `gitprotocol-pack` and
 * `gitprotocol-http`; nothing here reads a pack or a fetch.
 */

/** A pkt-line: data, or one of the special packets (flush `0000`, delim `0001`, response end `0002`). */
export type Pkt = { kind: "data"; data: Buffer } | { kind: "flush" | "delim" | "end" };

/** Git caps a pkt-line at 65520 bytes, its 4-byte length included. */
export const PKT_MAX = 65520;

/**
 * The pkt-lines at the start of `buffer`, and how many bytes they took.
 * Stops at the first packet not yet whole; `stopAfterFlushes` stops after
 * that many flush packets. A length git would never send is an error.
 */
export function readPkts(
  buffer: Buffer,
  stopAfterFlushes = Number.POSITIVE_INFINITY,
): { pkts: Pkt[]; used: number } {
  const pkts: Pkt[] = [];
  let at = 0;
  let flushes = 0;
  while (flushes < stopAfterFlushes && buffer.length - at >= 4) {
    const head = buffer.subarray(at, at + 4).toString("latin1");
    if (!/^[0-9a-f]{4}$/i.test(head))
      throw new PktError(`not a pkt-line length: ${JSON.stringify(head)}`);
    const length = Number.parseInt(head, 16);
    if (length === 0 || length === 1 || length === 2) {
      pkts.push({ kind: length === 0 ? "flush" : length === 1 ? "delim" : "end" });
      at += 4;
      if (length === 0) flushes += 1;
      continue;
    }
    if (length < 4 || length > PKT_MAX)
      throw new PktError(`pkt-line length ${length} out of range`);
    if (buffer.length - at < length) break;
    pkts.push({ kind: "data", data: buffer.subarray(at + 4, at + length) });
    at += length;
  }
  return { pkts, used: at };
}

export class PktError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PktError";
  }
}

export function pkt(data: string | Buffer): Buffer {
  const body = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  if (body.length + 4 > PKT_MAX) throw new PktError("pkt-line too long");
  return Buffer.concat([
    Buffer.from((body.length + 4).toString(16).padStart(4, "0"), "latin1"),
    body,
  ]);
}

export const FLUSH = Buffer.from("0000", "latin1");

/** One ref a push names: the old and new object ids it gives and the ref's full name. */
export type RefCommand = { old: string; new: string; ref: string };

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function isZeroOid(oid: string): boolean {
  return /^0+$/.test(oid);
}

/**
 * A push request's opening, read whole: its ref commands, the features the
 * client asked for on the first, and where the bytes after the commands
 * (and push options, when asked for) begin. Undefined while more bytes are
 * needed. A push certificate, a malformed command or a version this reads
 * nothing of throws: the endpoint refuses what it cannot read.
 */
export type PushOpening = {
  commands: RefCommand[];
  capabilities: string[];
  /** Bytes of the request this opening took; the pack (if any) starts here. */
  used: number;
};

export function readPushOpening(buffer: Buffer): PushOpening | undefined {
  const commands: RefCommand[] = [];
  let capabilities: string[] = [];
  // Wait for the commands' flush; a probe's lone flush names no command.
  const opening = readPkts(buffer, 1);
  if (opening.pkts.at(-1)?.kind !== "flush") return undefined;
  let at = opening.used;
  let first = true;
  for (const packet of opening.pkts) {
    if (packet.kind === "flush") break;
    if (packet.kind !== "data") throw new PktError("a push names its refs in data packets");
    let line = packet.data.toString("utf8");
    if (line.endsWith("\n")) line = line.slice(0, -1);
    if (line.startsWith("shallow ")) {
      if (!OID.test(line.slice(8))) throw new PktError("a shallow line names an object id");
      continue;
    }
    if (line.startsWith("push-cert")) throw new PktError("a signed push is not offered");
    let text = line;
    const nul = line.indexOf("\0");
    if (nul >= 0) {
      if (!first) throw new PktError("only the first command carries features");
      capabilities = line
        .slice(nul + 1)
        .split(" ")
        .filter((word) => word.length > 0);
      text = line.slice(0, nul);
    }
    first = false;
    const parts = text.split(" ");
    if (parts.length !== 3) throw new PktError("a ref command is old, new and ref");
    const [old, next, ref] = parts as [string, string, string];
    if (!OID.test(old) || !OID.test(next) || old.length !== next.length)
      throw new PktError("a ref command names two object ids of one kind");
    if (!ref.startsWith("refs/") || /[\s\0]/.test(ref))
      throw new PktError("a ref command names a ref");
    commands.push({ old, new: next, ref });
  }
  // Push options follow in a list of their own when the client asked for them.
  if (commands.length > 0 && capabilities.includes("push-options")) {
    const { pkts, used } = readPkts(buffer.subarray(at), 1);
    if (pkts.at(-1)?.kind !== "flush") return undefined;
    for (const packet of pkts)
      if (packet.kind === "delim" || packet.kind === "end")
        throw new PktError("push options are data packets");
    at += used;
  }
  return { commands, capabilities, used: at };
}

/**
 * The push features the endpoint reads and so may offer
 * (`gitprotocol-capabilities`). A feature git adds later stays off until
 * someone reads it here. `push-cert` changes the commands' format and is
 * never offered.
 */
const OFFERED_PUSH_FEATURES = new Set([
  "report-status",
  "report-status-v2",
  "delete-refs",
  "side-band",
  "side-band-64k",
  "quiet",
  "atomic",
  "ofs-delta",
  "push-options",
]);
const OFFERED_PUSH_VALUES = ["agent=", "object-format=", "session-id="];

export function offeredPushFeature(word: string): boolean {
  return OFFERED_PUSH_FEATURES.has(word) || OFFERED_PUSH_VALUES.some((p) => word.startsWith(p));
}

/**
 * A host's push advertisement (`info/refs?service=git-receive-pack`) with
 * only the features the endpoint reads left on its first ref line, each
 * packet's length written again. Every other byte stays. Throws on a body
 * it cannot read, including a protocol version other than 0 or 1.
 */
export function narrowPushAdvertisement(body: Buffer): Buffer {
  const { pkts, used } = readPkts(body);
  if (used !== body.length) throw new PktError("the advertisement ends inside a packet");
  const out: Buffer[] = [];
  let firstRef = true;
  let flushes = 0;
  for (const packet of pkts) {
    if (packet.kind !== "data") {
      if (packet.kind !== "flush") throw new PktError("an advertisement has no delim packets");
      flushes += 1;
      out.push(FLUSH);
      continue;
    }
    const text = packet.data.toString("utf8");
    // The smart reply's service line and its flush come first.
    if (flushes === 0 && text.startsWith("# service=")) {
      out.push(pkt(packet.data));
      continue;
    }
    if (/^version \d/.test(text)) {
      if (!/^version 1\n?$/.test(text)) throw new PktError("a push speaks protocol 0 or 1");
      out.push(pkt(packet.data));
      continue;
    }
    if (firstRef) {
      firstRef = false;
      const nul = text.indexOf("\0");
      if (nul >= 0) {
        const newline = text.endsWith("\n") ? "\n" : "";
        const features = text
          .slice(nul + 1, newline ? -1 : undefined)
          .split(" ")
          .filter((word) => word.length > 0 && offeredPushFeature(word));
        out.push(pkt(`${text.slice(0, nul)}\0${features.join(" ")}${newline}`));
        continue;
      }
    }
    out.push(pkt(packet.data));
  }
  return Buffer.concat(out);
}

/** The default branch a fetch advertisement names (`symref=HEAD:refs/heads/<name>`), if it names one. */
export function advertisedHead(body: Buffer): { head: string | undefined; refs: number } {
  const { pkts } = readPkts(body);
  let head: string | undefined;
  let refs = 0;
  for (const packet of pkts) {
    if (packet.kind !== "data") continue;
    const text = packet.data.toString("utf8");
    if (text.startsWith("# service=") || text.startsWith("version ")) continue;
    const nul = text.indexOf("\0");
    const ref = (nul >= 0 ? text.slice(0, nul) : text).trim().split(" ")[1];
    if (ref && ref !== "capabilities^{}") refs += 1;
    if (nul >= 0)
      for (const word of text
        .slice(nul + 1)
        .trim()
        .split(" "))
        if (word.startsWith("symref=HEAD:")) head = word.slice("symref=HEAD:".length);
  }
  return { head, refs };
}

/**
 * The report the endpoint answers a refused push with, in the form the
 * client asked for: `unpack ok`, then one `ng` line per ref, inside
 * side-band channel 1 when the client asked for a side band.
 */
export function refusalReport(
  capabilities: readonly string[],
  verdicts: readonly { ref: string; reason: string }[],
): Buffer {
  const lines = [
    // i18n-exempt: git's protocol word
    pkt("unpack ok\n"),
    ...verdicts.map(({ ref, reason }) => pkt(`ng ${ref} ${reason.replace(/\n/g, " ")}\n`)),
    FLUSH,
  ];
  const report = Buffer.concat(lines);
  const band = capabilities.includes("side-band-64k")
    ? PKT_MAX - 5
    : capabilities.includes("side-band")
      ? 1000 - 5
      : 0;
  if (band === 0) return report;
  const out: Buffer[] = [];
  for (let at = 0; at < report.length; at += band)
    out.push(pkt(Buffer.concat([Buffer.from([1]), report.subarray(at, at + band)])));
  out.push(FLUSH);
  return Buffer.concat(out);
}

/**
 * The refs a host's push report says it updated (`ok <ref>`), read from the
 * reply whole, out of its side band when the push asked for one. A reply it
 * cannot read gives none.
 */
export function reportedUpdates(reply: Buffer, sideBand: boolean): string[] {
  try {
    let report = reply;
    if (sideBand) {
      const { pkts } = readPkts(reply);
      report = Buffer.concat(
        pkts.flatMap((packet) =>
          packet.kind === "data" && packet.data[0] === 1 ? [packet.data.subarray(1)] : [],
        ),
      );
    }
    const { pkts } = readPkts(report);
    return pkts.flatMap((packet) => {
      if (packet.kind !== "data") return [];
      const text = packet.data.toString("utf8").replace(/\n$/, "");
      return text.startsWith("ok ") ? [text.slice(3)] : [];
    });
  } catch {
    return [];
  }
}
