import { AppError } from "./errors.js";

export const STANDARD_PAGES = ["overview.md", "plan.md", "where.md", "rules.md", "decisions.md", "open-questions.md", "ideas.md", "log.md"] as const;
export type StandardPath = (typeof STANDARD_PAGES)[number];

export const MAX_PAGE_BYTES = 256 * 1024;
export const MAX_BODY_BYTES = 1024 * 1024;

const PATH_RE = /^[a-z0-9][a-z0-9-]{0,62}(\/[a-z0-9][a-z0-9-]{0,62})?\.md$/;
const SLUG_RE = /^[a-z0-9-]{1,64}$/;

export function isStandardPage(path: string): path is StandardPath {
  return (STANDARD_PAGES as readonly string[]).includes(path);
}

/** The prefix of a private note's path: `me/<page path>`. */
export const PRIVATE_PREFIX = "me/";

export function isPrivatePath(path: string): boolean {
  return typeof path === "string" && path.startsWith(PRIVATE_PREFIX);
}

/** What follows `me/` in a private note: a page path that is not itself under `me/`. */
function isNoteName(rest: string): boolean {
  return PATH_RE.test(rest) && !isPrivatePath(rest);
}

/**
 * A page path. With `privateNotes`, `me/` followed by any valid page path not itself under
 * `me/` is accepted too (a private note: `me/topics/x.md`, never `me/me/x.md`); without it only ordinary paths are, as before sharing existed.
 */
export function assertPath(path: string, opts: { privateNotes?: boolean } = {}): void {
  const ok =
    typeof path === "string" && (PATH_RE.test(path) || (opts.privateNotes === true && isPrivatePath(path) && isNoteName(path.slice(PRIVATE_PREFIX.length))));
  if (!ok) {
    throw new AppError(
      422,
      "invalid_path",
      `"${path}" is not a valid page path. Use lowercase letters, digits and hyphens, at most two segments, ending in .md (e.g. "topics/pricing.md").`,
    );
  }
}

export function assertSlug(slug: string): void {
  if (!SLUG_RE.test(slug)) {
    throw new AppError(422, "invalid_slug", `"${slug}" is not a valid project slug: use 1-64 of [a-z0-9-].`);
  }
}

export const PROJECT_STATUSES = ["active", "paused", "archived"] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];
export const MAX_GROUP = 80;
export const MAX_REPOS = 20;

/**
 * A repository as one comparable string, "host/owner/name" in lowercase, from any of the ways a
 * remote is written: git@github.com:Owner/Name.git, https://github.com/Owner/Name,
 * ssh://git@host/owner/name.git or github.com/owner/name. Returns null for anything else.
 */
export function normalizeRepo(input: unknown): string | null {
  if (typeof input !== "string") return null;
  let s = input.trim();
  if (!s || s.length > 300) return null;
  s = s.replace(/^[a-z+]+:\/\//i, "").replace(/^[^@/]+@/, "");
  // scp-like form: host:owner/name
  s = s.replace(/^([^/:]+):(?!\d+\/)/, "$1/");
  // a port after the host
  s = s.replace(/^([^/:]+):\d+\//, "$1/");
  s = s.replace(/\.git\/?$/i, "").replace(/\/+$/, "").toLowerCase();
  return /^[a-z0-9.-]+\.[a-z]{2,}(\/[a-z0-9._-]+){2,3}$/.test(s) ? s : null;
}

/** Lowercase, runs of other characters become "-", trimmed to 64. */
export function deriveSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}
