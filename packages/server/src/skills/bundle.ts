import { sha256Hex } from "../auth/crypto.js";
import { AppError } from "../service/errors.js";
import { describeSecrets, findSecrets } from "../service/secrets.js";

/*
 * A person's own skill: a SKILL.md and the files next to it. Everything here is checked before a
 * skill is stored, and again when it is read back, so what is served always matches its digest.
 */

export interface SkillFileInput {
  path: string;
  content: string;
}

export interface BundleFile {
  path: string;
  content: string;
  size: number;
  sha256: string;
  mimeType: string;
}

export interface Bundle {
  name: string;
  frontmatter: Record<string, string>;
  /** SKILL.md first, the rest by path. */
  files: BundleFile[];
  size: number;
  containsCode: boolean;
}

export const SKILL_LIMITS = { maxSkills: 200, maxFiles: 100, maxFileBytes: 524288, maxBundleBytes: 4194304 } as const;
export const MAX_TAGS = 10;
export const RESERVED_SKILL_NAMES = ["anywhere", "personal"] as const;
const MAX_DESCRIPTION = 1024;

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MAX_SEGMENTS = 4;

const MIME: Record<string, string> = {
  md: "text/markdown",
  txt: "text/plain",
  json: "application/json",
  yaml: "application/yaml",
  yml: "application/yaml",
  mjs: "text/javascript",
  js: "text/javascript",
  ts: "text/javascript",
  py: "text/x-python",
  sh: "text/x-shellscript",
  cjs: "text/javascript",
  css: "text/css",
  html: "text/html",
  xml: "application/xml",
  xsd: "application/xml",
  svg: "image/svg+xml",
  csv: "text/csv",
  toml: "application/toml",
};
const CODE = new Set(["mjs", "cjs", "js", "ts", "py", "sh"]);

const invalid = (message: string) => new AppError(422, "invalid_skill", message);

export function assertSkillName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !NAME_RE.test(name)) {
    throw new AppError(422, "invalid_body", "A skill name is lowercase letters, numbers and dashes, at most 64 characters, starting with a letter or number.");
  }
  if ((RESERVED_SKILL_NAMES as readonly string[]).includes(name)) {
    throw new AppError(422, "invalid_body", `"${name}" is reserved. Pick another name for the skill.`);
  }
}

export function assertTag(tag: unknown): asserts tag is string {
  if (typeof tag !== "string" || !NAME_RE.test(tag)) {
    throw new AppError(422, "invalid_body", "A tag is lowercase letters, numbers and dashes, at most 64 characters, such as web-design.");
  }
}

/**
 * One digest for a whole skill, computed the same way by the server and the anywr command: files
 * sorted by path, each as `path NUL sha256(content) LF`, and the sha256 of that.
 */
export function bundleDigest(files: { path: string; content: string }[]): string {
  const lines = files
    .map((f) => ({ path: f.path, sha: sha256Hex(Buffer.from(f.content, "utf8")) }))
    .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))
    .map((f) => `${f.path}\0${f.sha}\n`)
    .join("");
  return sha256Hex(Buffer.from(lines, "utf8"));
}

function unquote(v: string): string {
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) return v.slice(1, -1);
  return v;
}

/**
 * The top-level `key: value` entries of a SKILL.md's frontmatter, including `>` and `|` blocks.
 * Nested maps and lists (such as `metadata:` or `allowed-tools:`) are left out; the file itself is
 * served unchanged.
 */
export function parseSkillFrontmatter(text: string): Record<string, string> {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---") throw invalid("SKILL.md must start with frontmatter: a --- line, then name: and description:, then another --- line.");
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end === -1) throw invalid("SKILL.md's frontmatter has no closing --- line.");
  const block = lines.slice(1, end);
  const out: Record<string, string> = {};
  for (let i = 0; i < block.length; i++) {
    const line = block[i]!;
    const kv = /^([A-Za-z][\w-]*):(?:\s+(.*))?$/.exec(line);
    if (!kv) continue; // indented lines of a nested value, comments, blank lines
    const key = kv[1]!;
    const value = (kv[2] ?? "").trim();
    if (value === ">" || value === "|" || value === ">-" || value === "|-") {
      const body: string[] = [];
      while (i + 1 < block.length && (/^\s+\S/.test(block[i + 1]!) || block[i + 1]!.trim() === "")) body.push(block[++i]!.trim());
      while (body.length && body[body.length - 1] === "") body.pop();
      out[key] = value.startsWith(">") ? body.join(" ").replace(/\s+/g, " ").trim() : body.join("\n");
      continue;
    }
    if (value === "") {
      // A nested map or list: skip its indented lines.
      while (i + 1 < block.length && /^\s/.test(block[i + 1]!)) i++;
      continue;
    }
    out[key] = unquote(value);
  }
  return out;
}

function checkPath(path: unknown): string {
  if (typeof path !== "string") throw invalid("Each file needs a path, such as SKILL.md or scripts/run.py.");
  const segments = path.split("/");
  if (segments.length > MAX_SEGMENTS || !segments.every((s) => SEGMENT_RE.test(s) && s !== "." && s !== "..")) {
    throw invalid(`"${path.slice(0, 120)}" is not a file path a skill can have. Use letters, numbers, dots, dashes and underscores, at most ${MAX_SEGMENTS} folders deep.`);
  }
  const ext = path.includes(".") ? path.split(".").pop()!.toLowerCase() : "";
  if (!MIME[ext]) throw invalid(`"${path}" has a file type skills can't hold. Use ${Object.keys(MIME).map((e) => `.${e}`).join(", ")}.`);
  return path;
}

export function checkBundle(name: string, files: SkillFileInput[]): Bundle {
  assertSkillName(name);
  if (!Array.isArray(files) || files.length === 0) throw invalid("A skill needs a SKILL.md.");
  if (files.length > SKILL_LIMITS.maxFiles) throw invalid(`A skill can have at most ${SKILL_LIMITS.maxFiles} files; this one has ${files.length}.`);
  const seen = new Set<string>();
  const checked: BundleFile[] = [];
  let size = 0;
  let containsCode = false;
  for (const f of files) {
    const path = checkPath(f?.path);
    if (seen.has(path)) throw invalid(`"${path}" appears twice.`);
    seen.add(path);
    if (typeof f.content !== "string") throw invalid(`"${path}" has no content.`);
    const bytes = Buffer.from(f.content, "utf8");
    if (bytes.length > SKILL_LIMITS.maxFileBytes) {
      throw new AppError(422, "too_large", `"${path}" is ${bytes.length} bytes; a skill's files are limited to ${SKILL_LIMITS.maxFileBytes} bytes each.`);
    }
    const found = findSecrets(f.content);
    if (found.length) {
      throw new AppError(
        422,
        "contains_secret",
        `"${path}" looks like it contains a secret: ${describeSecrets(found)}. Anywhere does not store keys, tokens or passwords. Remove it, or say where it is kept instead, and save again.`,
        { secrets: found },
      );
    }
    const ext = path.split(".").pop()!.toLowerCase();
    if (CODE.has(ext)) containsCode = true;
    size += bytes.length;
    checked.push({ path, content: f.content, size: bytes.length, sha256: sha256Hex(bytes), mimeType: MIME[ext]! });
  }
  if (size > SKILL_LIMITS.maxBundleBytes) {
    throw new AppError(422, "too_large", `This skill is ${size} bytes in all; a skill is limited to ${SKILL_LIMITS.maxBundleBytes} bytes.`);
  }
  const skillMd = checked.find((f) => f.path === "SKILL.md");
  if (!skillMd) throw invalid("A skill needs a SKILL.md at its top level.");
  const frontmatter = parseSkillFrontmatter(skillMd.content);
  if (frontmatter.name !== name) throw invalid(`SKILL.md says name: ${frontmatter.name ?? "(missing)"}, but the skill is called "${name}". Make them match.`);
  const description = frontmatter.description ?? "";
  if (!description.trim() || description.length > MAX_DESCRIPTION) {
    throw invalid(`SKILL.md needs a description: of 1 to ${MAX_DESCRIPTION} characters. Agents use it to decide when the skill applies.`);
  }
  const rest = checked.filter((f) => f !== skillMd).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { name, frontmatter, files: [skillMd, ...rest], size, containsCode };
}

/**
 * A stored skill as it is served: sizes, digests and types computed from its bytes, without the
 * checks a new version must pass. A skill saved under older rules keeps working, and can still be
 * read, exported and deleted, if the checks are tightened later.
 */
export function storedBundle(name: string, files: SkillFileInput[]): Bundle {
  let size = 0;
  let containsCode = false;
  const built: BundleFile[] = files.map((f) => {
    const bytes = Buffer.from(f.content, "utf8");
    const ext = f.path.includes(".") ? f.path.split(".").pop()!.toLowerCase() : "";
    if (CODE.has(ext)) containsCode = true;
    size += bytes.length;
    return { path: f.path, content: f.content, size: bytes.length, sha256: sha256Hex(bytes), mimeType: MIME[ext] ?? "text/plain" };
  });
  const skillMd = built.find((f) => f.path === "SKILL.md");
  let frontmatter: Record<string, string>;
  try {
    frontmatter = skillMd ? parseSkillFrontmatter(skillMd.content) : {};
  } catch {
    frontmatter = {};
  }
  const rest = built.filter((f) => f !== skillMd).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { name, frontmatter: { ...frontmatter, name }, files: skillMd ? [skillMd, ...rest] : rest, size, containsCode };
}
