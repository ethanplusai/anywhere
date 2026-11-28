import { cp, lstat, mkdir, readdir, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ApiError, type Api, type RemoteSkill, type SkillFile } from "../api.js";
import { collect, type Copy } from "./discover.js";
import { backupDir, conflictsDir, type SkillRecord } from "./state.js";

export type { SkillRecord } from "./state.js";

/*
 * Two-way sync of skills between Anywhere (the master copy) and agents' skills folders.
 *
 * For each skill, three digests decide what happens: the one last synced (the record, B), the local
 * one (L: the copy that differs from B, when exactly one does) and Anywhere's (R). Nothing a person
 * changed is ever overwritten: when both sides changed, Anywhere's copy is written to
 * <config>/conflicts/skills/<name>/, where no agent loads it, and the local folder is left alone.
 * Sync only ever removes folders it wrote itself, and moves them to <config>/backup/ first.
 */

export type SkillSyncCtx = {
  api: Api;
  env: NodeJS.ProcessEnv;
  /** The folders to keep in step; every wanted skill is written into each. */
  dirs: { key: string; dir: string }[];
  /** What was last synced into these folders. Updated in place. */
  record: SkillRecord;
  /** Which of Anywhere's skills belong in these folders. */
  wanted: (s: RemoteSkill) => boolean;
  /** Asks the person a yes/no question; absent when nobody can answer. */
  ask?: (question: string) => Promise<string>;
  /** Answer yes to every question. */
  yes: boolean;
  /**
   * Only skills that were synced here before or that Anywhere wants here; any other folder is the
   * folder's own (a repository's committed skills) and is never read or uploaded.
   */
  onlyKnown?: boolean;
  now: () => Date;
};

export type SkillSyncResult = {
  uploaded: string[];
  written: string[];
  removed: string[];
  restored: string[];
  conflicts: { name: string; path: string }[];
  cannot: { name: string; reason: string }[];
  /** Skills the first sync would upload but nobody confirmed. */
  needsConfirm: string[];
};

const exists = (p: string) => lstat(p).then(() => true, () => false);

async function walkFiles(root: string, rel = ""): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
    if (e.name.startsWith(".")) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if ((await stat(join(root, r))).isDirectory()) out.push(...(await walkFiles(root, r)));
    else out.push(r);
  }
  return out;
}

export async function syncSkills(ctx: SkillSyncCtx): Promise<SkillSyncResult> {
  const result: SkillSyncResult = { uploaded: [], written: [], removed: [], restored: [], conflicts: [], cannot: [], needsConfirm: [] };
  const first = Object.keys(ctx.record).length === 0;
  const remote = new Map((await ctx.api.listSkills()).map((s) => [s.name, s]));
  const { copies, cannot } = await collect(ctx.dirs);
  const conflictPath = (name: string) => join(conflictsDir(ctx.env), "skills", name);
  let backup: string | null = null;

  /** Each folder's place for the skill, resolved through symlinks, once per real folder. */
  async function targets(name: string): Promise<{ path: string; present: boolean }[]> {
    const seen = new Set<string>();
    const out: { path: string; present: boolean }[] = [];
    for (const { dir } of ctx.dirs) {
      const where = join(dir, name);
      const present = await exists(where);
      const path = present ? await realpath(where).catch(() => where) : where;
      if (seen.has(path)) continue;
      seen.add(path);
      out.push({ path, present });
    }
    return out;
  }

  /** Writes the files into every folder, removing files the new version no longer has. */
  async function writeSkill(name: string, files: SkillFile[]): Promise<void> {
    for (const t of await targets(name)) {
      await mkdir(t.path, { recursive: true });
      const keep = new Set(files.map((f) => f.path));
      for (const old of await walkFiles(t.path)) if (!keep.has(old)) await rm(join(t.path, old));
      for (const f of files) {
        await mkdir(dirname(join(t.path, f.path)), { recursive: true });
        await writeFile(join(t.path, f.path), f.content);
      }
    }
  }

  async function writeTo(path: string, files: SkillFile[]): Promise<void> {
    await rm(path, { recursive: true, force: true });
    for (const f of files) {
      await mkdir(dirname(join(path, f.path)), { recursive: true });
      await writeFile(join(path, f.path), f.content);
    }
  }

  /** Moves every folder sync wrote for the skill to the backup, and removes links to them. */
  async function backupAndRemove(name: string): Promise<void> {
    backup ??= backupDir(ctx.env, ctx.now());
    const moved = new Set<string>();
    for (const { key, dir } of ctx.dirs) {
      const where = join(dir, name);
      if (!(await exists(where))) continue;
      const link = (await lstat(where)).isSymbolicLink();
      const real = await realpath(where).catch(() => null);
      if (real && !moved.has(real)) {
        moved.add(real);
        const to = join(backup, "skills", `${name}-${key}`);
        await mkdir(dirname(to), { recursive: true });
        await cp(real, to, { recursive: true });
        await rm(real, { recursive: true, force: true });
      }
      if (link) await unlink(where).catch(() => {});
    }
  }

  async function conflict(name: string, base: { version: number; digest: string } | undefined): Promise<void> {
    const got = await ctx.api.getSkill(name);
    await writeTo(conflictPath(name), got.files);
    ctx.record[name] = { version: base?.version ?? 0, digest: base?.digest ?? "", mergeBase: got.version };
    result.conflicts.push({ name, path: conflictPath(name) });
  }

  async function upload(name: string, local: Copy, base: number): Promise<void> {
    try {
      const saved = await ctx.api.putSkill(name, local.files, base);
      ctx.record[name] = { version: saved.publishedVersion, digest: local.digest };
      result.uploaded.push(name);
      await writeSkill(name, local.files); // the other agents' folders get the same files
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        return conflict(name, ctx.record[name]);
      }
      const status = (err as { status?: unknown }).status;
      if (typeof status === "number" && status >= 400 && status < 500 && status !== 401 && status !== 429) {
        result.cannot.push({ name, reason: (err as Error).message });
        return;
      }
      throw err;
    }
  }

  const firstUploads: { name: string; local: Copy }[] = [];
  const known = [...Object.keys(ctx.record), ...[...remote.values()].filter(ctx.wanted).map((s) => s.name)];
  const names = new Set(ctx.onlyKnown ? known : [...known, ...copies.keys()]);
  for (const c of cannot) if (!ctx.onlyKnown || names.has(c.name)) result.cannot.push({ name: c.name, reason: c.reason });

  for (const name of [...names].sort()) {
    if (cannot.some((c) => c.name === name)) continue;
    const B = ctx.record[name];
    const R = remote.get(name);
    const wanted = R ? ctx.wanted(R) : false;
    const local = copies.get(name) ?? [];

    // A conflict stays open while its copy is there.
    if (B?.mergeBase !== undefined && (await exists(conflictPath(name)))) {
      result.conflicts.push({ name, path: conflictPath(name) });
      continue;
    }

    if (!B) {
      if (ctx.onlyKnown && local.length) {
        result.cannot.push({ name, reason: `this folder already has its own ${name} skill, so the one from Anywhere isn't written here.` });
        continue;
      }
      if (!local.length) {
        if (R && wanted) {
          const got = await ctx.api.getSkill(name);
          await writeSkill(name, got.files);
          ctx.record[name] = { version: got.version, digest: got.digest };
          result.written.push(name);
        }
        continue;
      }
      if (new Set(local.map((c) => c.digest)).size > 1) {
        result.conflicts.push({ name, path: local[0]!.where });
        continue;
      }
      if (R && !wanted) {
        result.cannot.push({ name, reason: `In Anywhere, ${name} is in your library or turned off, so it isn't synced here. Rename one of them to keep both.` });
        continue;
      }
      if (!R) {
        if (first) firstUploads.push({ name, local: local[0]! });
        else await upload(name, local[0]!, 0);
        continue;
      }
      if (local[0]!.digest === R.digest) {
        ctx.record[name] = { version: R.publishedVersion, digest: R.digest };
        if ((await targets(name)).some((t) => !t.present)) await writeSkill(name, local[0]!.files);
        continue;
      }
      await conflict(name, undefined);
      continue;
    }

    // Synced before.
    if (!R || !wanted) {
      await backupAndRemove(name);
      delete ctx.record[name];
      result.removed.push(name);
      continue;
    }
    if (!local.length) {
      const got = await ctx.api.getSkill(name);
      await writeSkill(name, got.files);
      ctx.record[name] = { version: got.version, digest: got.digest };
      result.restored.push(name);
      continue;
    }
    const changed = local.filter((c) => c.digest !== B.digest);
    if (new Set(changed.map((c) => c.digest)).size > 1) {
      result.conflicts.push({ name, path: changed[0]!.where });
      continue;
    }
    const L = changed[0];
    const remoteChanged = B.mergeBase !== undefined ? R.publishedVersion !== B.mergeBase : R.digest !== B.digest;
    const base = B.mergeBase ?? B.version;
    if (!L && !remoteChanged) {
      if ((await targets(name)).some((t) => !t.present)) await writeSkill(name, local[0]!.files);
      continue;
    }
    if (L && !remoteChanged) {
      await upload(name, L, base);
      continue;
    }
    if (!L && remoteChanged) {
      const got = await ctx.api.getSkill(name);
      await writeSkill(name, got.files);
      ctx.record[name] = { version: got.version, digest: got.digest };
      result.written.push(name);
      continue;
    }
    if (L!.digest === R.digest) {
      ctx.record[name] = { version: R.publishedVersion, digest: R.digest };
      await writeSkill(name, L!.files);
      continue;
    }
    await conflict(name, B);
  }

  if (firstUploads.length) {
    let go = ctx.yes;
    if (!go && ctx.ask) {
      const answer = await ctx.ask(`Upload ${firstUploads.length} skill${firstUploads.length === 1 ? "" : "s"} to Anywhere (${firstUploads.map((u) => u.name).join(", ")})? [y/N] `);
      go = /^y(es)?$/i.test(answer.trim());
    }
    if (go) for (const u of firstUploads) await upload(u.name, u.local, 0);
    else result.needsConfirm.push(...firstUploads.map((u) => u.name));
  }
  return result;
}
