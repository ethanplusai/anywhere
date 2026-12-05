import { newId } from "../auth/crypto.js";
import { recordEvent } from "../auth/events.js";
import type { Db } from "../db/db.js";
import { AppError } from "./errors.js";
import { cleanName } from "./names.js";

/*
 * Share drafts: an agent's suggestion to share some of the person's projects with one of their
 * collaborators. A draft shares nothing. The person approves it in the browser, where the identity
 * check runs, or dismisses it. Drafts expire after 7 days.
 */

export const DRAFT_DAYS = 7;
/** At most this many projects in one draft. */
export const DRAFT_MAX_PROJECTS = 50;

export interface ShareDraft {
  id: string;
  ownerId: string;
  collaboratorId: string;
  /** The collaborator's display name, or their email. */
  collaboratorName: string;
  /** The drafted projects the owner still owns, by their current slug and name. */
  projects: { id: string; slug: string; name: string }[];
  /** How many drafted projects the owner no longer has (deleted since): approving such a draft is refused. */
  dropped: number;
  actor: string | null;
  createdAt: string;
  expiresAt: string;
}

interface DraftRow {
  id: string;
  owner_id: string;
  collaborator_id: string;
  collaborator_name: string;
  project_ids: unknown;
  actor: string | null;
  created_at: Date;
  expires_at: Date;
}

const iso = (d: Date) => new Date(d).toISOString();
const notFound = () => new AppError(404, "not_found", "That share draft is not here. It may have expired, or been approved or dismissed.");

export function createShareDraftsService(db: Db, opts: { now?: () => number } = {}) {
  const now = () => new Date((opts.now ?? Date.now)()).toISOString();

  const SELECT = `SELECT d.id, d.owner_id, d.collaborator_id, COALESCE(NULLIF(u.display_name, ''), u.email) AS collaborator_name,
                         d.project_ids, d.actor, d.created_at, d.expires_at
                    FROM share_drafts d JOIN users u ON u.id = d.collaborator_id`;

  async function view(r: DraftRow): Promise<ShareDraft> {
    const ids = Array.isArray(r.project_ids) ? r.project_ids.filter((x): x is string => typeof x === "string") : [];
    // Only projects the owner still has; slugs and names as they are now.
    const projects = ids.length
      ? await db.query<{ id: string; slug: string; name: string }>(
          "SELECT id, slug, name FROM projects WHERE user_id = $1 AND id = ANY($2::text[]) ORDER BY name, slug",
          [r.owner_id, ids],
        )
      : [];
    return {
      id: r.id,
      ownerId: r.owner_id,
      collaboratorId: r.collaborator_id,
      collaboratorName: r.collaborator_name,
      projects,
      dropped: new Set(ids).size - projects.length,
      actor: r.actor,
      createdAt: iso(r.created_at),
      expiresAt: iso(r.expires_at),
    };
  }

  /** A pending, unexpired draft of this owner's; anything else is not found. */
  async function pending(ownerId: string, id: string): Promise<DraftRow> {
    if (typeof id !== "string" || id.length > 64) throw notFound();
    const rows = await db.query<DraftRow>(
      `${SELECT} WHERE d.id = $1 AND d.owner_id = $2 AND d.status = 'pending' AND d.expires_at > $3::timestamptz`,
      [id, ownerId, now()],
    );
    if (!rows[0]) throw notFound();
    return rows[0];
  }

  return {
    /**
     * Drafts sharing the owner's projects (by their slugs) with one of their collaborators. Every
     * slug must be a project the owner owns, and the other person must be a collaborator now.
     * Nothing is shared.
     */
    async create(ownerId: string, slugs: string[], collaboratorId: string, actor: string | null): Promise<ShareDraft> {
      if (!Array.isArray(slugs) || !slugs.length || slugs.length > DRAFT_MAX_PROJECTS || slugs.some((s) => typeof s !== "string")) {
        throw new AppError(422, "invalid_body", `Choose 1 to ${DRAFT_MAX_PROJECTS} projects.`);
      }
      const [a, b] = ownerId < collaboratorId ? [ownerId, collaboratorId] : [collaboratorId, ownerId];
      const pair = await db.query("SELECT 1 FROM collaborators WHERE user_a = $1 AND user_b = $2", [a, b]);
      if (ownerId === collaboratorId || !pair[0]) {
        throw new AppError(403, "not_collaborator", "You can share projects only with your collaborators.");
      }
      const wanted = [...new Set(slugs)];
      const owned = await db.query<{ id: string; slug: string }>("SELECT id, slug FROM projects WHERE user_id = $1 AND slug = ANY($2::text[])", [
        ownerId,
        wanted,
      ]);
      const missing = wanted.filter((s) => !owned.some((p) => p.slug === s));
      if (missing.length) {
        throw new AppError(
          404,
          "not_found",
          `You do not own ${missing.map((s) => `"${s.slice(0, 64)}"`).join(", ")}. Only a project's owner can share it.`,
        );
      }
      // One other person per project for now: a project already shared with someone else cannot be.
      const taken = await db.query<{ slug: string }>(
        `SELECT p.slug FROM project_members m JOIN projects p ON p.id = m.project_id
          WHERE m.project_id = ANY($1::text[]) AND m.removed_at IS NULL AND m.user_id <> $2`,
        [owned.map((p) => p.id), collaboratorId],
      );
      if (taken.length) {
        throw new AppError(409, "already_shared", `A project can be shared with one person for now, and ${taken.map((p) => p.slug).join(", ")} already is.`);
      }
      const id = newId();
      const created = now();
      await db.query(
        `INSERT INTO share_drafts (id, owner_id, collaborator_id, project_ids, actor, created_at, expires_at)
         VALUES ($1, $2, $3, $4::jsonb, $5, $6::timestamptz, $6::timestamptz + make_interval(days => $7))`,
        [id, ownerId, collaboratorId, JSON.stringify(owned.map((p) => p.id)), actor, created, DRAFT_DAYS],
      );
      const draft = await view(await pending(ownerId, id));
      // On the security page, so a draft the person did not ask for is noticed. No email.
      const n = draft.projects.length;
      await recordEvent(db, ownerId, "share_drafted", `Share ${n} project${n === 1 ? "" : "s"} with ${cleanName(draft.collaboratorName)}`, { device: "", ip: "" });
      return draft;
    },

    /** One of the owner's drafts that is still waiting. */
    async get(ownerId: string, id: string): Promise<ShareDraft> {
      return view(await pending(ownerId, id));
    },

    /** The owner's drafts still waiting, newest first. */
    async listPending(ownerId: string): Promise<ShareDraft[]> {
      const rows = await db.query<DraftRow>(
        `${SELECT} WHERE d.owner_id = $1 AND d.status = 'pending' AND d.expires_at > $2::timestamptz ORDER BY d.created_at DESC, d.id`,
        [ownerId, now()],
      );
      return Promise.all(rows.map(view));
    },

    /** Marks a waiting draft approved, once; the caller shares its projects. */
    async markApproved(ownerId: string, id: string): Promise<ShareDraft> {
      const draft = await pending(ownerId, id);
      const rows = await db.query("UPDATE share_drafts SET status = 'approved' WHERE id = $1 AND owner_id = $2 AND status = 'pending' RETURNING id", [
        id,
        ownerId,
      ]);
      if (!rows[0]) throw notFound();
      return view(draft);
    },

    /** Drops a waiting draft. */
    async dismiss(ownerId: string, id: string): Promise<void> {
      await pending(ownerId, id);
      const rows = await db.query("UPDATE share_drafts SET status = 'dismissed' WHERE id = $1 AND owner_id = $2 AND status = 'pending' RETURNING id", [
        id,
        ownerId,
      ]);
      if (!rows[0]) throw notFound();
    },
  };
}

export type ShareDraftsService = ReturnType<typeof createShareDraftsService>;
