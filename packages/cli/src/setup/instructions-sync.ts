import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { ApiError, type Api } from "../api.js";
import { CliError } from "../errors.js";
import { textSha } from "./digest.js";
import { mainFiles, type MainFileKey } from "./locations.js";
import { backupDir, conflictsDir, type SyncState } from "./state.js";

/*
 * The main agent file: one master copy in Anywhere, the same text in CLAUDE.md, AGENTS.md and
 * GEMINI.md. The same rules as skills: what changed on one side goes to the other; when both
 * changed, Anywhere's copy goes to <config>/conflicts/ and nothing local is touched. A file that
 * differs is copied to <config>/backup/ before it is first replaced, and a file in a location that
 * was never synced (an agent installed later) is that agent's own text, not an edit.
 */

export type InstructionsCtx = {
  api: Api;
  env: NodeJS.ProcessEnv;
  state: SyncState;
  ask?: (question: string) => Promise<string>;
  yes: boolean;
  now: () => Date;
};
export type InstructionsResult = {
  action: "none" | "uploaded" | "written" | "conflict" | "chose" | "differ" | "cannot";
  conflictPath?: string;
  /** For differ: the files edited differently. */
  paths?: string[];
  /** For cannot: why. */
  reason?: string;
  /** Files replaced with the master copy, their old text kept in the backup. */
  replaced?: string[];
};

type Local = { key: MainFileKey; path: string; content: string | null; sha: string | null };

/** The location key a person turns on or off in setup: the file's own name. */
export const fileLocationKey = (path: string): string => basename(path);

export async function syncInstructions(ctx: InstructionsCtx): Promise<InstructionsResult> {
  const files = mainFiles(ctx.env).filter((f) => ctx.state.locations[fileLocationKey(f.path)] !== false);
  if (!files.length) return { action: "none" };
  const locals: Local[] = [];
  for (const f of files) {
    const bytes = await readFile(f.path).catch(() => null);
    if (bytes && !Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes)) {
      return { action: "cannot", reason: `${f.path} isn't UTF-8 text, so syncing it would change its characters.` };
    }
    const content = bytes ? bytes.toString("utf8") : null;
    locals.push({ ...f, content, sha: content === null ? null : textSha(content) });
  }
  let backup: string | null = null;
  const replaced: string[] = [];
  const conflictFile = (l: Local) => join(conflictsDir(ctx.env), `${l.key}-${basename(l.path)}`);

  async function backUp(l: Local): Promise<void> {
    if (l.content === null) return;
    backup ??= backupDir(ctx.env, ctx.now());
    await mkdir(backup, { recursive: true });
    await writeFile(join(backup, `${l.key}-${basename(l.path)}`), l.content);
  }

  /** Writes the text to every location; a file that held something else is backed up first when asked. */
  async function writeAll(content: string, backUpOthers: boolean): Promise<void> {
    const sha = textSha(content);
    for (const l of locals) {
      if (l.sha === sha) continue;
      if (backUpOthers) await backUp(l);
      await writeFile(l.path, content);
      l.content = content;
      l.sha = sha;
    }
  }

  const record = (version: number, sha256: string) => {
    ctx.state.instructions = { version, sha256, at: locals.map((l) => l.path) };
  };

  async function conflict(by: Local | undefined, remote: { version: number; content: string }): Promise<InstructionsResult> {
    const l = by ?? locals.find((x) => x.content !== null) ?? locals[0]!;
    await mkdir(conflictsDir(ctx.env), { recursive: true });
    await writeFile(conflictFile(l), remote.content);
    const B = ctx.state.instructions;
    ctx.state.instructions = { version: B?.version ?? 0, sha256: B?.sha256 ?? "", mergeBase: remote.version, mergeFrom: l.key, ...(B?.at ? { at: B.at } : {}) };
    return { action: "conflict", conflictPath: conflictFile(l) };
  }

  /** Uploads; null when saved, else the conflict it ran into. */
  async function upload(content: string, base: number, by?: Local): Promise<InstructionsResult | null> {
    try {
      const saved = await ctx.api.putInstructions(content, base);
      record(saved.version, saved.sha256);
      return null;
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const now = await ctx.api.getInstructions();
        if (now) return conflict(by, now);
      }
      throw err;
    }
  }

  const B = ctx.state.instructions;
  // An open conflict stays open while its copy is there.
  if (B?.mergeBase !== undefined) {
    for (const l of locals) if (await stat(conflictFile(l)).then(() => true, () => false)) return { action: "conflict", conflictPath: conflictFile(l) };
  }
  const R = await ctx.api.getInstructions();
  const done = (r: InstructionsResult): InstructionsResult => (replaced.length ? { ...r, replaced } : r);

  if (!B || !R) {
    const present = locals.filter((l) => l.content !== null);
    if (!R) {
      if (!present.length) return { action: "none" };
      const distinct = [...new Map(present.map((l) => [l.sha, l])).values()];
      let chosen = distinct[0]!;
      let action: InstructionsResult["action"] = "uploaded";
      if (distinct.length > 1) {
        if (ctx.yes || !ctx.ask) throw new CliError("Your agent files differ. Run anywr sync without --yes to choose one.");
        const lines = distinct.map((l) => `  ${l.key}: ${l.path} (${l.content!.split("\n").find((x) => x.trim()) ?? "empty"})`);
        const answer = (await ctx.ask(`Your agent files differ:\n${lines.join("\n")}\nWhich one should every agent use? [${distinct.map((l) => l.key).join("/")}] `)).trim();
        const pick = distinct.find((l) => l.key === answer);
        if (!pick) throw new CliError("No file chosen; nothing changed.");
        chosen = pick;
        action = "chose";
      }
      const c = await upload(chosen.content!, 0, chosen);
      if (c) return c;
      await writeAll(chosen.content!, true);
      record(ctx.state.instructions!.version, ctx.state.instructions!.sha256);
      return { action };
    }
    // Anywhere has one and this computer has never synced it.
    if (present.every((l) => l.sha === R.sha256)) {
      await writeAll(R.content, false);
      record(R.version, R.sha256);
      return { action: present.length ? "none" : "written" };
    }
    return conflict(present.find((l) => l.sha !== R.sha256), R);
  }

  // A file in a location never synced before is that agent's own text: keep it in the backup and
  // give it the master copy, rather than taking it as an edit.
  if (B.at) {
    for (const l of locals) {
      if (B.at.includes(l.path) || l.content === null || l.sha === B.sha256 || l.sha === R.sha256) continue;
      await backUp(l);
      await writeFile(l.path, R.content);
      l.content = R.content;
      l.sha = R.sha256;
      replaced.push(l.path);
    }
  }

  const remoteChanged = B.mergeBase !== undefined ? R.version !== B.mergeBase : R.sha256 !== B.sha256;

  // After a conflict, the merge is in the file the conflict named; the others get it too.
  if (B.mergeBase !== undefined) {
    const merged = locals.find((l) => l.key === B.mergeFrom && l.content !== null) ?? locals.find((l) => l.content !== null);
    if (!merged) {
      await writeAll(R.content, false);
      record(R.version, R.sha256);
      return done({ action: "written" });
    }
    if (remoteChanged) return conflict(merged, R);
    if (merged.sha === R.sha256) {
      await writeAll(R.content, true);
      record(R.version, R.sha256);
      return done({ action: "none" });
    }
    const c = await upload(merged.content!, B.mergeBase, merged);
    if (c) return c;
    const saved = ctx.state.instructions!;
    await writeAll(merged.content!, true);
    record(saved.version, saved.sha256);
    return done({ action: "uploaded" });
  }

  const changed = locals.filter((l) => l.content !== null && l.sha !== B.sha256);
  if (new Set(changed.map((l) => l.sha)).size > 1) {
    if (!remoteChanged) return done({ action: "differ", paths: changed.map((l) => l.path) });
    return conflict(changed[0], R);
  }
  const L = changed[0];
  if (!L && !remoteChanged) {
    if (locals.some((l) => l.content === null)) await writeAll(R.content, false);
    record(B.version, B.sha256);
    return done({ action: "none" });
  }
  if (L && !remoteChanged) {
    const c = await upload(L.content!, B.version, L);
    if (c) return c;
    const saved = ctx.state.instructions!;
    await writeAll(L.content!, false);
    record(saved.version, saved.sha256);
    return done({ action: "uploaded" });
  }
  if (!L) {
    await writeAll(R.content, false);
    record(R.version, R.sha256);
    return done({ action: "written" });
  }
  if (L.sha === R.sha256) {
    await writeAll(R.content, false);
    record(R.version, R.sha256);
    return done({ action: "none" });
  }
  return conflict(L, R);
}
