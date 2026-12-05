import type { Db } from "../db/db.js";
import { newId, sha256Hex } from "../auth/crypto.js";
import type { Layout } from "../content/layout.js";
import { DEFAULT_LIMITS, type Limits } from "../config.js";
import { assertTag, MAX_TAGS } from "../skills/bundle.js";
import { nameOrEmail } from "../auth/users.js";
import { AppError } from "./errors.js";
import { cleanName } from "./names.js";
import { describeSecrets, findSecrets } from "./secrets.js";
import {
  MAX_PAGE_BYTES,
  STANDARD_PAGES,
  assertPath,
  assertSlug,
  isPrivatePath,
  PRIVATE_PREFIX,
  deriveSlug,
  isStandardPage,
  MAX_GROUP,
  MAX_REPOS,
  normalizeRepo,
  PROJECT_STATUSES,
  type ProjectStatus,
  type StandardPath,
} from "./validate.js";

// Shapes from docs/api.md.
export interface Project {
  slug: string;
  name: string;
  description: string;
  /** The business or group it belongs to, such as a company or "Personal"; empty when none. */
  group: string;
  status: ProjectStatus;
  /** Code repositories that make up the project, each as "host/owner/name". */
  repos: string[];
  /** Skill tags it uses: Library skills with any of them load where the project is open. */
  skillTags: string[];
  updatedAt: string;
  /**
   * Who else is on the project, from the viewer's side; null when nobody. Absent when the server
   * has sharing off, so nothing about sharing shows.
   */
  sharing?: Sharing | null;
}

/** The other person on a shared project, as the viewer sees it. */
export interface Sharing {
  /** The viewer's own role. */
  role: "owner" | "member";
  otherUserId: string;
  otherName: string;
}

/** What a person may do with a project they asked for by slug. */
export interface Access {
  row: ProjectRow;
  role: "owner" | "member";
  /** The slug in the viewer's own list: a member's can differ from the owner's. */
  viewerSlug: string;
  sharing: Sharing | null;
}

/** One share ended when two people stopped being collaborators. */
export interface EndedShare {
  /** The owner's slug. */
  slug: string;
  name: string;
  ownerId: string;
  memberId: string;
  /** Slug of the new project holding the member's private notes, or null when they had none. */
  rescued: string | null;
}

/** A member whose private notes were saved when a shared project or its owner's account was deleted. */
export interface RescuedMember {
  memberId: string;
  projectName: string;
  /** Slug of the new project holding their notes, or null when they had none. */
  rescued: string | null;
}

/** A shared project someone left by deleting their account: its owner is told, as with any leave. */
export interface LeftProject {
  ownerId: string;
  projectName: string;
}

/** What can be set on a project after it is made, and on create besides name and slug. */
export interface ProjectDetails {
  name?: unknown;
  description?: unknown;
  group?: unknown;
  status?: unknown;
  repos?: unknown;
  skillTags?: unknown;
}
export interface PageMeta {
  path: string;
  version: number;
  sha256: string;
  size: number;
  updatedAt: string;
  /**
   * True for a private note (path `me/...`), which only the viewer can see. Absent when the server
   * has sharing off, so nothing about sharing shows.
   */
  private?: boolean;
}

/** Who a write on a project is for: everyone on it, or the writer alone (a private note). */
export type Audience = "shared" | "me";
/** The last argument of every page write. `for` is required on a shared project. */
export interface WriteOptions {
  for?: Audience;
}
export interface Page extends PageMeta {
  content: string;
}
export interface PageSummary extends PageMeta {
  firstLine: string;
}
export interface ProjectSummary extends Project {
  pages: number;
  lastActor: string | null;
}
export interface Revision {
  version: number;
  size: number;
  via: string;
  /** Who made it: their display name, or their email. Revisions from before people were recorded are the owner's. */
  person: string | null;
  actor: string | null;
  deleted: boolean;
  createdAt: string;
}
/** One entry in a project's Changes timeline: a page change or something that happened to its sharing. */
export interface Change {
  at: string;
  person: string | null;
  actor: string | null;
  kind: "write" | "append" | "delete" | "restore" | "shared" | "unshared" | "left" | "moved_to_shared";
  path: string | null;
  version: number | null;
  /** Pass as `before` to list the entries after this one. Opaque. */
  cursor: string;
}
/** The other person's changes since the viewer last looked; `since` is null when they never have. */
export interface SinceLastSeen {
  since: string | null;
  changes: Change[];
}
export interface Briefing {
  project: Project;
  pages: Partial<Record<StandardPath, Page>>;
  recent: { path: string; version: number; via: string; person: string | null; actor: string | null; deleted: boolean; createdAt: string }[];
  stale: { path: string; updatedAt: string }[];
  /** With sharing on: what the other person changed since the viewer last looked. */
  since?: SinceLastSeen;
}
export interface Activity {
  project: string;
  projectName: string;
  path: string;
  version: number;
  via: string;
  person: string | null;
  actor: string | null;
  deleted: boolean;
  live: boolean;
  createdAt: string;
}
export interface SearchResult {
  project: string;
  path: string;
  version: number;
  snippet: string;
}

export interface ProjectRow {
  id: string;
  user_id: string;
  slug: string;
  name: string;
  description: string;
  group_name: string;
  status: string;
  repos: unknown;
  skill_tags: unknown;
  updated_at: Date;
}
interface PageRow {
  id: string;
  path: string;
  content: Buffer;
  version: number;
  sha256: string;
  size: number;
  updated_at: Date;
  deleted_at: Date | null;
  /** The one person who can see this page, or null for a page everyone on the project sees. */
  private_to: string | null;
}

const toProject = (r: ProjectRow): Project => ({
  slug: r.slug,
  name: r.name,
  description: r.description,
  group: r.group_name ?? "",
  status: (PROJECT_STATUSES as readonly string[]).includes(r.status) ? (r.status as ProjectStatus) : "active",
  repos: repoList(r.repos),
  skillTags: repoList(r.skill_tags),
  updatedAt: new Date(r.updated_at).toISOString(),
});

/** jsonb arrives parsed from pg and PGlite alike; anything else is treated as no repos. */
function repoList(v: unknown): string[] {
  const arr = typeof v === "string" ? (JSON.parse(v) as unknown) : v;
  return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : [];
}
/** `withPrivate` is the server's sharing setting: with it off, pages carry no private flag. */
const toMeta = (r: PageRow, withPrivate: boolean): PageMeta => ({
  path: r.path,
  version: r.version,
  sha256: r.sha256,
  size: r.size,
  updatedAt: new Date(r.updated_at).toISOString(),
  ...(withPrivate ? { private: r.private_to != null } : {}),
});
const toPage = (r: PageRow, withPrivate: boolean): Page => ({ ...toMeta(r, withPrivate), content: r.content.toString("utf8") });

const PAGE_META_COLS = "id, path, version, sha256, size, updated_at, deleted_at, private_to";
/**
 * The one rule for private notes, on every page query: shared pages, and the viewer's own private
 * notes, never anyone else's. `p` is the pages alias with its dot ("" for none); `viewer` is the
 * SQL parameter holding the viewer's id.
 */
const SEEN_BY = (p: string, viewer: string) => `(${p}private_to IS NULL OR ${p}private_to = ${viewer})`;
const PAGE_COLS = `${PAGE_META_COLS}, content`;
const MAX_NAME = 200;
const MAX_DESCRIPTION = 1000;
const PROJECT_COLS = "id, user_id, slug, name, description, group_name, status, repos, skill_tags, updated_at";
/** The same columns from a query that calls projects "p". */
const P_COLS = PROJECT_COLS.split(", ")
  .map((c) => `p.${c}`)
  .join(", ");
/**
 * Page count and who changed the project last, for the web list; `t` names the projects table.
 * $1 must be the viewer's id: someone else's private notes are neither counted nor named.
 */
const SUMMARY_COLS = (t: string) => `(SELECT count(*) FROM pages pg WHERE pg.project_id = ${t}.id AND pg.deleted_at IS NULL AND ${SEEN_BY("pg.", "$1")}) AS pages,
                (SELECT r.actor FROM revisions r JOIN pages pg ON pg.id = r.page_id
                  WHERE pg.project_id = ${t}.id AND ${SEEN_BY("pg.", "$1")} ORDER BY r.created_at DESC, r.version DESC LIMIT 1) AS last_actor`;
/** SQL for a person's name as others see it: their display name, or their email. */
const NAME_OF = (u: string) => `COALESCE(NULLIF(${u}.display_name, ''), ${u}.email)`;
/**
 * The one rule for who made a revision or a sharing event. `r` is the table alias, `owner` SQL for
 * the project owner's id (NULL for events, which always record who did them). Add `join` to the FROM clause; `name` is the person shown: their name now while their
 * account exists, the name they had when they wrote it plus " (account deleted)" once it does not,
 * and the owner for revisions from before people were recorded (neither column set). `id` is who
 * made it, NULL for a deleted account, so to every viewer that is someone else.
 */
const AUTHOR = (r: string, owner: string) => {
  const by = `${r}_by`;
  return {
    join: `LEFT JOIN users ${by} ON ${by}.id = ${r}.user_id`,
    name: `CASE WHEN ${by}.id IS NOT NULL THEN ${NAME_OF(by)}
                WHEN ${r}.person_name IS NOT NULL THEN ${r}.person_name || ' (account deleted)'
                ELSE (SELECT ${NAME_OF("o")} FROM users o WHERE o.id = ${owner}) END`,
    id: `CASE WHEN ${r}.user_id IS NOT NULL THEN ${r}.user_id WHEN ${r}.person_name IS NOT NULL THEN NULL ELSE ${owner} END`,
  };
};
/** SQL for the name stored with a revision at write time, from the writer's id parameter. */
const NAME_NOW = (id: string) => `(SELECT ${NAME_OF("w")} FROM users w WHERE w.id = ${id})`;
/** Bytes of each page read for get_project's first lines (audit D3). */
const HEAD_BYTES = 1024;
/** Characters of a page ts_headline looks at for a snippet (audit D4). */
const SNIPPET_SOURCE_CHARS = 20_000;
/** Changes listed at once, by default and at most. */
const CHANGES_LIMIT = 50;

/** A Changes cursor back into the time (to the microsecond) and key of the entry it came from. */
function readCursor(cursor: unknown): { at: string; key: string } {
  const bad = () => new AppError(422, "invalid_body", "before must be the cursor of an entry from an earlier list of changes.");
  if (typeof cursor !== "string" || cursor.length > 200) throw bad();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw bad();
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) throw bad();
  const [at, key] = parsed as unknown[];
  if (typeof at !== "string" || !/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(\.\d{1,6})?([+-]\d\d(:?\d\d)?|Z)?$/.test(at)) throw bad();
  if (typeof key !== "string" || !/^(r:[A-Za-z0-9_-]{1,64}:\d{10}|e:\d{20})$/.test(key)) throw bad();
  return { at, key };
}
/** Pages fetched per round trip while streaming an export. */
export const EXPORT_BATCH = 16;

export interface Usage {
  bytes: number;
  projects: number;
  limits: Limits;
}

type Via = "write" | "append" | "restore";

function mb(bytes: number): string {
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

/** NUL and other C0 controls (except tab) have no place in a name or description (audit D8). */
function hasControl(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if ((code < 0x20 && code !== 0x09) || code === 0x7f) return true;
  }
  return false;
}

type CheckedDetails = { name?: string; description?: string; group_name?: string; status?: ProjectStatus; repos?: string[]; skill_tags?: string[] };

/**
 * Checks the optional details of a project and returns the database values for those given.
 * Repos are normalised and de-duplicated, so any spelling of a remote finds the project.
 */
/**
 * Anywhere never stores a key, token or password: pages are shared with every agent a person
 * connects. The error names what was found and where, never the value.
 */
function refuseSecrets(text: string, where: string): void {
  const found = findSecrets(text);
  if (!found.length) return;
  throw new AppError(
    422,
    "contains_secret",
    `${where} looks like it contains a secret: ${describeSecrets(found)}. Anywhere does not store keys, tokens or passwords. ` +
      `Remove it, or say where it is kept instead (for example "in Vercel environment variables as STRIPE_SECRET_KEY"), and write again.`,
    { secrets: found },
  );
}

function checkDetails(d: ProjectDetails): CheckedDetails {
  const out: CheckedDetails = {};
  if (d.name !== undefined) {
    if (typeof d.name !== "string" || !d.name.trim() || d.name.length > MAX_NAME || hasControl(d.name)) {
      throw new AppError(422, "invalid_body", `name must be a non-empty string of at most ${MAX_NAME} characters.`);
    }
    refuseSecrets(d.name, "The name");
    out.name = d.name.trim();
  }
  if (d.description !== undefined) {
    if (typeof d.description !== "string" || d.description.length > MAX_DESCRIPTION || hasControl(d.description)) {
      throw new AppError(422, "invalid_body", `description must be a string of at most ${MAX_DESCRIPTION} characters.`);
    }
    refuseSecrets(d.description, "The description");
    out.description = d.description;
  }
  if (d.group !== undefined) {
    if (typeof d.group !== "string" || d.group.length > MAX_GROUP || hasControl(d.group)) {
      throw new AppError(422, "invalid_body", `group must be a string of at most ${MAX_GROUP} characters.`);
    }
    refuseSecrets(d.group, "The group");
    out.group_name = d.group.trim();
  }
  if (d.status !== undefined) {
    if (typeof d.status !== "string" || !(PROJECT_STATUSES as readonly string[]).includes(d.status)) {
      throw new AppError(422, "invalid_body", `status must be one of ${PROJECT_STATUSES.join(", ")}.`);
    }
    out.status = d.status as ProjectStatus;
  }
  if (d.repos !== undefined) {
    if (!Array.isArray(d.repos) || d.repos.length > MAX_REPOS) {
      throw new AppError(422, "invalid_body", `repos must be a list of at most ${MAX_REPOS} repository addresses.`);
    }
    const repos: string[] = [];
    for (const r of d.repos) {
      const n = normalizeRepo(r);
      if (!n) {
        throw new AppError(
          422,
          "invalid_body",
          `"${String(r).slice(0, 120)}" is not a repository address. Use its git remote, such as github.com/owner/name.`,
        );
      }
      if (!repos.includes(n)) repos.push(n);
    }
    out.repos = repos;
  }
  if (d.skillTags !== undefined) {
    if (!Array.isArray(d.skillTags)) throw new AppError(422, "invalid_body", "skillTags must be a list of tags, such as web-design.");
    for (const t of d.skillTags) assertTag(t);
    const tags = [...new Set(d.skillTags as string[])].sort();
    if (tags.length > MAX_TAGS) throw new AppError(422, "invalid_body", `A project can name at most ${MAX_TAGS} skill tags.`);
    out.skill_tags = tags;
  }
  return out;
}

function firstNonEmptyLine(content: string): string {
  for (const line of content.split(/\r?\n/)) {
    const t = line.trim();
    if (t) return t.slice(0, 200);
  }
  return "";
}

function notFoundProject(slug: string): AppError {
  return new AppError(404, "not_found", `No project "${slug}". Use list_projects to see the slugs you have.`);
}
function notFoundPage(slug: string, path: string): AppError {
  return new AppError(404, "not_found", `No page "${path}" in project "${slug}".`);
}
/**
 * `current` is already shaped for the viewer (with or without its private flag), with who made its
 * version and with which agent.
 */
function conflict(path: string, current: (Page & { person: string | null; actor: string | null }) | null): AppError {
  const message = current
    ? `"${path}" has changed: it is now at version ${current.version}. Merge your change into the current content and write again with that version.`
    : `"${path}" does not exist on the server (it was deleted or never created). Create it with baseVersion 0 if it should exist.`;
  return new AppError(409, "version_conflict", message, { current });
}

function checkContent(content: unknown): Buffer {
  if (typeof content !== "string") throw new AppError(422, "invalid_body", "content must be a string.");
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length > MAX_PAGE_BYTES) {
    throw new AppError(422, "too_large", `Pages are limited to ${MAX_PAGE_BYTES} bytes; this one would be ${bytes.length}.`);
  }
  refuseSecrets(content, "This page");
  return bytes;
}

function checkVersion(v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
    throw new AppError(422, "invalid_body", "baseVersion must be a non-negative integer.");
  }
  return v;
}

export function createService(db: Db, layout: Layout, limits: Limits = DEFAULT_LIMITS, options: { sharing?: boolean } = {}) {
  const sharingOn = options.sharing === true;
  const quotaError = () =>
    new AppError(
      422,
      "quota_exceeded",
      `This account has reached its storage limit of ${mb(limits.maxBytesPerUser)} (pages plus their recent history). Delete pages or projects you no longer need, or make the page shorter.`,
    );
  const notShared = () => new AppError(404, "not_shared", "This project is no longer shared with you.");
  const meta = (r: PageRow): PageMeta => toMeta(r, sharingOn);
  const page = (r: PageRow): Page => toPage(r, sharingOn);
  const sharingOff = () => new AppError(404, "not_found", "Not found.");

  /** A project as the viewer sees it: their slug, the owner's group only for the owner, and who else is on it. */
  function show(r: ProjectRow, view: { slug?: string; role?: "owner" | "member"; sharing?: Sharing | null } = {}): Project {
    const p = toProject(r);
    if (view.slug) p.slug = view.slug;
    if (view.role === "member") p.group = "";
    if (sharingOn) p.sharing = view.sharing ?? null;
    return p;
  }
  const present = (a: Access): Project => show(a.row, { slug: a.viewerSlug, role: a.role, sharing: a.sharing });

  /**
   * The one access rule: the owner, or a current member, and nobody else. Every lookup of a project
   * by slug goes through here, and it reads the database each time, so an unshare holds on the next
   * request. With sharing off, memberships are never read.
   */
  async function resolveProject(q: Db, viewerId: string, slug: string, opts: { lock?: boolean; ownerOnly?: boolean } = {}): Promise<Access> {
    // A slug that cannot exist is not looked up (audit D8); it is still a 404, as docs/api.md says.
    if (typeof slug !== "string" || !/^[a-z0-9-]{1,64}$/.test(slug)) throw notFoundProject(String(slug).slice(0, 80));
    const lock = opts.lock ? " FOR UPDATE" : "";
    const owned = await q.query<ProjectRow>(`SELECT ${PROJECT_COLS} FROM projects WHERE user_id = $1 AND slug = $2${lock}`, [viewerId, slug]);
    if (owned[0]) {
      const row = owned[0];
      let sharing: Sharing | null = null;
      if (sharingOn) {
        const [m] = await q.query<{ user_id: string; name: string }>(
          `SELECT m.user_id, ${NAME_OF("u")} AS name FROM project_members m JOIN users u ON u.id = m.user_id
            WHERE m.project_id = $1 AND m.removed_at IS NULL ORDER BY m.added_at LIMIT 1`,
          [row.id],
        );
        if (m) sharing = { role: "owner", otherUserId: m.user_id, otherName: m.name };
      }
      return { row, role: "owner", viewerSlug: row.slug, sharing };
    }
    if (!sharingOn) throw notFoundProject(slug);
    const [membership] = await q.query<{ project_id: string; removed_at: Date | null }>(
      "SELECT project_id, removed_at FROM project_members WHERE user_id = $1 AND slug = $2 ORDER BY (removed_at IS NULL) DESC LIMIT 1",
      [viewerId, slug],
    );
    if (!membership) throw notFoundProject(slug);
    if (membership.removed_at !== null) throw notShared();
    const [row] = await q.query<ProjectRow>(`SELECT ${PROJECT_COLS} FROM projects WHERE id = $1${lock}`, [membership.project_id]);
    if (!row) throw notFoundProject(slug);
    // Read again after the lock: an unshare that committed in between wins.
    const [current] = await q.query<{ name: string }>(
      `SELECT ${NAME_OF("u")} AS name FROM project_members m JOIN users u ON u.id = $4
        WHERE m.project_id = $1 AND m.user_id = $2 AND m.slug = $3 AND m.removed_at IS NULL`,
      [row.id, viewerId, slug, row.user_id],
    );
    if (!current) throw notShared();
    if (opts.ownerOnly) throw new AppError(403, "owner_only", `Only ${current.name} can do that.`);
    return { row, role: "member", viewerSlug: slug, sharing: { role: "member", otherUserId: row.user_id, otherName: current.name } };
  }

  /** Locks a person's row, so their project and member slugs are picked one at a time. */
  async function lockUser(tx: Db, userId: string): Promise<void> {
    await tx.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [userId]);
  }

  /** True when the slug is one of the person's own projects or a project shared with them now. */
  async function slugInUse(tx: Db, userId: string, slug: string): Promise<boolean> {
    const rows = await tx.query(
      `SELECT 1 FROM projects WHERE user_id = $1 AND slug = $2
       UNION ALL SELECT 1 FROM project_members WHERE user_id = $1 AND slug = $2 AND removed_at IS NULL`,
      [userId, slug],
    );
    return rows.length > 0;
  }

  /** The slug itself when the person has no project by it, otherwise `<slug>-2`, `<slug>-3` and so on. */
  async function freeSlug(tx: Db, userId: string, base: string): Promise<string> {
    if (!base) base = "project";
    if (!(await slugInUse(tx, userId, base))) return base;
    for (let n = 2; ; n++) {
      const suffix = `-${n}`;
      const slug = base.slice(0, 64 - suffix.length).replace(/-+$/, "") + suffix;
      if (!(await slugInUse(tx, userId, slug))) return slug;
    }
  }

  /**
   * Moves one person's private notes on a project into a new project of their own, named after it,
   * so nothing of theirs is lost when they lose access. Paths lose their `me/` prefix and the pages
   * keep their history. Private notes are already counted in their own storage, so the total does
   * not change. Returns the new slug, or null when they had no notes there.
   */
  async function rescueNotes(tx: Db, project: ProjectRow, userId: string): Promise<string | null> {
    const [count] = await tx.query<{ n: string }>(
      "SELECT count(*) AS n FROM pages WHERE project_id = $1 AND private_to = $2 AND deleted_at IS NULL",
      [project.id, userId],
    );
    let slug: string | null = null;
    if (Number(count?.n ?? 0) > 0) {
      await lockUser(tx, userId);
      const name = `${project.name.slice(0, MAX_NAME - 11).trim()} (my notes)`;
      slug = await freeSlug(tx, userId, deriveSlug(name));
      const id = newId();
      await tx.query(
        "INSERT INTO projects (id, user_id, slug, name, description, group_name, status, repos) VALUES ($1, $2, $3, $4, '', '', 'active', '[]'::jsonb)",
        [id, userId, slug, name],
      );
      await tx.query(
        `UPDATE pages SET project_id = $3, private_to = NULL,
                path = CASE WHEN path LIKE 'me/%' THEN substr(path, 4) ELSE path END
          WHERE project_id = $1 AND private_to = $2 AND deleted_at IS NULL`,
        [project.id, userId, id],
      );
    }
    // Deleted private notes leave only tombstones; they go, and whatever they held is given back.
    const [gone] = await tx.query<{ bytes: string }>(
      `SELECT COALESCE((SELECT sum(size) FROM pages WHERE project_id = $1 AND private_to = $2), 0)
            + COALESCE((SELECT sum(r.size) FROM revisions r JOIN pages p ON p.id = r.page_id WHERE p.project_id = $1 AND p.private_to = $2), 0) AS bytes`,
      [project.id, userId],
    );
    await tx.query("DELETE FROM pages WHERE project_id = $1 AND private_to = $2", [project.id, userId]);
    await charge(tx, userId, -Number(gone?.bytes ?? 0));
    return slug;
  }

  /** Ends one membership: records who did it, and saves the leaving person's private notes. */
  async function endMembership(
    tx: Db,
    project: ProjectRow,
    memberId: string,
    kind: "unshared" | "left",
    opts: { rescue?: boolean } = {},
  ): Promise<string | null> {
    await tx.query("UPDATE project_members SET removed_at = now() WHERE project_id = $1 AND user_id = $2 AND removed_at IS NULL", [project.id, memberId]);
    const [actor, other] = kind === "unshared" ? [project.user_id, memberId] : [memberId, project.user_id];
    await tx.query(`INSERT INTO project_events (project_id, kind, user_id, other_user_id, person_name) VALUES ($1, $2, $3::text, $4, ${NAME_NOW("$3::text")})`, [project.id, kind, actor, other]);
    return opts.rescue === false ? null : rescueNotes(tx, project, memberId);
  }

  /** Ends every share between two people, both ways. `a` is the person doing it. */
  async function unshareBetween(tx: Db, a: string, b: string): Promise<EndedShare[]> {
    const rows = await tx.query<ProjectRow & { member_id: string }>(
      `SELECT ${P_COLS}, m.user_id AS member_id FROM project_members m JOIN projects p ON p.id = m.project_id
        WHERE m.removed_at IS NULL AND ((p.user_id = $1 AND m.user_id = $2) OR (p.user_id = $2 AND m.user_id = $1))
        ORDER BY p.id FOR UPDATE OF p`,
      [a, b],
    );
    const out: EndedShare[] = [];
    for (const r of rows) {
      const rescued = await endMembership(tx, r, r.member_id, r.user_id === a ? "unshared" : "left");
      out.push({ slug: r.slug, name: r.name, ownerId: r.user_id, memberId: r.member_id, rescued });
    }
    return out;
  }

  /**
   * Turns one of the owner's shared pages into their private note at `me/<path>`, keeping its
   * history (revisions follow the page). Standard pages stay shared. The owner pays for both
   * shared pages and their own notes, so storage does not change.
   */
  async function makePrivate(tx: Db, project: ProjectRow, ownerId: string, path: string): Promise<void> {
    if (typeof path !== "string") throw new AppError(422, "invalid_body", "Choose pages by their path.");
    checkPath(path);
    if (isPrivatePath(path)) throw new AppError(422, "invalid_path", `"${path}" is already a private note.`);
    if (isStandardPage(path)) throw new AppError(422, "standard_page", `"${path}" is a standard page and stays shared. Empty it first if it holds anything private.`);
    const row = await findOwnRow(tx, project.id, path, null);
    if (!live(row)) throw notFoundPage(project.slug, path);
    const target = PRIVATE_PREFIX + path;
    const note = await findOwnRow(tx, project.id, target, ownerId);
    const noteId = note?.id;
    if (live(note)) throw new AppError(409, "exists", `You already have a private note "${target}". Rename or merge it first.`);
    // A deleted note there keeps only a tombstone; it gives way.
    if (noteId) await tx.query("DELETE FROM pages WHERE id = $1", [noteId]);
    await tx.query("UPDATE pages SET path = $2, private_to = $3 WHERE id = $1", [row.id, target, ownerId]);
  }

  type Visible = ProjectRow & { view_slug: string; role: "owner" | "member"; other_id: string | null; other_name: string | null };

  /**
   * Every project the person can open, with sharing on: their own (with their member, if any) and
   * those shared with them now (under their member slug). Newest first. `filter` is SQL on `p`
   * whose parameters start at $2; `extra` adds columns.
   */
  async function visible<T = object>(userId: string, filter = "", params: unknown[] = [], extra = ""): Promise<(Visible & T)[]> {
    const more = extra ? `, ${extra}` : "";
    return db.query<Visible & T>(
      `SELECT ${P_COLS}, p.slug AS view_slug, 'owner' AS role, m.user_id AS other_id, ${NAME_OF("u")} AS other_name${more}
         FROM projects p
         LEFT JOIN project_members m ON m.project_id = p.id AND m.removed_at IS NULL
         LEFT JOIN users u ON u.id = m.user_id
        WHERE p.user_id = $1 ${filter}
       UNION ALL
       SELECT ${P_COLS}, m.slug AS view_slug, 'member' AS role, p.user_id AS other_id, ${NAME_OF("u")} AS other_name${more}
         FROM project_members m
         JOIN projects p ON p.id = m.project_id
         JOIN users u ON u.id = p.user_id
        WHERE m.user_id = $1 AND m.removed_at IS NULL ${filter}
       ORDER BY updated_at DESC, view_slug`,
      [userId, ...params],
    );
  }
  const viewOf = (r: Visible): Project =>
    show(r, {
      slug: r.view_slug,
      role: r.role,
      sharing: r.other_id ? { role: r.role, otherUserId: r.other_id, otherName: r.other_name ?? "" } : null,
    });

  /** Rescues every current member's notes on a project about to be deleted. */
  async function rescueMembers(tx: Db, project: ProjectRow): Promise<RescuedMember[]> {
    if (!sharingOn) return [];
    const members = await tx.query<{ user_id: string }>(
      "SELECT user_id FROM project_members WHERE project_id = $1 AND removed_at IS NULL ORDER BY user_id",
      [project.id],
    );
    const out: RescuedMember[] = [];
    for (const m of members) {
      await tx.query("UPDATE project_members SET removed_at = now() WHERE project_id = $1 AND user_id = $2", [project.id, m.user_id]);
      out.push({ memberId: m.user_id, projectName: project.name, rescued: await rescueNotes(tx, project, m.user_id) });
    }
    return out;
  }

  /**
   * The page at a path as the viewer sees it: a shared page, or their own private note, never
   * someone else's. A `me/` path is always a private note and no other path ever is (migration 012
   * moved older `me/` pages to `me-notes/`), so at most one row matches.
   */
  async function findPageRow(q: Db, projectId: string, path: string, viewerId: string): Promise<PageRow | undefined> {
    const rows = await q.query<PageRow>(
      `SELECT ${PAGE_COLS} FROM pages WHERE project_id = $1 AND path = $2 AND ${SEEN_BY("", "$3")}`,
      [projectId, path, viewerId],
    );
    return rows[0];
  }

  /** Exactly the shared page (`privateTo` null) or exactly one person's private note at a path: what a write changes. */
  async function findOwnRow(q: Db, projectId: string, path: string, privateTo: string | null): Promise<PageRow | undefined> {
    const rows = await q.query<PageRow>(
      `SELECT ${PAGE_COLS} FROM pages WHERE project_id = $1 AND path = $2 AND private_to IS NOT DISTINCT FROM $3`,
      [projectId, path, privateTo],
    );
    return rows[0];
  }

  /** Paths are checked before any lookup; `me/` paths only exist with sharing on. */
  const checkPath = (path: string) => assertPath(path, { privateNotes: sharingOn });

  /**
   * Where a write goes: the stored path and whose private note it is (null for a shared page).
   * On a shared project the writer must say who it is for, and nothing is written until they do.
   * On an unshared one a `me/` path is the writer's private note and any other path is shared, as
   * before. With sharing off there is no `for` at all, and a `me/` page (an ordinary page as far as
   * its owner can tell) is stored as the owner's note, so no shared page is ever under `me/`.
   * Restore (Task 5) uses this too.
   */
  function audience(access: Access, viewerId: string, path: string, opts: WriteOptions | undefined): { path: string; privateTo: string | null } {
    const wanted: unknown = opts?.for;
    if (!sharingOn) {
      if (wanted !== undefined) throw new AppError(422, "invalid_body", 'Unknown option "for".');
      assertPath(path);
      return { path, privateTo: isPrivatePath(path) ? viewerId : null };
    }
    if (wanted !== undefined && wanted !== "shared" && wanted !== "me") {
      throw new AppError(422, "invalid_body", 'for must be "shared" or "me".');
    }
    let to = wanted as Audience | undefined;
    if (to === undefined) {
      if (access.sharing) {
        throw new AppError(
          422,
          "choose_audience",
          `This project is shared with ${cleanName(access.sharing.otherName)}. Say for: "shared" to write where they can see it, or for: "me" for your private notes.`,
        );
      }
      to = isPrivatePath(path) ? "me" : "shared";
    }
    if (to === "shared") {
      if (isPrivatePath(path)) {
        throw new AppError(422, "invalid_path", `"${path}" is a private note path. Leave out "${PRIVATE_PREFIX}" to write a shared page, or say for: "me".`);
      }
      assertPath(path);
      return { path, privateTo: null };
    }
    const full = isPrivatePath(path) ? path : PRIVATE_PREFIX + path;
    assertPath(full, { privateNotes: true });
    return { path: full, privateTo: viewerId };
  }

  /** Adds `delta` bytes to the user's storage, refusing to go over the quota. Runs inside the write transaction. */
  async function charge(tx: Db, userId: string, delta: number): Promise<void> {
    if (delta === 0) return;
    const rows = await tx.query(
      `UPDATE users SET storage_bytes = GREATEST(0, storage_bytes + $2)
        WHERE id = $1 AND ($2 <= 0 OR storage_bytes + $2 <= $3) RETURNING storage_bytes`,
      [userId, delta, limits.maxBytesPerUser],
    );
    if (!rows[0]) throw quotaError();
  }

  /**
   * Writes a new version (insert or update), records the revision, trims old revisions, charges the
   * quota and touches the project. The project row is locked by the caller, so the page-count check
   * cannot race (audit D2).
   */
  async function writeVersion(
    tx: Db,
    project: ProjectRow,
    existing: PageRow | undefined,
    path: string,
    bytes: Buffer,
    via: Via = "write",
    actor: string | null = null,
    who: { privateTo?: string | null; writer?: string } = {},
  ): Promise<PageMeta> {
    const privateTo = who.privateTo ?? null;
    if (existing && existing.private_to !== privateTo) throw new Error("writeVersion: page and audience disagree");
    // Shared pages count against the project's owner, a private note against the person it belongs to.
    const payer = privateTo ?? project.user_id;
    if (!live(existing)) {
      // Counted as the writer sees the project, so the limit cannot reveal someone else's private notes.
      const [counts] = await tx.query<{ live: string; total: string }>(
        `SELECT count(*) FILTER (WHERE deleted_at IS NULL) AS live, count(*) AS total FROM pages
          WHERE project_id = $1 AND ${SEEN_BY("", "$2")}`,
        [project.id, who.writer ?? privateTo ?? project.user_id],
      );
      if (Number(counts?.live ?? 0) >= limits.maxPagesPerProject) {
        throw new AppError(422, "quota_exceeded", `A project can have at most ${limits.maxPagesPerProject} pages. Merge or delete pages first.`);
      }
      // Deleted pages keep a small tombstone row; bound those too so create-and-delete cannot grow forever.
      if (!existing && Number(counts?.total ?? 0) >= limits.maxPagesPerProject * 4) {
        throw new AppError(422, "quota_exceeded", "This project has had too many pages created and deleted. Reuse an existing page path.");
      }
    }
    const version = existing ? existing.version + 1 : 1;
    const searchText = bytes.toString("utf8").replaceAll("\0", " "); // Postgres text cannot hold NUL
    const params = [bytes, searchText, version, sha256Hex(bytes), bytes.length];
    let rows: PageRow[];
    let freed = 0;
    if (existing) {
      if (via === "append" && limits.appendCoalesceSeconds > 0) {
        // A run of appends by one person keeps one revision: the previous one is a prefix of the new
        // content. Someone else's append is kept, so it still shows who made it.
        const [gone] = await tx.query<{ size: string | null }>(
          `WITH d AS (DELETE FROM revisions WHERE page_id = $1 AND version = $2 AND via = 'append'
                        AND created_at > now() - make_interval(secs => $3) AND user_id IS NOT DISTINCT FROM $4 RETURNING size)
           SELECT COALESCE(sum(size), 0) AS size FROM d`,
          [existing.id, existing.version, limits.appendCoalesceSeconds, who.writer ?? null],
        );
        freed += Number(gone?.size ?? 0);
      }
      rows = await tx.query<PageRow>(
        `UPDATE pages SET content = $1, search_text = $2, search = to_tsvector('english', $2), version = $3,
                sha256 = $4, size = $5, updated_at = now(), deleted_at = NULL
          WHERE id = $6 RETURNING ${PAGE_META_COLS}`,
        [...params, existing.id],
      );
    } else {
      rows = await tx.query<PageRow>(
        `INSERT INTO pages (id, project_id, path, content, search_text, search, version, sha256, size, private_to)
         VALUES ($6, $7, $8, $1, $2, to_tsvector('english', $2), $3, $4, $5, $9) RETURNING ${PAGE_META_COLS}`,
        [...params, newId(), project.id, path, privateTo],
      );
    }
    const row = rows[0]!;
    await tx.query(
      `INSERT INTO revisions (page_id, version, content, sha256, size, via, actor, user_id, person_name)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text, ${NAME_NOW("$8::text")})`,
      [row.id, version, bytes, row.sha256, row.size, via, actor, who.writer ?? null],
    );
    // Keep the last N revisions of the page (the current version is one of them).
    const [trimmed] = await tx.query<{ size: string | null }>(
      `WITH d AS (DELETE FROM revisions WHERE page_id = $1 AND version <= $2 RETURNING size)
       SELECT COALESCE(sum(size), 0) AS size FROM d`,
      [row.id, version - limits.revisionsKept],
    );
    freed += Number(trimmed?.size ?? 0);
    // New page content replaces the old, and the new revision is a second copy.
    await charge(tx, payer, bytes.length - (existing?.size ?? 0) + bytes.length - freed);
    await touch(tx, project, privateTo);
    return meta(row);
  }

  /**
   * Deletes a live page: it keeps a tombstone (so an old base version is a conflict), its earlier
   * versions go (audit D5), and their bytes go back to whoever they counted against.
   */
  async function tombstone(tx: Db, project: ProjectRow, row: PageRow, actor: string | null, userId: string): Promise<void> {
    const version = row.version + 1;
    await tx.query(
      `UPDATE pages SET content = '\\x'::bytea, search_text = '', search = ''::tsvector, version = $1,
              sha256 = $2, size = 0, updated_at = now(), deleted_at = now() WHERE id = $3`,
      [version, sha256Hex(""), row.id],
    );
    const [purged] = await tx.query<{ size: string | null }>(
      "WITH d AS (DELETE FROM revisions WHERE page_id = $1 RETURNING size) SELECT COALESCE(sum(size), 0) AS size FROM d",
      [row.id],
    );
    await tx.query(`INSERT INTO revisions (page_id, version, deleted, via, actor, user_id, person_name) VALUES ($1, $2, true, 'delete', $3, $4::text, ${NAME_NOW("$4::text")})`, [
      row.id,
      version,
      actor,
      userId,
    ]);
    await charge(tx, row.private_to ?? project.user_id, -(row.size + Number(purged?.size ?? 0)));
    await touch(tx, project, row.private_to);
  }

  /**
   * Marks the project as just updated. Not for a private note when sharing is on: the other person
   * sees the project's updated time, which would tell them when someone wrote a note they cannot see.
   */
  async function touch(tx: Db, project: ProjectRow, privateTo: string | null): Promise<void> {
    if (privateTo && sharingOn) return;
    await tx.query("UPDATE projects SET updated_at = now() WHERE id = $1", [project.id]);
  }

  /** A live page as it is now, with who made its current version and with which agent: what a conflict hands back. */
  async function current(q: Db, project: ProjectRow, row: PageRow): Promise<Page & { person: string | null; actor: string | null }> {
    const [by] = await q.query<{ person: string | null; actor: string | null }>(
      `SELECT ${AUTHOR("r", "$3").name} AS person, r.actor FROM revisions r ${AUTHOR("r", "$3").join}
        WHERE r.page_id = $1 AND r.version = $2`,
      [row.id, row.version, project.user_id],
    );
    return { ...page(row), person: by?.person ?? null, actor: by?.actor ?? null };
  }

  /**
   * A project's changes as the viewer may see them, newest first: page revisions (shared pages and
   * the viewer's own private notes, never anyone else's) and sharing events. Each has a unique key
   * (the revision's page and version, or the event's id), and entries are ordered by time to the
   * microsecond and then key, so `before` (a cursor from an earlier entry) never skips or repeats
   * one, even among entries made at the same instant. `after` is SQL text for a timestamp;
   * `othersOnly` leaves out the viewer's own changes. Standard pages filled in by the server are left out.
   */
  async function changesOf(
    q: Db,
    project: ProjectRow,
    viewerId: string,
    opts: { limit: number; before?: { at: string; key: string } | null; after?: string | null; othersOnly?: boolean },
  ): Promise<Change[]> {
    const author = AUTHOR("r", "$3");
    // An event always names who did it, so there is no owner to fall back on.
    const event = AUTHOR("e", "NULL::text");
    const rows = await q.query<{ at: Date; exact: string; key: string; person: string | null; actor: string | null; kind: Change["kind"]; path: string | null; version: number | null }>(
      `SELECT at, at::text AS exact, key, person, actor, kind, path, version FROM (
         SELECT r.created_at AS at, ('r:' || r.page_id || ':' || lpad(r.version::text, 10, '0')) COLLATE "C" AS key,
                ${author.name} AS person, r.actor,
                CASE WHEN r.deleted OR r.via = 'delete' THEN 'delete' ELSE r.via END AS kind, p.path, r.version
           FROM revisions r JOIN pages p ON p.id = r.page_id
           ${author.join}
          WHERE p.project_id = $1 AND ${SEEN_BY("p.", "$2")} AND (r.actor IS NULL OR r.actor <> 'anywhere')
            AND ($4::timestamptz IS NULL OR r.created_at > $4::timestamptz)
            AND (NOT $5::boolean OR ${author.id} IS DISTINCT FROM $2)
         UNION ALL
         SELECT e.created_at, ('e:' || lpad(e.id::text, 20, '0')) COLLATE "C", ${event.name}, NULL::text, e.kind, e.path, NULL::integer
           FROM project_events e ${event.join}
          WHERE e.project_id = $1
            AND ($4::timestamptz IS NULL OR e.created_at > $4::timestamptz)
            AND (NOT $5::boolean OR e.user_id IS DISTINCT FROM $2)
       ) c
       WHERE $6::timestamptz IS NULL OR at < $6::timestamptz OR (at = $6::timestamptz AND key < $7::text COLLATE "C")
       ORDER BY at DESC, key DESC LIMIT $8`,
      [project.id, viewerId, project.user_id, opts.after ?? null, opts.othersOnly === true, opts.before?.at ?? null, opts.before?.key ?? "", opts.limit],
    );
    return rows.map((r) => ({
      at: new Date(r.at).toISOString(),
      person: r.person,
      actor: r.actor,
      kind: r.kind,
      path: r.path,
      version: r.version === null ? null : Number(r.version),
      cursor: Buffer.from(JSON.stringify([r.exact, r.key]), "utf8").toString("base64url"),
    }));
  }

  /** The other person's changes since the viewer last looked at the project (nothing when they never have). */
  async function sinceSeen(q: Db, project: ProjectRow, viewerId: string): Promise<SinceLastSeen> {
    const [seen] = await q.query<{ seen_at: Date; exact: string }>(
      "SELECT seen_at, seen_at::text AS exact FROM project_views WHERE user_id = $1 AND project_id = $2",
      [viewerId, project.id],
    );
    if (!seen) return { since: null, changes: [] };
    const changes = await changesOf(q, project, viewerId, { limit: CHANGES_LIMIT, after: seen.exact, othersOnly: true });
    return { since: new Date(seen.seen_at).toISOString(), changes };
  }

  function live(row: PageRow | undefined): row is PageRow {
    return !!row && row.deleted_at === null;
  }

  /**
   * Projects made before a standard page existed (plan.md arrived after the first release) get it
   * the first time they are opened. A page someone deleted on purpose is not a standard page, so it
   * cannot be in that state; a missing row is the only case. Failures (a full quota) are ignored.
   */
  async function fillStandardPages(project: ProjectRow): Promise<void> {
    const rows = await db.query<{ path: string }>(
      "SELECT path FROM pages WHERE project_id = $1 AND path = ANY($2::text[]) AND private_to IS NULL",
      [project.id, [...STANDARD_PAGES]],
    );
    const have = new Set(rows.map((r) => r.path));
    const missing = STANDARD_PAGES.filter((p) => !have.has(p));
    if (!missing.length) return;
    try {
      await db.transaction(async (tx) => {
        // Access was checked by the caller; this only locks the same project by id.
        const [locked] = await tx.query<ProjectRow>(`SELECT ${PROJECT_COLS} FROM projects WHERE id = $1 FOR UPDATE`, [project.id]);
        if (!locked) return;
        for (const path of missing) {
          if (await findOwnRow(tx, locked.id, path, null)) continue;
          await writeVersion(tx, locked, undefined, path, Buffer.from(layout.templates[path], "utf8"), "write", "anywhere");
        }
      });
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
    }
  }

  return {
    /** Every project, or with `repo` only those made up of that repository (any spelling of its remote). */
    async listProjects(userId: string, options: { repo?: unknown } = {}): Promise<Project[]> {
      if (options.repo !== undefined) {
        const repo = normalizeRepo(options.repo);
        if (!repo) {
          throw new AppError(422, "invalid_body", "repo must be a repository address, such as github.com/owner/name or a git remote URL.");
        }
        if (sharingOn) return (await visible(userId, "AND p.repos @> $2::jsonb", [JSON.stringify([repo])])).map(viewOf);
        const rows = await db.query<ProjectRow>(
          `SELECT ${PROJECT_COLS} FROM projects WHERE user_id = $1 AND repos @> $2::jsonb ORDER BY updated_at DESC, slug`,
          [userId, JSON.stringify([repo])],
        );
        return rows.map((r) => show(r));
      }
      if (sharingOn) return (await visible(userId)).map(viewOf);
      const rows = await db.query<ProjectRow>(
        `SELECT ${PROJECT_COLS} FROM projects WHERE user_id = $1 ORDER BY updated_at DESC, slug`,
        [userId],
      );
      return rows.map((r) => show(r));
    },

    /** Changes a project's name, description, group, status or repos; its pages are untouched. */
    async updateProject(userId: string, slug: string, details: ProjectDetails): Promise<Project> {
      const set = checkDetails(details);
      const cols = Object.keys(set) as (keyof CheckedDetails)[];
      if (!cols.length) {
        throw new AppError(422, "invalid_body", "Give at least one of name, description, group, status, repos or skillTags.");
      }
      return db.transaction(async (tx) => {
        const access = await resolveProject(tx, userId, slug, { lock: true, ownerOnly: true });
        const row = access.row;
        const json = (c: string) => c === "repos" || c === "skill_tags";
        const values = cols.map((c) => (json(c) ? JSON.stringify(set[c]) : set[c]));
        const assignments = cols.map((c, i) => `${c} = $${i + 2}${json(c) ? "::jsonb" : ""}`).join(", ");
        const [fresh] = await tx.query<ProjectRow>(
          `UPDATE projects SET ${assignments}, updated_at = now() WHERE id = $1 RETURNING ${PROJECT_COLS}`,
          [row.id, ...values],
        );
        return present({ ...access, row: fresh! });
      });
    },

    async createProject(
      userId: string,
      input: { name: unknown; slug?: unknown } & Omit<ProjectDetails, "name">,
      actor: string | null = null,
    ): Promise<{ project: Project; pages: PageMeta[] }> {
      const { name, slug: rawSlug, description = "" } = input;
      const extra = checkDetails({ group: input.group, status: input.status, repos: input.repos });
      if (typeof name !== "string" || !name.trim() || name.length > MAX_NAME) {
        throw new AppError(422, "invalid_body", `name must be a non-empty string of at most ${MAX_NAME} characters.`);
      }
      if (typeof description !== "string" || description.length > MAX_DESCRIPTION) {
        throw new AppError(422, "invalid_body", `description must be a string of at most ${MAX_DESCRIPTION} characters.`);
      }
      refuseSecrets(name, "The name");
      refuseSecrets(description, "The description");
      if (rawSlug !== undefined && typeof rawSlug !== "string") {
        throw new AppError(422, "invalid_slug", "slug must be a string.");
      }
      if (hasControl(name) || hasControl(description)) {
        throw new AppError(422, "invalid_body", "name and description cannot contain control characters.");
      }
      const slug = rawSlug ?? deriveSlug(name);
      assertSlug(slug);
      return db.transaction(async (tx) => {
        // Locking the user row serialises project creation per user, so the count cannot race.
        const [count] = await tx.query<{ n: string }>(
          "SELECT (SELECT count(*) FROM projects WHERE user_id = $1) AS n FROM users WHERE id = $1 FOR UPDATE",
          [userId],
        );
        if (Number(count?.n ?? 0) >= limits.maxProjectsPerUser) {
          throw new AppError(422, "quota_exceeded", `An account can have at most ${limits.maxProjectsPerUser} projects. Delete one you no longer need first.`);
        }
        // A slug the person already uses for a project shared with them is taken too.
        if (sharingOn) {
          const held = await tx.query("SELECT 1 FROM project_members WHERE user_id = $1 AND slug = $2 AND removed_at IS NULL", [userId, slug]);
          if (held[0]) throw new AppError(409, "slug_taken", `You already have a project with the slug "${slug}".`);
        }
        const rows = await tx.query<ProjectRow>(
          `INSERT INTO projects (id, user_id, slug, name, description, group_name, status, repos)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
           ON CONFLICT (user_id, slug) DO NOTHING RETURNING ${PROJECT_COLS}`,
          [newId(), userId, slug, name.trim(), description, extra.group_name ?? "", extra.status ?? "active", JSON.stringify(extra.repos ?? [])],
        );
        const row = rows[0];
        if (!row) throw new AppError(409, "slug_taken", `You already have a project with the slug "${slug}".`);
        const pages: PageMeta[] = [];
        for (const path of STANDARD_PAGES) {
          pages.push(await writeVersion(tx, row, undefined, path, Buffer.from(layout.templates[path], "utf8"), "write", actor, { writer: userId }));
        }
        const [fresh] = await tx.query<ProjectRow>(`SELECT ${PROJECT_COLS} FROM projects WHERE id = $1`, [row.id]);
        return { project: show(fresh!), pages };
      });
    },

    async getProject(userId: string, slug: string): Promise<{ project: Project; pages: PageMeta[] }> {
      const access = await resolveProject(db, userId, slug);
      const project = access.row;
      const rows = await db.query<PageRow>(
        `SELECT ${PAGE_META_COLS} FROM pages WHERE project_id = $1 AND deleted_at IS NULL AND ${SEEN_BY("", "$2")} ORDER BY path`,
        [project.id, userId],
      );
      return { project: present(access), pages: rows.map(meta) };
    },

    /** A project as the viewer sees it (their slug, and who else is on it), without its pages. */
    async viewProject(userId: string, slug: string): Promise<Project> {
      return present(await resolveProject(db, userId, slug));
    },

    /**
     * For the get_project tool: each page's first non-empty line plus overview.md in full. Only the
     * first kilobyte of each page is read, so memory stays bounded however big the project is (audit D3).
     */
    async getProjectWithOverview(
      userId: string,
      slug: string,
    ): Promise<{ project: Project; pages: PageSummary[]; overview: Page | null }> {
      const access = await resolveProject(db, userId, slug);
      const project = access.row;
      await fillStandardPages(project);
      const rows = await db.query<PageRow & { head: Buffer }>(
        `SELECT ${PAGE_META_COLS}, substring(content from 1 for ${HEAD_BYTES}) AS head
           FROM pages WHERE project_id = $1 AND deleted_at IS NULL AND ${SEEN_BY("", "$2")} ORDER BY path`,
        [project.id, userId],
      );
      const overviewRow = await findOwnRow(db, project.id, "overview.md", null);
      return {
        project: present(access),
        // A cut multi-byte character decodes as U+FFFD; first lines are at most 200 characters anyway.
        pages: rows.map((r) => ({ ...meta(r), firstLine: firstNonEmptyLine(r.head.toString("utf8").replace(/\uFFFD+$/, "")) })),
        overview: live(overviewRow) ? page(overviewRow) : null,
      };
    },

    async getPage(userId: string, slug: string, path: string): Promise<Page> {
      checkPath(path);
      const access = await resolveProject(db, userId, slug);
      const project = access.row;
      const row = await findPageRow(db, project.id, path, userId);
      if (!live(row)) throw notFoundPage(slug, path);
      return page(row);
    },

    /** Count and total size of a project's live pages, checked before an export starts. */
    async exportSize(userId: string, slug: string): Promise<{ project: Project; pages: number; bytes: number }> {
      const access = await resolveProject(db, userId, slug);
      const project = access.row;
      const [row] = await db.query<{ n: string; bytes: string }>(
        `SELECT count(*) AS n, COALESCE(sum(size), 0) AS bytes FROM pages WHERE project_id = $1 AND deleted_at IS NULL AND ${SEEN_BY("", "$2")}`,
        [project.id, userId],
      );
      return { project: present(access), pages: Number(row?.n ?? 0), bytes: Number(row?.bytes ?? 0) };
    },

    /**
     * Live pages in path order, fetched a batch at a time by keyset, so an export holds at most
     * one batch of pages in memory (audit D3). Not a snapshot: a write during a long export may
     * land on either side of it. Paths are unique among the pages one viewer sees.
     */
    async *iteratePages(userId: string, slug: string, batch = EXPORT_BATCH): AsyncGenerator<Page> {
      const access = await resolveProject(db, userId, slug);
      const project = access.row;
      let after = "";
      for (;;) {
        const rows = await db.query<PageRow>(
          `SELECT ${PAGE_COLS} FROM pages
            WHERE project_id = $1 AND deleted_at IS NULL AND ${SEEN_BY("", "$4")} AND path > $2
            ORDER BY path LIMIT $3`,
          [project.id, after, batch, userId],
        );
        for (const r of rows) yield page(r);
        if (rows.length < batch) return;
        after = rows[rows.length - 1]!.path;
      }
    },

    async putPage(
      userId: string,
      slug: string,
      path: string,
      content: unknown,
      baseVersion: unknown,
      actor: string | null = null,
      opts?: WriteOptions,
    ): Promise<PageMeta> {
      checkPath(path);
      const bytes = checkContent(content);
      const base = checkVersion(baseVersion);
      return db.transaction(async (tx) => {
        const access = await resolveProject(tx, userId, slug, { lock: true });
        const project = access.row;
        const to = audience(access, userId, path, opts);
        const row = await findOwnRow(tx, project.id, to.path, to.privateTo);
        const who = { privateTo: to.privateTo, writer: userId };
        if (base === 0) {
          if (live(row)) throw conflict(to.path, await current(tx, project, row));
          return writeVersion(tx, project, row, to.path, bytes, "write", actor, who);
        }
        // Deleted or never created: the client's version cannot match, so it is a conflict with current null.
        if (!live(row)) throw conflict(to.path, null);
        if (row.version !== base) throw conflict(to.path, await current(tx, project, row));
        if (row.content.equals(bytes)) return meta(row);
        return writeVersion(tx, project, row, to.path, bytes, "write", actor, who);
      });
    },

    async appendPage(
      userId: string,
      slug: string,
      path: string,
      content: unknown,
      actor: string | null = null,
      opts?: WriteOptions,
    ): Promise<PageMeta> {
      checkPath(path);
      checkContent(content);
      return db.transaction(async (tx) => {
        const access = await resolveProject(tx, userId, slug, { lock: true });
        const project = access.row;
        const to = audience(access, userId, path, opts);
        const row = await findOwnRow(tx, project.id, to.path, to.privateTo);
        if (!live(row)) throw notFoundPage(slug, to.path);
        const sep = row.content.length === 0 || row.content[row.content.length - 1] === 0x0a ? "" : "\n";
        const bytes = Buffer.concat([row.content, Buffer.from(sep + (content as string), "utf8")]);
        if (bytes.length > MAX_PAGE_BYTES) {
          throw new AppError(422, "too_large", `Pages are limited to ${MAX_PAGE_BYTES} bytes; this append would make it ${bytes.length}.`);
        }
        return writeVersion(tx, project, row, to.path, bytes, "append", actor, { privateTo: to.privateTo, writer: userId });
      });
    },

    async deletePage(
      userId: string,
      slug: string,
      path: string,
      baseVersion: unknown,
      actor: string | null = null,
      opts?: WriteOptions,
    ): Promise<void> {
      checkPath(path);
      const base = checkVersion(baseVersion);
      await db.transaction(async (tx) => {
        const access = await resolveProject(tx, userId, slug, { lock: true });
        const project = access.row;
        const to = audience(access, userId, path, opts);
        // After the project lookup, so someone else's slug is a 404 whatever the path.
        if (isStandardPage(to.path)) {
          throw new AppError(422, "standard_page", `"${to.path}" is a standard page and cannot be deleted. It can be emptied.`);
        }
        const row = await findOwnRow(tx, project.id, to.path, to.privateTo);
        if (!row) throw notFoundPage(slug, to.path);
        if (!live(row)) throw conflict(to.path, null);
        if (row.version !== base) throw conflict(to.path, await current(tx, project, row));
        await tombstone(tx, project, row, actor, userId);
      });
    },

    /**
     * Makes a kept version's content the page's newest version, recorded as a restore by the viewer.
     * It is a write like any other: on a shared project it needs `for`, and it reaches only the
     * shared page or the viewer's own private note. Restoring the content the page already has
     * changes nothing. With `baseVersion` (the browser's history view), a page that changed since
     * is a conflict and nothing is written.
     */
    async restorePage(
      userId: string,
      slug: string,
      path: string,
      version: number,
      actor: string | null = null,
      opts?: WriteOptions & { baseVersion?: number },
    ): Promise<PageMeta> {
      checkPath(path);
      const base = opts?.baseVersion === undefined ? undefined : checkVersion(opts.baseVersion);
      return db.transaction(async (tx) => {
        const access = await resolveProject(tx, userId, slug, { lock: true });
        const project = access.row;
        const to = audience(access, userId, path, opts);
        const row = await findOwnRow(tx, project.id, to.path, to.privateTo);
        if (!row) throw notFoundPage(slug, to.path);
        if (base !== undefined) {
          if (!live(row)) throw conflict(to.path, null);
          if (row.version !== base) throw conflict(to.path, await current(tx, project, row));
        }
        const [kept] = Number.isSafeInteger(version)
          ? await tx.query<{ content: Buffer | null; deleted: boolean }>("SELECT content, deleted FROM revisions WHERE page_id = $1 AND version = $2", [
              row.id,
              version,
            ])
          : [];
        if (!kept || kept.deleted || !kept.content) {
          throw new AppError(404, "not_found", `Version ${String(version).slice(0, 20)} of "${to.path}" is not kept any more.`);
        }
        if (live(row) && row.content.equals(kept.content)) return meta(row);
        return writeVersion(tx, project, row, to.path, kept.content, "restore", actor, { privateTo: to.privateTo, writer: userId });
      });
    },

    /**
     * The project's Changes timeline, newest first: every change to a page the viewer can see (never
     * someone else's private notes) and every sharing event. `before` (the `cursor` of the last entry
     * of an earlier list) pages back through it; `limit` is 1 to 50, 50 when not given.
     */
    async listChanges(viewerId: string, slug: string, opts: { limit?: number; before?: string } = {}): Promise<Change[]> {
      const before = opts.before === undefined ? null : readCursor(opts.before);
      const n = opts.limit === undefined ? CHANGES_LIMIT : Math.floor(Number(opts.limit));
      const limit = Number.isFinite(n) ? Math.min(Math.max(1, n), CHANGES_LIMIT) : CHANGES_LIMIT;
      const access = await resolveProject(db, viewerId, slug);
      return changesOf(db, access.row, viewerId, { limit, before });
    },

    /** Remembers that the viewer has just looked at the project, for "since you last looked". */
    async markSeen(viewerId: string, slug: string): Promise<void> {
      const access = await resolveProject(db, viewerId, slug);
      if (!sharingOn) return;
      await db.query(
        `INSERT INTO project_views (user_id, project_id, seen_at) VALUES ($1, $2, now())
         ON CONFLICT (user_id, project_id) DO UPDATE SET seen_at = now()`,
        [viewerId, access.row.id],
      );
    },

    /** The other person's changes since the viewer last looked. Marks nothing: call markSeen after showing them. */
    async sinceLastSeen(viewerId: string, slug: string): Promise<SinceLastSeen> {
      const access = await resolveProject(db, viewerId, slug);
      if (!sharingOn) return { since: null, changes: [] };
      return sinceSeen(db, access.row, viewerId);
    },

    /**
     * Makes one of the viewer's private notes (`me/<path>`) a shared page at `<path>`. The shared
     * page starts fresh, with none of the note's private history, and the note is deleted. A shared
     * page already at that path is never overwritten. Widens who can see something, so callers ask
     * for a recent sign-in first; no agent tool calls this.
     */
    async movePrivateToShared(userId: string, slug: string, path: string, actor: string | null = null): Promise<PageMeta> {
      if (!sharingOn) throw sharingOff();
      checkPath(path);
      if (!isPrivatePath(path)) throw new AppError(422, "invalid_path", `"${path}" is not a private note. Private notes start with "${PRIVATE_PREFIX}".`);
      const target = path.slice(PRIVATE_PREFIX.length);
      // checkPath refuses me/me/..., so this cannot happen; a shared page is never under me/.
      if (isPrivatePath(target)) throw new AppError(422, "invalid_path", `"${path}" is not a valid private note path.`);
      return db.transaction(async (tx) => {
        const access = await resolveProject(tx, userId, slug, { lock: true });
        const project = access.row;
        const note = await findOwnRow(tx, project.id, path, userId);
        if (!live(note)) throw notFoundPage(slug, path);
        const shared = await findOwnRow(tx, project.id, target, null);
        if (live(shared)) {
          throw new AppError(409, "exists", `There is already a shared page "${target}". Rename your note or merge it into that page.`);
        }
        // A deleted shared page at that path keeps its number sequence; its old versions are gone already.
        const moved = await writeVersion(tx, project, shared, target, note.content, "write", actor, { writer: userId });
        await tombstone(tx, project, note, actor, userId);
        await tx.query(`INSERT INTO project_events (project_id, kind, user_id, path, person_name) VALUES ($1, 'moved_to_shared', $2::text, $3, ${NAME_NOW("$2::text")})`, [
          project.id,
          userId,
          target,
        ]);
        return moved;
      });
    },

    /**
     * Deletes a project with all its pages and history (audit D5). Callers re-authenticate first.
     * Only the owner can. A member's private notes on it are saved for them first; the members
     * affected are returned, so they can be told.
     */
    async deleteProject(userId: string, slug: string): Promise<RescuedMember[]> {
      return db.transaction(async (tx) => {
        const project = (await resolveProject(tx, userId, slug, { lock: true, ownerOnly: true })).row;
        const rescued = await rescueMembers(tx, project);
        // Each page's bytes go back to whoever they counted against: the owner for shared pages and
        // their own notes, anyone else for private notes still here (none, after the rescue above).
        const sizes = await tx.query<{ payer: string; bytes: string }>(
          `SELECT COALESCE(p.private_to, $2) AS payer,
                  sum(p.size + COALESCE((SELECT sum(r.size) FROM revisions r WHERE r.page_id = p.id), 0)) AS bytes
             FROM pages p WHERE p.project_id = $1 GROUP BY 1 ORDER BY 1`,
          [project.id, project.user_id],
        );
        await tx.query("DELETE FROM projects WHERE id = $1", [project.id]);
        for (const s of sizes) await charge(tx, s.payer, -Number(s.bytes));
        return rescued;
      });
    },

    /** Projects for the web list: page counts and who changed each one last. */
    async listProjectSummaries(userId: string): Promise<ProjectSummary[]> {
      if (sharingOn) {
        const rows = await visible<{ pages: string; last_actor: string | null }>(userId, "", [], SUMMARY_COLS("p"));
        return rows.map((r) => ({ ...viewOf(r), pages: Number(r.pages), lastActor: r.last_actor }));
      }
      const rows = await db.query<ProjectRow & { pages: string; last_actor: string | null }>(
        `SELECT ${PROJECT_COLS}, ${SUMMARY_COLS("projects")}
           FROM projects WHERE user_id = $1 ORDER BY updated_at DESC, slug`,
        [userId],
      );
      return rows.map((r) => ({ ...show(r), pages: Number(r.pages), lastActor: r.last_actor }));
    },

    /** Live pages of a project with who changed each one last, for the web sidebar and index. */
    async getProjectPages(userId: string, slug: string): Promise<{ project: Project; pages: (PageMeta & { lastActor: string | null })[] }> {
      const access = await resolveProject(db, userId, slug);
      const project = access.row;
      await fillStandardPages(project);
      const rows = await db.query<PageRow & { last_actor: string | null }>(
        `SELECT ${PAGE_META_COLS},
                (SELECT r.actor FROM revisions r WHERE r.page_id = pages.id ORDER BY r.version DESC LIMIT 1) AS last_actor
           FROM pages WHERE project_id = $1 AND deleted_at IS NULL AND ${SEEN_BY("", "$2")} ORDER BY path`,
        [project.id, userId],
      );
      return { project: present(access), pages: rows.map((r) => ({ ...meta(r), lastActor: r.last_actor })) };
    },

    /** The kept versions of one page, newest first. */
    async listRevisions(userId: string, slug: string, path: string): Promise<Revision[]> {
      checkPath(path);
      const access = await resolveProject(db, userId, slug);
      const project = access.row;
      const row = await findPageRow(db, project.id, path, userId);
      if (!row) throw notFoundPage(slug, path);
      const rows = await db.query<{ version: number; size: number | null; via: string; person: string | null; actor: string | null; deleted: boolean; created_at: Date }>(
        `SELECT r.version, r.size, r.via, ${AUTHOR("r", "$2").name} AS person, r.actor, r.deleted, r.created_at
           FROM revisions r ${AUTHOR("r", "$2").join}
          WHERE r.page_id = $1 ORDER BY r.version DESC`,
        [row.id, project.user_id],
      );
      return rows.map((r) => ({
        version: r.version,
        size: r.size ?? 0,
        via: r.via,
        person: r.person,
        actor: r.actor,
        deleted: r.deleted,
        createdAt: new Date(r.created_at).toISOString(),
      }));
    },

    /** One kept version's content, and the kept version before it (for a diff), if any. */
    async getRevision(
      userId: string,
      slug: string,
      path: string,
      version: number,
    ): Promise<{ revision: Revision & { content: string }; previous: string | null; current: number | null }> {
      checkPath(path);
      const access = await resolveProject(db, userId, slug);
      const project = access.row;
      const row = await findPageRow(db, project.id, path, userId);
      if (!row || !Number.isSafeInteger(version)) throw notFoundPage(slug, path);
      const rows = await db.query<{ version: number; content: Buffer | null; size: number | null; via: string; person: string | null; actor: string | null; deleted: boolean; created_at: Date }>(
        `SELECT r.version, r.content, r.size, r.via, ${AUTHOR("r", "$3").name} AS person, r.actor, r.deleted, r.created_at
           FROM revisions r ${AUTHOR("r", "$3").join}
          WHERE r.page_id = $1 AND r.version <= $2 ORDER BY r.version DESC LIMIT 2`,
        [row.id, version, project.user_id],
      );
      const r = rows[0];
      if (!r || r.version !== version) throw new AppError(404, "not_found", `Version ${version} of "${path}" is not kept any more.`);
      const prev = rows[1];
      return {
        revision: {
          version: r.version,
          size: r.size ?? 0,
          via: r.via,
          person: r.person,
          actor: r.actor,
          deleted: r.deleted,
          createdAt: new Date(r.created_at).toISOString(),
          content: r.content ? r.content.toString("utf8") : "",
        },
        previous: prev && prev.version === version - 1 && prev.content ? prev.content.toString("utf8") : null,
        current: live(row) ? row.version : null,
      };
    },

    /**
     * What an agent needs to carry on with a project, in one read: the project, its standard pages in
     * full (they are kept short), the latest changes with who made them, and pages nobody has touched
     * in a long time. Formatting it into a short briefing is the caller's job.
     */
    async resume(userId: string, slug: string, staleDays = 90): Promise<Briefing> {
      const access = await resolveProject(db, userId, slug);
      const project = access.row;
      await fillStandardPages(project);
      const rows = await db.query<PageRow>(
        `SELECT ${PAGE_COLS} FROM pages WHERE project_id = $1 AND deleted_at IS NULL AND path = ANY($2::text[]) AND private_to IS NULL`,
        [project.id, [...STANDARD_PAGES]],
      );
      const pages: Partial<Record<StandardPath, Page>> = {};
      for (const r of rows) pages[r.path as StandardPath] = page(r);
      const recent = await db.query<{ path: string; version: number; via: string; person: string | null; actor: string | null; deleted: boolean; created_at: Date }>(
        `SELECT p.path, r.version, r.via, ${AUTHOR("r", "$3").name} AS person, r.actor, r.deleted, r.created_at
           FROM revisions r JOIN pages p ON p.id = r.page_id
           ${AUTHOR("r", "$3").join}
          WHERE p.project_id = $1 AND (r.actor IS NULL OR r.actor <> 'anywhere') AND ${SEEN_BY("p.", "$2")}
          ORDER BY r.created_at DESC, r.version DESC LIMIT 6`,
        [project.id, userId, project.user_id],
      );
      const stale = await db.query<{ path: string; updated_at: Date }>(
        `SELECT path, updated_at FROM pages
          WHERE project_id = $1 AND deleted_at IS NULL AND updated_at < now() - make_interval(days => $2) AND ${SEEN_BY("", "$3")}
          ORDER BY updated_at`,
        [project.id, staleDays, userId],
      );
      return {
        project: present(access),
        pages,
        recent: recent.map((r) => ({
          path: r.path,
          version: r.version,
          via: r.via,
          person: r.person,
          actor: r.actor,
          deleted: r.deleted,
          createdAt: new Date(r.created_at).toISOString(),
        })),
        stale: stale.map((r) => ({ path: r.path, updatedAt: new Date(r.updated_at).toISOString() })),
        // Read, not marked: the caller marks the project seen once the person has been shown this.
        ...(sharingOn ? { since: await sinceSeen(db, project, userId) } : {}),
      };
    },

    /** The latest changes across all of a person's projects, newest first. */
    async recentActivity(userId: string, limit = 20): Promise<Activity[]> {
      const ownSql = `SELECT pr.slug AS project, pr.name, p.path, r.version, r.via, ${AUTHOR("r", "pr.user_id").name} AS person, r.actor, r.deleted, r.created_at,
                (p.deleted_at IS NULL) AS live
           FROM revisions r JOIN pages p ON p.id = r.page_id JOIN projects pr ON pr.id = p.project_id
           ${AUTHOR("r", "pr.user_id").join}
          WHERE pr.user_id = $1 AND ${SEEN_BY("p.", "$1")}
          ORDER BY r.created_at DESC, r.version DESC LIMIT $2`;
      // Owned projects and current memberships as two branches, each limited on its own, so both
      // can use a plan for this one person instead of walking everyone's revisions.
      const memberSql = `SELECT m.slug AS project, pr.name, p.path, r.version, r.via, ${AUTHOR("r", "pr.user_id").name} AS person, r.actor, r.deleted, r.created_at,
                (p.deleted_at IS NULL) AS live
           FROM project_members m JOIN projects pr ON pr.id = m.project_id
           JOIN pages p ON p.project_id = pr.id JOIN revisions r ON r.page_id = p.id
           ${AUTHOR("r", "pr.user_id").join}
          WHERE m.user_id = $1 AND m.removed_at IS NULL AND ${SEEN_BY("p.", "$1")}
          ORDER BY r.created_at DESC, r.version DESC LIMIT $2`;
      const sharedSql = `SELECT * FROM ((${ownSql}) UNION ALL (${memberSql})) a ORDER BY a.created_at DESC, a.version DESC LIMIT $2`;
      const rows = await db.query<{ project: string; name: string; path: string; version: number; via: string; person: string | null; actor: string | null; deleted: boolean; created_at: Date; live: boolean }>(
        sharingOn ? sharedSql : ownSql,
        [userId, Math.min(Math.max(1, limit), 100)],
      );
      return rows.map((r) => ({
        project: r.project,
        projectName: r.name,
        path: r.path,
        version: r.version,
        via: r.via,
        person: r.person,
        actor: r.actor,
        deleted: r.deleted,
        live: r.live,
        createdAt: new Date(r.created_at).toISOString(),
      }));
    },

    async usage(userId: string): Promise<Usage> {
      const [row] = await db.query<{ bytes: string; projects: string }>(
        "SELECT storage_bytes AS bytes, (SELECT count(*) FROM projects WHERE user_id = $1) AS projects FROM users WHERE id = $1",
        [userId],
      );
      return { bytes: Number(row?.bytes ?? 0), projects: Number(row?.projects ?? 0), limits };
    },

    async search(userId: string, query: string, slug?: string): Promise<SearchResult[]> {
      if (typeof query !== "string" || query.length > limits.maxSearchQuery) {
        throw new AppError(422, "invalid_body", `Search queries are limited to ${limits.maxSearchQuery} characters.`);
      }
      if (slug !== undefined) {
        const access = await resolveProject(db, userId, slug);
        if (!query.trim()) return [];
        return db.query<SearchResult>(searchSql(true), [access.row.id, query, access.viewerSlug, userId]);
      }
      if (!query.trim()) return [];
      return db.query<SearchResult>(searchSql(false, sharingOn), [userId, query]);
    },

    /**
     * Shares the owner's projects with one collaborator, all or none. Each project can have one
     * member for now. The member gets the project under its own slug, or `<slug>-2` and so on when
     * they already use that slug. Returns the projects newly shared: one already shared with this
     * person is left as it is and not returned, so nobody is told about it twice.
     */
    async shareProjects(ownerId: string, slugs: string[], collaboratorId: string, opts: { keepPrivate?: Record<string, string[]> } = {}): Promise<Project[]> {
      if (!sharingOn) throw sharingOff();
      if (!Array.isArray(slugs) || !slugs.length || slugs.length > limits.maxProjectsPerUser || slugs.some((x) => typeof x !== "string")) {
        throw new AppError(422, "invalid_body", "Choose at least one project to share.");
      }
      const notCollaborator = () =>
        new AppError(403, "not_collaborator", "You can share projects only with your collaborators. Add them on the Collaborators page first.");
      if (typeof collaboratorId !== "string" || collaboratorId === ownerId) throw notCollaborator();
      return db.transaction(async (tx) => {
        // Checked inside the transaction, so a collaborator removed a moment ago is not shared with.
        const [x, y] = ownerId < collaboratorId ? [ownerId, collaboratorId] : [collaboratorId, ownerId];
        // FOR SHARE: removing the collaborator deletes this row first, so the two wait for each other.
        const pair = await tx.query("SELECT 1 FROM collaborators WHERE user_a = $1 AND user_b = $2 FOR SHARE", [x, y]);
        if (!pair[0]) throw notCollaborator();
        const otherName = await nameOrEmail(tx, collaboratorId);
        // Lock the chosen projects in id order, the order account deletion locks them in too, so two
        // shares (or a share and a deletion) at once cannot each hold a project the other waits for.
        const wanted = [...new Set(slugs)].sort();
        await tx.query("SELECT id FROM projects WHERE user_id = $1 AND slug = ANY($2::text[]) ORDER BY id FOR UPDATE", [ownerId, wanted]);
        const chosen: Access[] = [];
        for (const slug of wanted) {
          const access = await resolveProject(tx, ownerId, slug, { lock: true, ownerOnly: true });
          if (access.sharing && access.sharing.otherUserId !== collaboratorId) {
            throw new AppError(409, "already_shared", "A project can be shared with one person for now.", { project: access.viewerSlug });
          }
          chosen.push(access);
        }
        // Pages the owner keeps to themself become their private notes first, history and all.
        for (const [slug, paths] of Object.entries(opts.keepPrivate ?? {})) {
          const access = chosen.find((a) => a.viewerSlug === slug);
          if (!access) throw new AppError(422, "invalid_body", `"${slug.slice(0, 64)}" is not one of the projects being shared.`);
          for (const path of [...new Set(paths)]) await makePrivate(tx, access.row, ownerId, path);
        }
        // Projects first, then the member: the same order unshare and rescue take their locks in.
        await lockUser(tx, collaboratorId);
        const out: Project[] = [];
        const sharing: Sharing = { role: "owner", otherUserId: collaboratorId, otherName };
        for (const access of chosen) {
          // Already shared with this person: nothing changes, so it is not reported as shared now.
          if (!access.sharing) {
            const memberSlug = await freeSlug(tx, collaboratorId, access.row.slug);
            await tx.query(
              `INSERT INTO project_members (project_id, user_id, slug) VALUES ($1, $2, $3)
               ON CONFLICT (project_id, user_id) DO UPDATE SET slug = EXCLUDED.slug, added_at = now(), removed_at = NULL`,
              [access.row.id, collaboratorId, memberSlug],
            );
            await tx.query(`INSERT INTO project_events (project_id, kind, user_id, other_user_id, person_name) VALUES ($1, 'shared', $2::text, $3, ${NAME_NOW("$2::text")})`, [
              access.row.id,
              ownerId,
              collaboratorId,
            ]);
            out.push(show(access.row, { sharing }));
          }
        }
        return out;
      });
    },

    /** The owner stops sharing a project. The member's private notes on it are saved for them. */
    async unshare(ownerId: string, slug: string): Promise<{ memberId: string; rescued: string | null }> {
      if (!sharingOn) throw sharingOff();
      return db.transaction(async (tx) => {
        const access = await resolveProject(tx, ownerId, slug, { lock: true, ownerOnly: true });
        if (!access.sharing) throw new AppError(404, "not_found", `"${access.viewerSlug}" is not shared with anyone.`);
        const memberId = access.sharing.otherUserId;
        return { memberId, rescued: await endMembership(tx, access.row, memberId, "unshared") };
      });
    },

    /** A member leaves a shared project. Their private notes on it are saved for them. */
    async leave(memberId: string, slug: string): Promise<{ ownerId: string; rescued: string | null }> {
      if (!sharingOn) throw sharingOff();
      return db.transaction(async (tx) => {
        const access = await resolveProject(tx, memberId, slug, { lock: true });
        if (access.role === "owner") throw new AppError(422, "invalid_request", "This is your own project. Unshare it instead.");
        return { ownerId: access.row.user_id, rescued: await endMembership(tx, access.row, memberId, "left") };
      });
    },

    /**
     * Ends every share between two people, in both directions, before they stop being collaborators.
     * `a` is the person doing it. Each project is returned with its owner's slug.
     */
    async unshareAllBetween(a: string, b: string): Promise<EndedShare[]> {
      if (!sharingOn) return [];
      return db.transaction((tx) => unshareBetween(tx, a, b));
    },

    /**
     * Two people stop being collaborators: the pair goes and every share between them ends, in one
     * transaction. The pair row is deleted first; shareProjects reads it FOR SHARE, so a share that
     * started before this waits to be ended here, and one that starts after finds no pair.
     */
    async endCollaboration(a: string, b: string): Promise<EndedShare[]> {
      const [x, y] = a < b ? [a, b] : [b, a];
      return db.transaction(async (tx) => {
        await tx.query("DELETE FROM collaborators WHERE user_a = $1 AND user_b = $2", [x, y]);
        return sharingOn ? unshareBetween(tx, a, b) : [];
      });
    },

    /**
     * Called before an account is deleted. Members of the person's shared projects keep their private
     * notes, moved into projects of their own; they are returned so they can be told. Projects the
     * person was a member of record that they left, and are returned so their owners can be told.
     */
    async prepareAccountDeletion(userId: string): Promise<{ members: RescuedMember[]; left: LeftProject[] }> {
      if (!sharingOn) return { members: [], left: [] };
      return db.transaction(async (tx) => {
        const owned = await tx.query<ProjectRow>(
          `SELECT ${P_COLS} FROM projects p
            WHERE p.user_id = $1 AND EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.removed_at IS NULL)
            ORDER BY p.id FOR UPDATE OF p`,
          [userId],
        );
        const out: RescuedMember[] = [];
        for (const project of owned) out.push(...(await rescueMembers(tx, project)));
        const joined = await tx.query<ProjectRow>(
          `SELECT ${P_COLS} FROM project_members m JOIN projects p ON p.id = m.project_id
            WHERE m.user_id = $1 AND m.removed_at IS NULL ORDER BY p.id FOR UPDATE OF p`,
          [userId],
        );
        // Their own private notes go with the account.
        for (const project of joined) await endMembership(tx, project, userId, "left", { rescue: false });
        return { members: out, left: joined.map((p) => ({ ownerId: p.user_id, projectName: p.name })) };
      });
    },
  };
}

export type Service = ReturnType<typeof createService>;

/**
 * Ranks and limits first, then builds snippets for those 20 rows only: a subquery with LIMIT is never
 * flattened, so ts_headline cannot run over every match. Snippets come from a prefix of the page
 * (audit D4).
 */
export function searchSql(withProject: boolean, sharing = false): string {
  // In one project ($1 its id, $3 the viewer's slug for it, $4 the viewer's id, access already
  // checked); across the person's own projects ($1 their id), plus those shared with them now when
  // sharing is on. Either way, never someone else's private notes.
  const project = withProject ? "$3::text" : sharing ? "CASE WHEN pr.user_id = $1 THEN pr.slug ELSE pm.slug END" : "pr.slug";
  const members = !withProject && sharing ? "LEFT JOIN project_members pm ON pm.project_id = pr.id AND pm.user_id = $1 AND pm.removed_at IS NULL" : "";
  const where = withProject ? "pr.id = $1" : sharing ? "(pr.user_id = $1 OR pm.user_id IS NOT NULL)" : "pr.user_id = $1";
  return `SELECT m.project, m.path, m.version,
                 ts_headline('english', left(p.search_text, ${SNIPPET_SOURCE_CHARS}), q,
                             'MaxFragments=2, MaxWords=25, MinWords=8, StartSel=**, StopSel=**') AS snippet
            FROM (SELECT p.id, ${project} AS project, p.path, p.version, ts_rank(p.search, q) AS rank
                    FROM pages p
                    JOIN projects pr ON pr.id = p.project_id
                    ${members}
                    CROSS JOIN websearch_to_tsquery('english', $2) AS q
                   WHERE ${where} AND p.deleted_at IS NULL AND ${SEEN_BY("p.", withProject ? "$4" : "$1")} AND p.search @@ q
                   ORDER BY rank DESC, project, p.path
                   LIMIT 20) m
            JOIN pages p ON p.id = m.id
           CROSS JOIN websearch_to_tsquery('english', $2) AS q
           ORDER BY m.rank DESC, m.project, m.path`;
}
