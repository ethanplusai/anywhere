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
 * changed, Anywhere's copy goes to <config>/conflicts/ and nothing local is touched. Before a local
 * file that differs is first replaced, it is copied to <config>/backup/.
 */

export type InstructionsCtx = {
  api: Api;
  env: NodeJS.ProcessEnv;
  state: SyncState;
  ask?: (question: string) => Promise<string>;
  yes: boolean;
  now: () => Date;
};
export type InstructionsResult = { action: "none" | "uploaded" | "written" | "conflict" | "chose"; conflictPath?: string };

type Local = { key: MainFileKey; path: string; content: string | null; sha: string | null };

/** The location key a person turns on or off in setup: the file's own name. */
export const fileLocationKey = (path: string): string => basename(path);

export async function syncInstructions(ctx: InstructionsCtx): Promise<InstructionsResult> {
  const files = mainFiles(ctx.env).filter((f) => ctx.state.locations[fileLocationKey(f.path)] !== false);
  if (!files.length) return { action: "none" };
  const locals: Local[] = [];
  for (const f of files) {
    const content = await readFile(f.path, "utf8").catch(() => null);
    locals.push({ ...f, content, sha: content === null ? null : textSha(content) });
  }
  const present = locals.filter((l) => l.content !== null);
  let backup: string | null = null;

  /** Writes the text to every location, backing up a file that held something else. */
  async function writeAll(content: string, backUp: boolean): Promise<void> {
    const sha = textSha(content);
    for (const l of locals) {
      if (l.sha === sha) continue;
      if (backUp && l.content !== null) {
        backup ??= backupDir(ctx.env, ctx.now());
        await mkdir(backup, { recursive: true });
        await writeFile(join(backup, `${l.key}-${basename(l.path)}`), l.content);
      }
      await writeFile(l.path, content);
    }
  }

  async function conflict(by: Local | undefined, remote: { version: number; content: string }): Promise<InstructionsResult> {
    const l = by ?? present[0] ?? locals[0]!;
    const path = join(conflictsDir(ctx.env), `${l.key}-${basename(l.path)}`);
    await mkdir(conflictsDir(ctx.env), { recursive: true });
    await writeFile(path, remote.content);
    const B = ctx.state.instructions;
    ctx.state.instructions = { version: B?.version ?? 0, sha256: B?.sha256 ?? "", mergeBase: remote.version };
    return { action: "conflict", conflictPath: path };
  }

  async function upload(content: string, base: number, by?: Local): Promise<InstructionsResult | null> {
    try {
      const saved = await ctx.api.putInstructions(content, base);
      ctx.state.instructions = { version: saved.version, sha256: saved.sha256 };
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
    for (const l of locals) {
      const p = join(conflictsDir(ctx.env), `${l.key}-${basename(l.path)}`);
      if (await stat(p).then(() => true, () => false)) return { action: "conflict", conflictPath: p };
    }
  }
  const R = await ctx.api.getInstructions();

  if (!B || !R) {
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
      return { action };
    }
    // Anywhere has one and this computer has never synced it.
    if (!present.length) {
      await writeAll(R.content, false);
      ctx.state.instructions = { version: R.version, sha256: R.sha256 };
      return { action: "written" };
    }
    if (present.every((l) => l.sha === R.sha256)) {
      await writeAll(R.content, false);
      ctx.state.instructions = { version: R.version, sha256: R.sha256 };
      return { action: "none" };
    }
    return conflict(present.find((l) => l.sha !== R.sha256), R);
  }

  const changed = present.filter((l) => l.sha !== B.sha256);
  if (new Set(changed.map((l) => l.sha)).size > 1) return conflict(changed[0], R);
  const L = changed[0];
  const remoteChanged = B.mergeBase !== undefined ? R.version !== B.mergeBase : R.sha256 !== B.sha256;
  if (!L && !remoteChanged) {
    if (locals.some((l) => l.content === null)) await writeAll(R.content, false);
    return { action: "none" };
  }
  if (L && !remoteChanged) {
    const c = await upload(L.content!, B.mergeBase ?? B.version, L);
    if (c) return c;
    await writeAll(L.content!, false);
    return { action: "uploaded" };
  }
  if (!L) {
    await writeAll(R.content, false);
    ctx.state.instructions = { version: R.version, sha256: R.sha256 };
    return { action: "written" };
  }
  if (L.sha === R.sha256) {
    ctx.state.instructions = { version: R.version, sha256: R.sha256 };
    await writeAll(R.content, false);
    return { action: "none" };
  }
  return conflict(L, R);
}

