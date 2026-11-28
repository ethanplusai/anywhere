import { sha256Hex } from "../auth/crypto.js";
import type { Limits } from "../config.js";
import type { Db } from "../db/db.js";
import { AppError } from "./errors.js";
import { describeSecrets, findSecrets } from "./secrets.js";

/*
 * A person's main agent file: the instructions every coding agent reads at the start of a session
 * (CLAUDE.md, AGENTS.md, GEMINI.md). One master copy per account, with history; the anywr command
 * keeps each agent's own file in step with it. Every save names the version it was based on.
 */

export const MAX_INSTRUCTIONS_BYTES = 131072;

export interface Instructions {
  version: number;
  content: string;
  sha256: string;
  updatedAt: string;
  actor: string | null;
}

export interface InstructionsVersion {
  version: number;
  actor: string | null;
  createdAt: string;
  size: number;
}

interface VersionRow {
  version: number;
  content: string;
  size: number;
  actor: string | null;
  created_at: Date;
}

export function createInstructionsService(db: Db, limits: Limits) {
  async function charge(tx: Db, userId: string, delta: number): Promise<void> {
    if (delta === 0) return;
    const rows = await tx.query(
      `UPDATE users SET storage_bytes = GREATEST(0, storage_bytes + $2)
        WHERE id = $1 AND ($2 <= 0 OR storage_bytes + $2 <= $3) RETURNING storage_bytes`,
      [userId, delta, limits.maxBytesPerUser],
    );
    if (!rows[0]) throw new AppError(422, "quota_exceeded", "This account has reached its storage limit. Delete pages, skills or projects you no longer need first.");
  }

  const shape = (r: VersionRow): Instructions => ({
    version: r.version,
    content: r.content,
    sha256: sha256Hex(Buffer.from(r.content, "utf8")),
    updatedAt: new Date(r.created_at).toISOString(),
    actor: r.actor,
  });

  async function latest(q: Db, userId: string): Promise<VersionRow | undefined> {
    const rows = await q.query<VersionRow>(
      `SELECT v.version, v.content, v.size, v.actor, v.created_at FROM agent_files f
         JOIN agent_file_versions v ON v.user_id = f.user_id AND v.version = f.latest_version WHERE f.user_id = $1`,
      [userId],
    );
    return rows[0];
  }

  function check(content: unknown): string {
    if (typeof content !== "string") throw new AppError(422, "invalid_body", "content must be a string.");
    const size = Buffer.byteLength(content, "utf8");
    if (size > MAX_INSTRUCTIONS_BYTES) {
      throw new AppError(422, "too_large", `Your main agent file is ${size} bytes; it is limited to ${MAX_INSTRUCTIONS_BYTES} bytes.`);
    }
    const found = findSecrets(content);
    if (found.length) {
      throw new AppError(
        422,
        "contains_secret",
        `Your main agent file looks like it contains a secret: ${describeSecrets(found)}. Anywhere does not store keys, tokens or passwords. Remove it, or say where it is kept instead, and save again.`,
        { secrets: found },
      );
    }
    return content;
  }

  async function write(userId: string, content: string, baseVersion: number, actor: string): Promise<Instructions> {
    return db.transaction(async (tx) => {
      const [f] = await tx.query<{ latest_version: number }>("SELECT latest_version FROM agent_files WHERE user_id = $1 FOR UPDATE", [userId]);
      const now = f?.latest_version ?? 0;
      if (baseVersion !== now) {
        const current = await latest(tx, userId);
        throw new AppError(409, "version_conflict", now === 0 ? "There is no main agent file yet: save it with base version 0." : `Your main agent file has changed: it is now at version ${now}.`, {
          current: current ? shape(current) : null,
        });
      }
      const version = now + 1;
      const size = Buffer.byteLength(content, "utf8");
      await charge(tx, userId, size);
      await tx.query("INSERT INTO agent_file_versions (user_id, version, content, size, actor) VALUES ($1, $2, $3, $4, $5)", [userId, version, content, size, actor]);
      if (f) await tx.query("UPDATE agent_files SET latest_version = $2, updated_at = now() WHERE user_id = $1", [userId, version]);
      else await tx.query("INSERT INTO agent_files (user_id, latest_version) VALUES ($1, $2)", [userId, version]);
      const [freed] = await tx.query<{ size: string | null }>(
        `WITH d AS (DELETE FROM agent_file_versions WHERE user_id = $1 AND version <= $2 RETURNING size)
         SELECT COALESCE(sum(size), 0) AS size FROM d`,
        [userId, version - limits.revisionsKept],
      );
      await charge(tx, userId, -Number(freed?.size ?? 0));
      return shape((await latest(tx, userId))!);
    });
  }

  return {
    async get(userId: string): Promise<Instructions | null> {
      const r = await latest(db, userId);
      return r ? shape(r) : null;
    },

    /** baseVersion is the version the change was made from; 0 for the first save. */
    async save(userId: string, content: string, opts: { baseVersion: number; actor: string }): Promise<Instructions> {
      return write(userId, check(content), opts.baseVersion, opts.actor);
    },

    async versions(userId: string): Promise<InstructionsVersion[]> {
      const rows = await db.query<VersionRow>("SELECT version, content, size, actor, created_at FROM agent_file_versions WHERE user_id = $1 ORDER BY version DESC", [userId]);
      return rows.map((r) => ({ version: r.version, actor: r.actor, createdAt: new Date(r.created_at).toISOString(), size: Number(r.size) }));
    },

    /** Saves an old version's text as a new version. */
    async restore(userId: string, version: number, actor: string): Promise<Instructions> {
      const [old] = await db.query<VersionRow>("SELECT version, content, size, actor, created_at FROM agent_file_versions WHERE user_id = $1 AND version = $2", [userId, version]);
      if (!old) throw new AppError(404, "not_found", `Your main agent file has no version ${String(version).slice(0, 20)}.`);
      const [f] = await db.query<{ latest_version: number }>("SELECT latest_version FROM agent_files WHERE user_id = $1", [userId]);
      return write(userId, old.content, f!.latest_version, actor);
    },
  };
}

export type InstructionsService = ReturnType<typeof createInstructionsService>;
