import { newId } from "../auth/crypto.js";
import type { Limits } from "../config.js";
import type { Db } from "../db/db.js";
import { assertSkillName, assertTag, bundleDigest, checkBundle, MAX_TAGS, SKILL_LIMITS, storedBundle, type Bundle, type SkillFileInput } from "../skills/bundle.js";
import { AppError } from "./errors.js";

/*
 * A person's own skills. Only the person, in the browser, saves, publishes, turns on or off,
 * restores and deletes a skill; an agent can only propose one (see propose), which waits as the
 * skill's pending version until the person publishes or dismisses it. Agents are served the
 * published version of each skill that is turned on, and nothing else.
 */

export type SkillState = "on" | "off" | "proposed";
/** Always: in every agent's skills folder and every chat. Library: where a project names one of its tags, or on request. */
export type SkillMode = "always" | "library";
export const SKILL_MODES: readonly SkillMode[] = ["always", "library"];

export interface SkillSummary {
  name: string;
  description: string;
  state: SkillState;
  mode: SkillMode;
  tags: string[];
  /** bundleDigest of the version shown (the published one, else the proposal); "" when none. */
  digest: string;
  publishedVersion: number | null;
  latestVersion: number;
  containsCode: boolean;
  size: number;
  updatedAt: string;
  pending: { version: number; baseVersion: number | null; actor: string | null; createdAt: string } | null;
}

export interface SkillVersionInfo {
  version: number;
  actor: string | null;
  proposed: boolean;
  createdAt: string;
  size: number;
}

export interface SkillDetail extends SkillSummary {
  version: number;
  bundle: Bundle;
}

interface SkillRow {
  id: string;
  user_id: string;
  name: string;
  latest_version: number;
  published_version: number | null;
  pending_version: number | null;
  enabled: boolean;
  mode: SkillMode;
  tags: unknown;
  updated_at: Date;
}

interface VersionRow {
  version: number;
  files: SkillFileInput[] | string;
  size: number;
  contains_code: boolean;
  proposed: boolean;
  base_version: number | null;
  actor: string | null;
  created_at: Date;
}

const SKILL_COLS = "id, user_id, name, latest_version, published_version, pending_version, enabled, mode, tags, updated_at";
const VERSION_COLS = "version, files, size, contains_code, proposed, base_version, actor, created_at";

function notFound(name: string): AppError {
  return new AppError(404, "not_found", `No skill "${String(name).slice(0, 80)}".`);
}

/** jsonb arrives parsed from pg and PGlite alike; anything else is treated as no tags. */
function tagList(v: unknown): string[] {
  const a = typeof v === "string" ? (JSON.parse(v) as unknown) : v;
  return Array.isArray(a) ? a.filter((t): t is string => typeof t === "string") : [];
}

function filesOf(row: VersionRow): SkillFileInput[] {
  return typeof row.files === "string" ? (JSON.parse(row.files) as SkillFileInput[]) : row.files;
}

export function createSkillService(db: Db, limits: Limits) {
  const quotaError = () =>
    new AppError(422, "quota_exceeded", "This account has reached its storage limit. Delete skills, pages or projects you no longer need, or make the skill smaller.");

  async function charge(tx: Db, userId: string, delta: number): Promise<void> {
    if (delta === 0) return;
    const rows = await tx.query(
      `UPDATE users SET storage_bytes = GREATEST(0, storage_bytes + $2)
        WHERE id = $1 AND ($2 <= 0 OR storage_bytes + $2 <= $3) RETURNING storage_bytes`,
      [userId, delta, limits.maxBytesPerUser],
    );
    if (!rows[0]) throw quotaError();
  }

  async function find(q: Db, userId: string, name: string, lock = false): Promise<SkillRow | undefined> {
    if (typeof name !== "string" || !/^[a-z0-9-]{1,64}$/.test(name)) return undefined;
    const rows = await q.query<SkillRow>(`SELECT ${SKILL_COLS} FROM skills WHERE user_id = $1 AND name = $2${lock ? " FOR UPDATE" : ""}`, [userId, name]);
    return rows[0];
  }

  async function mustFind(q: Db, userId: string, name: string, lock = false): Promise<SkillRow> {
    const row = await find(q, userId, name, lock);
    if (!row) throw notFound(name);
    return row;
  }

  async function versionRow(q: Db, skillId: string, version: number): Promise<VersionRow | undefined> {
    const rows = await q.query<VersionRow>(`SELECT ${VERSION_COLS} FROM skill_versions WHERE skill_id = $1 AND version = $2`, [skillId, version]);
    return rows[0];
  }

  async function assertRoom(tx: Db, userId: string): Promise<void> {
    const [c] = await tx.query<{ n: string }>("SELECT count(*) AS n FROM skills WHERE user_id = $1", [userId]);
    if (Number(c?.n ?? 0) >= SKILL_LIMITS.maxSkills) {
      throw new AppError(422, "quota_exceeded", `An account can have at most ${SKILL_LIMITS.maxSkills} skills. Delete one you no longer use first.`);
    }
  }

  /** Inserts a version and charges for it. */
  async function addVersion(tx: Db, skill: { id: string; user_id: string }, version: number, bundle: Bundle, opts: { proposed: boolean; base: number | null; actor: string }): Promise<void> {
    await charge(tx, skill.user_id, bundle.size);
    await tx.query(
      `INSERT INTO skill_versions (skill_id, version, files, size, contains_code, proposed, base_version, actor) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [skill.id, version, JSON.stringify(bundle.files.map((f) => ({ path: f.path, content: f.content }))), bundle.size, bundle.containsCode, opts.proposed, opts.base, opts.actor],
    );
  }

  async function dropVersion(tx: Db, skill: SkillRow, version: number): Promise<void> {
    const [gone] = await tx.query<{ size: number }>("DELETE FROM skill_versions WHERE skill_id = $1 AND version = $2 RETURNING size", [skill.id, version]);
    if (gone) await charge(tx, skill.user_id, -Number(gone.size));
  }

  /** Keeps the last revisionsKept versions, and always the published and pending ones. */
  async function trim(tx: Db, skillId: string, userId: string): Promise<void> {
    const [s] = await tx.query<SkillRow>(`SELECT ${SKILL_COLS} FROM skills WHERE id = $1`, [skillId]);
    if (!s) return;
    const [freed] = await tx.query<{ size: string | null }>(
      `WITH d AS (DELETE FROM skill_versions WHERE skill_id = $1 AND version <= $2
                    AND version IS DISTINCT FROM $3 AND version IS DISTINCT FROM $4 RETURNING size)
       SELECT COALESCE(sum(size), 0) AS size FROM d`,
      [skillId, s.latest_version - limits.revisionsKept, s.published_version, s.pending_version],
    );
    await charge(tx, userId, -Number(freed?.size ?? 0));
  }

  async function summarize(q: Db, row: SkillRow): Promise<SkillSummary> {
    const shown = row.published_version ?? row.pending_version;
    const v = shown === null ? undefined : await versionRow(q, row.id, shown);
    const bundle = v ? storedBundle(row.name, filesOf(v)) : undefined;
    const p = row.pending_version === null ? undefined : row.pending_version === shown ? v : await versionRow(q, row.id, row.pending_version);
    return {
      name: row.name,
      description: bundle?.frontmatter.description ?? "",
      state: row.published_version === null ? "proposed" : row.enabled ? "on" : "off",
      mode: row.mode,
      tags: tagList(row.tags),
      digest: v ? bundleDigest(filesOf(v)) : "",
      publishedVersion: row.published_version,
      latestVersion: row.latest_version,
      containsCode: v?.contains_code ?? false,
      size: v ? Number(v.size) : 0,
      updatedAt: new Date(row.updated_at).toISOString(),
      pending: p ? { version: p.version, baseVersion: p.base_version, actor: p.actor, createdAt: new Date(p.created_at).toISOString() } : null,
    };
  }

  async function reread(q: Db, id: string): Promise<SkillSummary> {
    const [row] = await q.query<SkillRow>(`SELECT ${SKILL_COLS} FROM skills WHERE id = $1`, [id]);
    return summarize(q, row!);
  }

  return {
    async list(userId: string): Promise<SkillSummary[]> {
      const rows = await db.query<SkillRow>(`SELECT ${SKILL_COLS} FROM skills WHERE user_id = $1 ORDER BY name`, [userId]);
      return Promise.all(rows.map((r) => summarize(db, r)));
    },

    /** A version of a skill: by default the published one, or the proposal for one never published. */
    async get(userId: string, name: string, version?: number): Promise<SkillDetail> {
      const row = await mustFind(db, userId, name);
      const want = version ?? row.published_version ?? row.pending_version;
      const v = want === null || want === undefined ? undefined : await versionRow(db, row.id, want);
      if (!v) throw new AppError(404, "not_found", `Skill "${name}" has no version ${String(want)}.`);
      return { ...(await summarize(db, row)), version: v.version, bundle: storedBundle(row.name, filesOf(v)) };
    },

    /**
     * What agents get: the published version of every skill that is turned on, optionally only
     * those in one mode, and only those with any of the given tags.
     */
    async served(userId: string, opts: { mode?: SkillMode; tags?: string[] } = {}): Promise<(Bundle & { mode: SkillMode; tags: string[] })[]> {
      const rows = await db.query<{ name: string; files: SkillFileInput[] | string; mode: SkillMode; tags: unknown }>(
        `SELECT s.name, s.mode, s.tags, v.files FROM skills s JOIN skill_versions v ON v.skill_id = s.id AND v.version = s.published_version
          WHERE s.user_id = $1 AND s.enabled ORDER BY s.name`,
        [userId],
      );
      return rows
        .map((r) => ({ ...storedBundle(r.name, typeof r.files === "string" ? JSON.parse(r.files) : r.files), mode: r.mode, tags: tagList(r.tags) }))
        .filter((b) => (opts.mode ? b.mode === opts.mode : true) && (opts.tags ? b.tags.some((t) => opts.tags!.includes(t)) : true));
    },

    /** Every published skill with its files' sizes and digests, in one query (for anywr sync). */
    async syncList(userId: string): Promise<{ name: string; mode: SkillMode; tags: string[]; enabled: boolean; publishedVersion: number; digest: string; files: { path: string; size: number; sha256: string }[] }[]> {
      const rows = await db.query<{ name: string; mode: SkillMode; tags: unknown; enabled: boolean; published_version: number; files: SkillFileInput[] | string }>(
        `SELECT s.name, s.mode, s.tags, s.enabled, s.published_version, v.files FROM skills s
           JOIN skill_versions v ON v.skill_id = s.id AND v.version = s.published_version
          WHERE s.user_id = $1 ORDER BY s.name`,
        [userId],
      );
      return rows.map((r) => {
        const files = typeof r.files === "string" ? (JSON.parse(r.files) as SkillFileInput[]) : r.files;
        const b = storedBundle(r.name, files);
        return { name: r.name, mode: r.mode, tags: tagList(r.tags), enabled: r.enabled, publishedVersion: r.published_version, digest: bundleDigest(files), files: b.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256 })) };
      });
    },

    async setMode(userId: string, name: string, mode: SkillMode): Promise<void> {
      if (!SKILL_MODES.includes(mode)) throw new AppError(422, "invalid_body", `mode must be one of ${SKILL_MODES.join(", ")}.`);
      const row = await mustFind(db, userId, name);
      await db.query("UPDATE skills SET mode = $2, updated_at = now() WHERE id = $1", [row.id, mode]);
    },

    async setTags(userId: string, name: string, tags: string[]): Promise<void> {
      if (!Array.isArray(tags)) throw new AppError(422, "invalid_body", "tags must be a list.");
      for (const t of tags) assertTag(t);
      const clean = [...new Set(tags)].sort();
      if (clean.length > MAX_TAGS) throw new AppError(422, "invalid_body", `A skill can have at most ${MAX_TAGS} tags.`);
      const row = await mustFind(db, userId, name);
      await db.query("UPDATE skills SET tags = $2, updated_at = now() WHERE id = $1", [row.id, JSON.stringify(clean)]);
    },

    /**
     * A change synced from the person's own disk (the anywr command): saved and published at once,
     * like a browser save. baseVersion is the version last synced, so it is checked against the
     * published version; a proposal still waiting for review stays waiting. 0 creates the skill.
     */
    async saveSynced(userId: string, name: string, files: SkillFileInput[], opts: { baseVersion: number; actor: string }): Promise<SkillSummary> {
      assertSkillName(name);
      const bundle = checkBundle(name, files);
      return db.transaction(async (tx) => {
        const row = await find(tx, userId, name, true);
        if (!row) {
          if (opts.baseVersion !== 0) throw notFound(name);
          await assertRoom(tx, userId);
          const id = newId();
          await tx.query("INSERT INTO skills (id, user_id, name, latest_version, published_version) VALUES ($1, $2, $3, 1, 1)", [id, userId, name]);
          await addVersion(tx, { id, user_id: userId }, 1, bundle, { proposed: false, base: null, actor: opts.actor });
          return reread(tx, id);
        }
        if (row.published_version === null || opts.baseVersion !== row.published_version) {
          const now = row.published_version ?? 0;
          const shown = await summarize(tx, row);
          throw new AppError(409, "version_conflict", opts.baseVersion === 0 ? `A skill called "${name}" already exists.` : `Skill "${name}" has changed: it is now at version ${now}.`, {
            current: { version: now, digest: shown.digest },
          });
        }
        const version = row.latest_version + 1;
        await addVersion(tx, row, version, bundle, { proposed: false, base: row.published_version, actor: opts.actor });
        await tx.query("UPDATE skills SET latest_version = $2, published_version = $2, updated_at = now() WHERE id = $1", [row.id, version]);
        await trim(tx, row.id, userId);
        return reread(tx, row.id);
      });
    },

    /** The person saves in the browser: a new version, published at once. baseVersion 0 creates the skill. */
    async save(userId: string, name: string, files: SkillFileInput[], opts: { baseVersion: number; actor: string }): Promise<SkillSummary> {
      assertSkillName(name);
      const bundle = checkBundle(name, files);
      return db.transaction(async (tx) => {
        const row = await find(tx, userId, name, true);
        if (!row) {
          if (opts.baseVersion !== 0) throw notFound(name);
          await assertRoom(tx, userId);
          const id = newId();
          await tx.query("INSERT INTO skills (id, user_id, name, latest_version, published_version) VALUES ($1, $2, $3, 1, 1)", [id, userId, name]);
          await addVersion(tx, { id, user_id: userId }, 1, bundle, { proposed: false, base: null, actor: opts.actor });
          return reread(tx, id);
        }
        if (opts.baseVersion !== row.latest_version) {
          throw new AppError(409, "version_conflict", opts.baseVersion === 0 ? `A skill called "${name}" already exists.` : `Skill "${name}" has changed: it is now at version ${row.latest_version}.`);
        }
        const version = row.latest_version + 1;
        await addVersion(tx, row, version, bundle, { proposed: false, base: row.published_version, actor: opts.actor });
        await tx.query("UPDATE skills SET latest_version = $2, published_version = $2, updated_at = now() WHERE id = $1", [row.id, version]);
        await trim(tx, row.id, userId);
        return reread(tx, row.id);
      });
    },

    /**
     * An agent proposes a skill or a change. Nothing is served until the person publishes it. A
     * change to a published skill names the version the agent read (baseVersion), so a proposal
     * built on an older version can never be published over the person's newer edit.
     */
    async propose(userId: string, name: string, files: SkillFileInput[], actor: string, baseVersion?: number): Promise<{ version: number; created: boolean }> {
      assertSkillName(name);
      const bundle = checkBundle(name, files);
      return db.transaction(async (tx) => {
        const row = await find(tx, userId, name, true);
        if (!row) {
          await assertRoom(tx, userId);
          const id = newId();
          await tx.query("INSERT INTO skills (id, user_id, name, latest_version, pending_version) VALUES ($1, $2, $3, 1, 1)", [id, userId, name]);
          await addVersion(tx, { id, user_id: userId }, 1, bundle, { proposed: true, base: null, actor });
          return { version: 1, created: true };
        }
        if (row.published_version !== null && baseVersion !== row.published_version) {
          throw new AppError(
            409,
            "version_conflict",
            `Skill "${name}" is at version ${row.published_version}${baseVersion === undefined ? "" : `, not ${baseVersion}`}. Read it with get_skill, build your change on that version, and propose again with base_version ${row.published_version}.`,
          );
        }
        if (row.pending_version !== null) await dropVersion(tx, row, row.pending_version);
        const version = row.latest_version + 1;
        await addVersion(tx, row, version, bundle, { proposed: true, base: row.published_version, actor });
        await tx.query("UPDATE skills SET latest_version = $2, pending_version = $2, updated_at = now() WHERE id = $1", [row.id, version]);
        await trim(tx, row.id, userId);
        return { version, created: false };
      });
    },

    async publishPending(userId: string, name: string, version: number, _actor: string): Promise<SkillSummary> {
      return db.transaction(async (tx) => {
        const row = await mustFind(tx, userId, name, true);
        if (row.pending_version === null || row.pending_version !== version) {
          throw new AppError(409, "version_conflict", `That proposal for "${name}" is no longer waiting. Reload to see what is.`);
        }
        const v = (await versionRow(tx, row.id, version))!;
        if (v.base_version !== row.published_version) {
          throw new AppError(409, "version_conflict", `This proposal was made before the latest edit to "${name}", so publishing it would undo that edit.`);
        }
        await tx.query("UPDATE skills SET published_version = $2, pending_version = NULL, updated_at = now() WHERE id = $1", [row.id, version]);
        return reread(tx, row.id);
      });
    },

    async dismissPending(userId: string, name: string, version: number): Promise<void> {
      await db.transaction(async (tx) => {
        const row = await mustFind(tx, userId, name, true);
        if (row.pending_version !== version) throw new AppError(409, "version_conflict", `That proposal for "${name}" is no longer waiting.`);
        if (row.published_version === null) {
          await removeRow(tx, row);
          return;
        }
        await dropVersion(tx, row, version);
        await tx.query("UPDATE skills SET pending_version = NULL, updated_at = now() WHERE id = $1", [row.id]);
      });
    },

    async setEnabled(userId: string, name: string, on: boolean): Promise<void> {
      const rows = await db.query("UPDATE skills SET enabled = $3, updated_at = now() WHERE user_id = $1 AND name = $2 RETURNING id", [userId, name, on]);
      if (!rows[0]) throw notFound(name);
    },

    async restore(userId: string, name: string, version: number, actor: string): Promise<SkillSummary> {
      return db.transaction(async (tx) => {
        const row = await mustFind(tx, userId, name, true);
        const v = await versionRow(tx, row.id, version);
        if (!v) throw new AppError(404, "not_found", `Skill "${name}" has no version ${version}.`);
        const bundle = checkBundle(name, filesOf(v));
        const next = row.latest_version + 1;
        await addVersion(tx, row, next, bundle, { proposed: false, base: row.published_version, actor });
        await tx.query("UPDATE skills SET latest_version = $2, published_version = $2, updated_at = now() WHERE id = $1", [row.id, next]);
        await trim(tx, row.id, userId);
        return reread(tx, row.id);
      });
    },

    async versions(userId: string, name: string): Promise<SkillVersionInfo[]> {
      const row = await mustFind(db, userId, name);
      const rows = await db.query<VersionRow>(`SELECT ${VERSION_COLS} FROM skill_versions WHERE skill_id = $1 ORDER BY version DESC`, [row.id]);
      return rows.map((v) => ({ version: v.version, actor: v.actor, proposed: v.proposed, createdAt: new Date(v.created_at).toISOString(), size: Number(v.size) }));
    },

    async remove(userId: string, name: string): Promise<void> {
      await db.transaction(async (tx) => removeRow(tx, await mustFind(tx, userId, name, true)));
    },
  };

  async function removeRow(tx: Db, row: SkillRow): Promise<void> {
    const [sum] = await tx.query<{ size: string | null }>("SELECT COALESCE(sum(size), 0) AS size FROM skill_versions WHERE skill_id = $1", [row.id]);
    await tx.query("DELETE FROM skills WHERE id = $1", [row.id]);
    await charge(tx, row.user_id, -Number(sum?.size ?? 0));
  }
}

export type SkillService = ReturnType<typeof createSkillService>;
