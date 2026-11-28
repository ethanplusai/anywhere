import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { Api } from "../api.js";
import { tokenFor } from "../config.js";
import { pull, push, type SyncResult } from "../engine.js";
import { findLinked, writeLink, type Linked } from "../link.js";
import { renderSync } from "../render.js";
import { claudeRoot, skillDirs } from "./locations.js";
import { syncSkills, type SkillSyncResult } from "./skills-sync.js";
import type { SyncState } from "./state.js";

/*
 * In a linked folder, anywr sync also keeps the project's pages in step (pull, then push) and
 * writes the project's skills: the person's Library skills with any of the tags the project names,
 * as the folder's own skills (<root>/.claude/skills, <root>/.agents/skills). Those folders are
 * listed in .git/info/exclude, so they never get committed and nobody else's clone is touched.
 */

export type ProjectSyncResult = { project: string; pages: SyncResult[]; skills: SkillSyncResult } | null;

function git(args: string[], cwd: string): Promise<string | null> {
  return new Promise((resolve) => execFile("git", args, { cwd }, (err, out) => resolve(err ? null : String(out).trim())));
}

/** Adds `/<path>/` lines to the repository's .git/info/exclude for each folder, once. */
async function excludeInGit(root: string, folders: string[]): Promise<void> {
  if (!folders.length) return;
  const top = await git(["rev-parse", "--show-toplevel"], root);
  const rel = await git(["rev-parse", "--git-path", "info/exclude"], root);
  if (!top || !rel) return; // not a git repository
  const file = isAbsolute(rel) ? rel : join(root, rel);
  const existing = await readFile(file, "utf8").catch(() => "");
  const have = new Set(existing.split("\n").map((l) => l.trim()));
  const add = folders.map((f) => `/${relative(top, f).split("\\").join("/")}/`).filter((l) => !have.has(l));
  if (!add.length) return;
  await mkdir(dirname(file), { recursive: true });
  const sep = existing === "" || existing.endsWith("\n") ? "" : "\n";
  await writeFile(file, `${existing}${sep}# Skills written by anywr sync\n${add.join("\n")}\n`);
}

export async function syncProject(o: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  state: SyncState;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  now: () => Date;
}): Promise<ProjectSyncResult> {
  let linked: Linked;
  try {
    linked = await findLinked(o.cwd);
  } catch {
    return null; // not in a linked folder
  }
  const api = new Api(linked.link.server, await tokenFor(o.env, linked.link.server), o.sleep ? { sleep: o.sleep } : {});
  if (o.signal) api.signal = o.signal;
  const ctx = { dir: linked.dir, link: linked.link, api };
  const pages: SyncResult[] = [];
  try {
    pages.push(await pull(ctx));
    pages.push(await push(ctx));
  } finally {
    await writeLink(linked.dir, linked.link);
  }

  const { project } = await api.getProject(linked.link.project);
  const tags = project.skillTags ?? [];
  // The same agents as the person's own folders: Claude Code reads .claude/skills, the others
  // read .agents/skills.
  const here = skillDirs(o.env).filter((d) => o.state.locations[d.key] !== false);
  const dirs = here.map((d) => ({ key: d.key, dir: join(linked.root, d.key === "claude" ? ".claude" : ".agents", "skills") }));
  if (!dirs.length && existsSync(claudeRoot(o.env))) dirs.push({ key: "claude", dir: join(linked.root, ".claude", "skills") });
  linked.link.skills ??= {};
  let skills: SkillSyncResult;
  try {
    skills = await syncSkills({
      api,
      env: o.env,
      dirs,
      record: linked.link.skills,
      wanted: (s) => s.mode === "library" && s.enabled && s.tags.some((t) => tags.includes(t)),
      yes: true,
      onlyKnown: true,
      now: o.now,
    });
  } finally {
    if (!Object.keys(linked.link.skills).length) delete linked.link.skills;
    await writeLink(linked.dir, linked.link);
  }
  await excludeInGit(
    linked.root,
    Object.keys(linked.link.skills ?? {}).flatMap((name) => dirs.map((d) => join(d.dir, name))),
  );
  return { project: linked.link.project, pages, skills };
}

/** What the run did, for the person. */
export function renderProject(r: NonNullable<ProjectSyncResult>): { out: string; err: string } {
  let out = "";
  let err = "";
  for (const [i, p] of r.pages.entries()) {
    const x = renderSync(i === 0 ? "pull" : "push", r.project, p);
    out += x.out;
    err += x.err;
  }
  const s = r.skills;
  const line = (label: string, names: string[]) => (names.length ? `${label}: ${names.join(", ")}\n` : "");
  out += line(`Project skills for ${r.project}, written here`, s.written);
  out += line(`Project skills uploaded`, s.uploaded);
  out += line(`Project skills removed here (a copy is in the backup folder)`, s.removed);
  for (const c of s.conflicts) err += `Conflict: project skill ${c.name} changed here and in Anywhere. Anywhere's copy is in ${c.path}. Merge it into the skill's folder, delete that copy, then run anywr sync.\n`;
  for (const d of s.disagree) err += `Project skill ${d.name} differs between ${d.paths.join(" and ")}. Keep the copy you want in each place, then run anywr sync.\n`;
  for (const c of s.cannot) err += `Can't sync project skill ${c.name}: ${c.reason}\n`;
  return { out, err };
}
