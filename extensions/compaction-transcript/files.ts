import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

// A matching filename is only a candidate, never permission to replace or
// delete it. Check the generated preamble, not markers quoted in the body.
function hasArchiveMarker(prefix: string, sessionId: string): boolean {
  const lines = prefix.split(/\r?\n/, 7);
  return lines[0].startsWith("# ") && lines[1] === "" &&
    lines[2] === "<!-- pi-transcript" &&
    lines[3] === `session: ${sessionId}` &&
    /^captured: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(lines[4]) &&
    /^lossless-sidecar: [^/\\]+\.active-branch\.jsonl$/.test(lines[5]) &&
    lines[6] === "-->";
}

/** Return undefined for a free path; fail closed on ambiguous ownership. */
export async function inspectTarget(file: string, sessionId: string, digest?: string): Promise<fs.Stats | undefined> {
  const previous = await fs.promises.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!previous) return undefined;

  const collision = new Error(`Refusing to replace an unrecognized transcript: ${file}`);
  if (!previous.isFile() || previous.nlink !== 1) throw collision;
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    // A missing or unusually large preamble is not positive identification.
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buffer);
    if (!digest) {
      if (!hasArchiveMarker(buffer.toString("utf8", 0, bytesRead), sessionId)) throw collision;
    } else {
      // Sidecars have no extra marker: require both the real session header and
      // the SHA-256 from the filename. Stream the remainder of large archives.
      const end = buffer.indexOf(10);
      if (end < 0) throw collision;
      let header: unknown;
      try {
        header = JSON.parse(buffer.toString("utf8", 0, end));
      } catch {
        throw collision;
      }
      if (!header || typeof header !== "object" || !("type" in header) || header.type !== "session" ||
          !("id" in header) || header.id !== sessionId) throw collision;
      const hash = createHash("sha256").update(buffer.subarray(0, bytesRead));
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
      if (hash.digest("hex") !== digest) throw collision;
    }
  } finally {
    await handle.close();
  }
  return previous;
}

async function checkUnchanged(file: string, previous: fs.Stats): Promise<void> {
  const current = await fs.promises.lstat(file);
  if (current.dev !== previous.dev || current.ino !== previous.ino || current.ctimeMs !== previous.ctimeMs) {
    throw new Error(`Transcript changed during export: ${file}`);
  }
}

export async function removeInspected(file: string, previous: fs.Stats): Promise<void> {
  await checkUnchanged(file, previous);
  await fs.promises.unlink(file);
}

export async function atomicWrite(file: string, content: string, previous?: fs.Stats): Promise<void> {
  // Keep the temporary name short even for near-NAME_MAX destinations.
  const temporary = path.join(path.dirname(file), `.pi-transcript-${randomUUID()}.tmp`);
  const handle = await fs.promises.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8").finally(() => handle.close());
    if (previous) {
      await checkUnchanged(file, previous);
      await fs.promises.rename(temporary, file);
    } else {
      // Publish without clobbering a file created since the preflight check.
      await fs.promises.link(temporary, file);
    }
  } finally {
    await fs.promises.rm(temporary, { force: true });
  }
}
