import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { sep } from "node:path";
import { join } from "node:path";
import { bundleDigest } from "./digest.js";

/*
 * What on disk is a skill. A top-level folder with a SKILL.md, read the way the server will check
 * it, so a skill that cannot be stored is reported before anything is sent. Folders other tools
 * manage are never touched: dot-folders (.trash, Codex's .system), codex-* system skills, the
 * anywhere skill (installed by anywr itself) and folders without a SKILL.md (Claude's synced/).
 */

export type SkillFile = { path: string; content: string };
export type LocalSkill = { name: string; realDirs: string[]; files: SkillFile[]; digest: string };
export type Cannot = { name: string; where: string; reason: string };
export type Disagree = { name: string; copies: { where: string; digest: string }[] };
export type Discovered = { skills: LocalSkill[]; cannot: Cannot[]; disagree: Disagree[] };

// The same limits and file types as the server (packages/server/src/skills/bundle.ts).
export const LIMITS = { maxFiles: 100, maxFileBytes: 524288, maxBundleBytes: 4194304, maxSegments: 4 };
export const TEXT_TYPES = ["md", "txt", "json", "yaml", "yml", "mjs", "js", "ts", "py", "sh", "cjs", "css", "html", "xml", "xsd", "svg", "csv", "toml"];
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const RESERVED = ["anywhere", "personal"];

/** A folder this tool never syncs, whatever it holds. */
export function managedElsewhere(name: string): boolean {
  return name.startsWith(".") || name.startsWith("codex-") || name === "anywhere";
}

class Refused extends Error {}

async function walk(root: string, rel: string, out: string[]): Promise<void> {
  for (const e of await readdir(join(root, rel), { withFileTypes: true })) {
    if (e.name.startsWith(".")) continue; // marker files such as .SOURCE stay on disk
    const r = rel ? `${rel}/${e.name}` : e.name;
    const l = await lstat(join(root, r));
    if (l.isSymbolicLink()) {
      // A linked file is read through its link; a linked folder could loop or lead anywhere.
      const s = await stat(join(root, r)).catch(() => null);
      if (!s) throw new Refused(`${r} is a link that leads nowhere.`);
      if (s.isDirectory()) throw new Refused(`${r} is a link to a folder, which a skill can't hold.`);
      out.push(r);
    } else if (l.isDirectory()) await walk(root, r, out);
    else if (l.isFile()) out.push(r);
  }
}

/** Whether path is root itself or inside it. */
export const inside = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** The top-level name: and description: of a SKILL.md. */
function frontmatter(text: string): { name?: string; description?: string } {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---") return {};
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end === -1) return {};
  const out: Record<string, string> = {};
  for (let i = 1; i < end; i++) {
    const m = /^(name|description):(?:\s+(.*))?$/.exec(lines[i]!);
    if (!m) continue;
    let v = (m[2] ?? "").trim();
    if (/^[>|][-+]?$/.test(v)) v = lines[i + 1]?.trim() ?? "";
    out[m[1]!] = v.replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

async function readSkill(name: string, dir: string): Promise<SkillFile[]> {
  if (!NAME_RE.test(name) || RESERVED.includes(name)) {
    throw new Refused(`"${name}" is not a name Anywhere can store: use lowercase letters, numbers and dashes.`);
  }
  const paths: string[] = [];
  await walk(dir, "", paths);
  if (paths.length > LIMITS.maxFiles) throw new Refused(`it has ${paths.length} files; a skill can have at most ${LIMITS.maxFiles}.`);
  const files: SkillFile[] = [];
  let total = 0;
  for (const p of paths.sort()) {
    const segments = p.split("/");
    if (segments.length > LIMITS.maxSegments || !segments.every((s) => SEGMENT_RE.test(s))) throw new Refused(`${p} is nested too deep or has a name Anywhere can't store.`);
    const ext = p.includes(".") ? p.split(".").pop()!.toLowerCase() : "";
    if (!TEXT_TYPES.includes(ext)) throw new Refused(`${p} is a file type skills can't hold (only text files are synced).`);
    const bytes = await readFile(join(dir, p));
    if (bytes.includes(0)) throw new Refused(`${p} is not a text file.`);
    const text = bytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes)) throw new Refused(`${p} isn't UTF-8 text, so syncing it would change its characters.`);
    if (bytes.length > LIMITS.maxFileBytes) throw new Refused(`${p} is ${bytes.length} bytes; files are limited to ${LIMITS.maxFileBytes}.`);
    total += bytes.length;
    files.push({ path: p, content: text });
  }
  if (total > LIMITS.maxBundleBytes) throw new Refused(`it is ${total} bytes in all; a skill is limited to ${LIMITS.maxBundleBytes}.`);
  const fm = frontmatter(files.find((f) => f.path === "SKILL.md")!.content);
  if (fm.name !== name) throw new Refused(`its SKILL.md says name: ${fm.name ?? "(missing)"}, but the folder is called ${name}.`);
  if (!fm.description) throw new Refused("its SKILL.md has no description:.");
  return files;
}

export type Copy = { where: string; real: string; files: SkillFile[]; digest: string };

/** Every copy of every skill in the given folders, by name; a symlink and its target are one copy. */
export async function collect(dirs: { key: string; dir: string }[]): Promise<{ copies: Map<string, Copy[]>; cannot: Cannot[] }> {
  const copies = new Map<string, Copy[]>();
  const cannot: Cannot[] = [];
  const seenReal = new Set<string>();
  // A link may point anywhere; only folders inside the synced folders are ever read or written.
  const roots = (await Promise.all(dirs.map((d) => realpath(d.dir).catch(() => null)))).filter((r): r is string => r !== null);
  for (const { dir } of dirs) {
    let entries: string[];
    try {
      entries = (await readdir(dir)).sort();
    } catch {
      continue; // no such folder yet
    }
    for (const name of entries) {
      if (managedElsewhere(name)) continue;
      const where = join(dir, name);
      let real: string;
      try {
        real = await realpath(where); // a symlink and its target are one folder
        if (!(await stat(real)).isDirectory()) continue;
        await stat(join(real, "SKILL.md"));
      } catch {
        continue; // not a skill folder, or a broken link
      }
      if (seenReal.has(real)) continue;
      seenReal.add(real);
      if (!roots.some((r) => inside(real, r))) {
        if (!cannot.some((c) => c.name === name)) cannot.push({ name, where, reason: `${where} is a link to a folder outside your skills folders, so it is left alone.` });
        continue;
      }
      try {
        const files = await readSkill(name, real);
        const list = copies.get(name) ?? [];
        list.push({ where, real, files, digest: bundleDigest(files) });
        copies.set(name, list);
      } catch (err) {
        // One unreadable skill never stops the others.
        const reason = err instanceof Refused ? err.message : `it couldn't be read (${(err as Error).message}).`;
        if (!cannot.some((c) => c.name === name)) cannot.push({ name, where, reason });
      }
    }
  }
  for (const c of cannot) copies.delete(c.name);
  return { copies, cannot };
}

/** Every skill in the given folders, merged by name. */
export async function discover(dirs: { key: string; dir: string }[]): Promise<Discovered> {
  const { copies, cannot } = await collect(dirs);
  const skills: LocalSkill[] = [];
  const disagree: Disagree[] = [];
  for (const [name, list] of [...copies].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (new Set(list.map((c) => c.digest)).size > 1) {
      disagree.push({ name, copies: list.map((c) => ({ where: c.where, digest: c.digest })) });
      continue;
    }
    skills.push({ name, realDirs: list.map((c) => c.real), files: list[0]!.files, digest: list[0]!.digest });
  }
  return { skills, cannot, disagree };
}
