import { createHash } from "node:crypto";

const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");

/**
 * One digest for a whole skill, computed exactly as the server does: files sorted by path (byte
 * order), each written as `path NUL sha256(content) LF`, and the sha256 of that.
 */
export function bundleDigest(files: { path: string; content: string }[]): string {
  const lines = files
    .map((f) => ({ path: f.path, sha: sha(Buffer.from(f.content, "utf8")) }))
    .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))
    .map((f) => `${f.path}\0${f.sha}\n`)
    .join("");
  return sha(Buffer.from(lines, "utf8"));
}

export const textSha = (s: string): string => sha(Buffer.from(s, "utf8"));
