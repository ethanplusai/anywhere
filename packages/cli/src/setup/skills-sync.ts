import { cp, lstat, mkdir, readdir, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ApiError, type Api, type RemoteSkill, type SkillFile } from "../api.js";
import { collect, inside, type Copy } from "./discover.js";
import { backupDir, conflictsDir, type SkillRecord } from "./state.js";

export type { SkillRecord } from "./state.js";

/*
 * Two-way sync of skills between Anywhere (the master copy) and agents' skills folders.
 *
 * For each skill, three digests decide what happens: the one last synced (the record, B), the local
 * one (L: the copy that differs from B, when exactly one does) and Anywhere's (R). Nothing a person
 * changed is ever overwritten: when both sides changed, Anywhere's copy is written to
 * <config>/conflicts/skills/<name>/, where no agent loads it, and the local folder is left alone.
 *
 * Sync only writes into a skill folder it recognises (one with a SKILL.md it could read) or into an
 * empty place, only inside the synced folders (a link that leads elsewhere is left alone), and
 * moves anything it removes to <config>/backup/ first.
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
  /** Asks the person a question; absent when nobody can answer. */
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
  /** Local copies of one skill that differ from each other: the person keeps the right one. */
  disagree: { name: string; paths: string[] }[];
  cannot: { name: string; reason: string }[];
  /** Skills the first sync would upload but nobody confirmed. */
  needsConfirm: string[];
};

const exists = (p: string) => lstat(p).then(() => true, () => false);

/** Every file in a folder sync wrote, without following links. */
async function walkFiles(root: string, rel = ""): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
    if (e.name.startsWith(".")) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await walkFiles(root, r)));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

const isUserError = (err: unknown): boolean => {
  const status = (err as { status?: unknown }).status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 401 && status !== 429;
};

export async function syncSkills(ctx: SkillSyncCtx): Promise<SkillSyncResult> {
  const result: SkillSyncResult = { uploaded: [], written: [], removed: [], restored: [], conflicts: [], disagree: [], cannot: [], needsConfirm: [] };
  const first = Object.keys(ctx.record).length === 0;
  const remote = new Map((await ctx.api.listSkills()).map((s) => [s.name, s]));
  const { copies, cannot } = await collect(ctx.dirs);
  const roots = (await Promise.all(ctx.dirs.map((d) => realpath(d.dir).catch(() => null)))).filter((r): r is string => r !== null);
  const conflictPath = (name: string) => join(conflictsDir(ctx.env), "skills", name);
  let backup: string | null = null;
  const backupRoot = () => (backup ??= backupDir(ctx.env, ctx.now()));

  type Target = { path: string; present: boolean };
  /** Each folder's place for the skill, resolved through links, once per real folder. */
  async function targets(name: string): Promise<Target[]> {
    const seen = new Set<string>();
    const out: Target[] = [];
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

  /**
   * Why sync must not write this skill's folders, or null. Something is in the way when a folder of
   * that name is there but is not a skill sync could read (no SKILL.md, say), or leads outside the
   * synced folders.
   */
  async function blocked(name: string): Promise<string | null> {
    const known = new Set((copies.get(name) ?? []).map((c) => c.real));
    for (const t of await targets(name)) {
      if (!t.present) continue;
      if (!roots.some((r) => inside(t.path, r))) return `a link named ${name} leads outside your skills folders, so it is left alone.`;
      if (!known.has(t.path)) return `a folder named ${name} is already at ${t.path} but isn't a skill sync can read (it needs a SKILL.md). Move it, then run anywr sync.`;
    }
    return null;
  }

  /** Writes the files into every folder, removing files the new version no longer has. */
  async function writeSkill(name: string, files: SkillFile[]): Promise<string[]> {
    const written: string[] = [];
    for (const t of await targets(name)) {
      await mkdir(t.path, { recursive: true });
      const keep = new Set(files.map((f) => f.path));
      for (const old of await walkFiles(t.path)) if (!keep.has(old)) await rm(join(t.path, old));
      for (const f of files) {
        await mkdir(dirname(join(t.path, f.path)), { recursive: true });
        await writeFile(join(t.path, f.path), f.content);
      }
      written.push(await realpath(t.path).catch(() => t.path));
    }
    return written;
  }

  async function settle(name: string, version: number, digest: string, at?: string[]): Promise<void> {
    ctx.record[name] = { version, digest, at: at ?? (await targets(name)).filter((t) => t.present).map((t) => t.path) };
  }

  async function writeTo(path: string, files: SkillFile[]): Promise<void> {
    await rm(path, { recursive: true, force: true });
    for (const f of files) {
      await mkdir(dirname(join(path, f.path)), { recursive: true });
      await writeFile(join(path, f.path), f.content);
    }
  }

  /** Copies a folder into the backup, under a name that says where it came from. */
  async function backUp(name: string, from: string, label: string): Promise<void> {
    const to = join(backupRoot(), "skills", `${name}-${label}`);
    await mkdir(dirname(to), { recursive: true });
    await cp(from, to, { recursive: true });
  }

  /** Moves every folder sync wrote for the skill to the backup, and removes links to them. */
  async function backupAndRemove(name: string): Promise<void> {
    const moved = new Set<string>();
    for (const { key, dir } of ctx.dirs) {
      const where = join(dir, name);
      if (!(await exists(where))) continue;
      const link = (await lstat(where)).isSymbolicLink();
      const real = await realpath(where).catch(() => null);
      if (!real || !roots.some((r) => inside(real, r))) continue; // never reach outside the synced folders
      if (!moved.has(real)) {
        moved.add(real);
        await backUp(name, real, key);
        await rm(real, { recursive: true, force: true });
      }
      if (link) await unlink(where).catch(() => {});
    }
  }

  async function conflict(name: string, base: { version: number; digest: string } | undefined): Promise<void> {
    let got;
    try {
      got = await ctx.api.getSkill(name);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        result.cannot.push({ name, reason: `an agent proposed a skill called ${name} that is waiting for your review in Anywhere. Publish or dismiss it there, or rename this one.` });
        return;
      }
      throw err;
    }
    await writeTo(conflictPath(name), got.files);
    ctx.record[name] = { version: base?.version ?? 0, digest: base?.digest ?? "", mergeBase: got.version, ...(ctx.record[name]?.at ? { at: ctx.record[name]!.at! } : {}) };
    result.conflicts.push({ name, path: conflictPath(name) });
  }

  async function upload(name: string, local: Copy, base: number): Promise<void> {
    try {
      const saved = await ctx.api.putSkill(name, local.files, base);
      result.uploaded.push(name);
      const at = await writeSkill(name, local.files); // the other agents' folders get the same files
      await settle(name, saved.publishedVersion, local.digest, at);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) return conflict(name, ctx.record[name]);
      if (isUserError(err)) {
        result.cannot.push({ name, reason: (err as Error).message });
        return;
      }
      throw err;
    }
  }

  /**
   * Local copies that differ from each other: ask which is right when someone can answer (the
   * others go to the backup and get the chosen one), else report them.
   */
  async function choose(name: string, list: Copy[]): Promise<Copy | null> {
    const distinct = [...new Map(list.map((c) => [c.digest, c])).values()];
    if (ctx.ask && !ctx.yes) {
      const lines = distinct.map((c, i) => `  ${i + 1}) ${c.where}`).join("\n");
      const answer = (await ctx.ask(`The copies of ${name} differ:\n${lines}\nWhich copy is right? [${distinct.map((_, i) => i + 1).join("/")}] `)).trim();
      const pick = distinct[Number(answer) - 1];
      if (pick) {
        for (const c of list) if (c.digest !== pick.digest) await backUp(name, c.real, `copy-${list.indexOf(c) + 1}`);
        return pick;
      }
    }
    result.disagree.push({ name, paths: distinct.map((c) => c.where) });
    return null;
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
    let local = copies.get(name) ?? [];

    // A conflict stays open while its copy is there.
    if (B?.mergeBase !== undefined && (await exists(conflictPath(name)))) {
      result.conflicts.push({ name, path: conflictPath(name) });
      continue;
    }
    if (ctx.onlyKnown && !B && local.length) {
      result.cannot.push({ name, reason: `this folder already has its own ${name} skill, so the one from Anywhere isn't written here.` });
      continue;
    }
    const why = await blocked(name);
    if (why) {
      result.cannot.push({ name, reason: why });
      continue;
    }

    if (!B) {
      if (!local.length) {
        if (R && wanted) {
          const got = await ctx.api.getSkill(name);
          const at = await writeSkill(name, got.files);
          await settle(name, got.version, got.digest, at);
          result.written.push(name);
        }
        continue;
      }
      if (R && !wanted) {
        result.cannot.push({ name, reason: `In Anywhere, ${name} is in your library or turned off, so it isn't synced here. Rename one of them to keep both.` });
        continue;
      }
      if (new Set(local.map((c) => c.digest)).size > 1) {
        const pick = await choose(name, local);
        if (!pick) continue;
        local = [pick];
      }
      if (!R) {
        if (first) firstUploads.push({ name, local: local[0]! });
        else await upload(name, local[0]!, 0);
        continue;
      }
      if (local[0]!.digest === R.digest) {
        const at = (await targets(name)).some((t) => !t.present) ? await writeSkill(name, local[0]!.files) : undefined;
        await settle(name, R.publishedVersion, R.digest, at);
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
      const at = await writeSkill(name, got.files);
      await settle(name, got.version, got.digest, at);
      result.restored.push(name);
      continue;
    }
    // A copy in a folder this skill was never synced into is that folder's own, not an edit.
    const unseen = B.at ? local.filter((c) => !B.at!.includes(c.real) && c.digest !== B.digest) : [];
    if (unseen.length) {
      result.disagree.push({ name, paths: [...new Set([...local.map((c) => c.where)])] });
      continue;
    }
    let changed = local.filter((c) => c.digest !== B.digest);
    if (new Set(changed.map((c) => c.digest)).size > 1) {
      const pick = await choose(name, changed);
      if (!pick) continue;
      changed = [pick];
    }
    const L = changed[0];
    const remoteChanged = B.mergeBase !== undefined ? R.publishedVersion !== B.mergeBase : R.digest !== B.digest;
    const base = B.mergeBase ?? B.version;
    if (!L && !remoteChanged) {
      if ((await targets(name)).some((t) => !t.present)) await settle(name, B.version, B.digest, await writeSkill(name, local[0]!.files));
      continue;
    }
    if (L && !remoteChanged) {
      await upload(name, L, base);
      continue;
    }
    if (!L && remoteChanged) {
      const got = await ctx.api.getSkill(name);
      const at = await writeSkill(name, got.files);
      await settle(name, got.version, got.digest, at);
      result.written.push(name);
      continue;
    }
    if (L!.digest === R.digest) {
      await settle(name, R.publishedVersion, R.digest, await writeSkill(name, L!.files));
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
