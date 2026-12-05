import { newId } from "../auth/crypto.js";
import { checkEmail, findUserByEmail, normalizeEmail } from "../auth/users.js";
import type { Db } from "../db/db.js";
import { AppError } from "./errors.js";

/*
 * Collaborators: two people who have agreed to share projects with each other. One asks by email;
 * the other accepts while signed in with that same address. Requests expire after 14 days.
 */

export const REQUEST_DAYS = 14;

export interface RequestView {
  id: string;
  fromUserId: string;
  fromName: string;
  fromEmail: string;
  toEmail: string;
  createdAt: string;
  expiresAt: string;
}

export interface Collaborator {
  userId: string;
  name: string;
  email: string;
  since: string;
}

interface RequestRow {
  id: string;
  from_user: string;
  from_name: string;
  from_email: string;
  to_email: string;
  created_at: Date;
  expires_at: Date;
}

const iso = (d: Date) => new Date(d).toISOString();
const pair = (a: string, b: string): [string, string] => (a < b ? [a, b] : [b, a]);
const notFound = () => new AppError(404, "not_found", "That request is not here.");

export function createCollaboratorsService(db: Db, opts: { now?: () => number } = {}) {
  const now = () => new Date((opts.now ?? Date.now)()).toISOString();

  const view = (r: RequestRow): RequestView => ({
    id: r.id,
    fromUserId: r.from_user,
    fromName: r.from_name || r.from_email,
    fromEmail: r.from_email,
    toEmail: r.to_email,
    createdAt: iso(r.created_at),
    expiresAt: iso(r.expires_at),
  });

  const SELECT = `SELECT r.id, r.from_user, u.display_name AS from_name, u.email AS from_email, r.to_email, r.created_at, r.expires_at
                    FROM collaborator_requests r JOIN users u ON u.id = r.from_user`;

  async function emailOf(q: Db, userId: string): Promise<string> {
    const rows = await q.query<{ email: string }>("SELECT email FROM users WHERE id = $1", [userId]);
    if (!rows[0]) throw notFound();
    return normalizeEmail(rows[0].email);
  }

  async function areCollaborators(a: string, b: string): Promise<boolean> {
    const [x, y] = pair(a, b);
    const rows = await db.query("SELECT 1 FROM collaborators WHERE user_a = $1 AND user_b = $2", [x, y]);
    return rows.length > 0;
  }

  return {
    async request(fromUserId: string, email: string): Promise<{ id: string; toEmail: string; existingUserId: string | null }> {
      const toEmail = normalizeEmail(checkEmail(email));
      if (toEmail === (await emailOf(db, fromUserId))) throw new AppError(422, "invalid_request", "That is your own email address.");
      const existing = await findUserByEmail(db, toEmail);
      const existingUserId = existing?.id ?? null;
      if (existingUserId && (await areCollaborators(fromUserId, existingUserId))) {
        const done = await db.query<{ id: string }>(
          `SELECT id FROM collaborator_requests WHERE status = 'accepted'
             AND ((from_user = $1 AND lower(to_email) = $2) OR (from_user = $3 AND lower(to_email) = $4))
           ORDER BY created_at DESC LIMIT 1`,
          [fromUserId, toEmail, existingUserId, await emailOf(db, fromUserId)],
        );
        if (done[0]) return { id: done[0].id, toEmail, existingUserId };
      }
      const pending = await db.query<{ id: string }>(
        `SELECT id FROM collaborator_requests WHERE from_user = $1 AND lower(to_email) = $2 AND status = 'pending' AND expires_at > $3::timestamptz
         ORDER BY created_at DESC LIMIT 1`,
        [fromUserId, toEmail, now()],
      );
      if (pending[0]) return { id: pending[0].id, toEmail, existingUserId };
      const id = newId();
      const at = (opts.now ?? Date.now)();
      await db.query(
        "INSERT INTO collaborator_requests (id, from_user, to_email, created_at, expires_at) VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz)",
        [id, fromUserId, toEmail, new Date(at).toISOString(), new Date(at + REQUEST_DAYS * 86400000).toISOString()],
      );
      return { id, toEmail, existingUserId };
    },

    /** Pending, unexpired requests sent to this person's current email. */
    async incoming(userId: string): Promise<RequestView[]> {
      const rows = await db.query<RequestRow>(
        `${SELECT} WHERE r.status = 'pending' AND r.expires_at >= $2::timestamptz
            AND lower(r.to_email) = (SELECT lower(email) FROM users WHERE id = $1) ORDER BY r.created_at`,
        [userId, now()],
      );
      return rows.map(view);
    },

    async outgoing(userId: string): Promise<RequestView[]> {
      const rows = await db.query<RequestRow>(
        `${SELECT} WHERE r.status = 'pending' AND r.expires_at >= $2::timestamptz AND r.from_user = $1 ORDER BY r.created_at`,
        [userId, now()],
      );
      return rows.map(view);
    },

    /** Only the person the request was sent to, signed in with that address, can accept it. */
    async accept(userId: string, requestId: string): Promise<{ otherUserId: string }> {
      return db.transaction(async (tx) => {
        const rows = await tx.query<{ from_user: string }>(
          `UPDATE collaborator_requests SET status = 'accepted'
            WHERE id = $1 AND status = 'pending' AND expires_at >= $3::timestamptz AND from_user <> $2
              AND lower(to_email) = (SELECT lower(email) FROM users WHERE id = $2)
            RETURNING from_user`,
          [requestId, userId, now()],
        );
        if (!rows[0]) throw notFound();
        const [a, b] = pair(userId, rows[0].from_user);
        await tx.query("INSERT INTO collaborators (user_a, user_b) VALUES ($1, $2) ON CONFLICT DO NOTHING", [a, b]);
        return { otherUserId: rows[0].from_user };
      });
    },

    async decline(userId: string, requestId: string): Promise<void> {
      const rows = await db.query(
        `UPDATE collaborator_requests SET status = 'declined'
          WHERE id = $1 AND status = 'pending' AND expires_at >= $3::timestamptz
            AND lower(to_email) = (SELECT lower(email) FROM users WHERE id = $2) RETURNING id`,
        [requestId, userId, now()],
      );
      if (!rows[0]) throw notFound();
    },

    async withdraw(userId: string, requestId: string): Promise<void> {
      const rows = await db.query(
        "UPDATE collaborator_requests SET status = 'withdrawn' WHERE id = $1 AND from_user = $2 AND status = 'pending' RETURNING id",
        [requestId, userId],
      );
      if (!rows[0]) throw notFound();
    },

    async list(userId: string): Promise<Collaborator[]> {
      const rows = await db.query<{ id: string; display_name: string; email: string; created_at: Date }>(
        `SELECT u.id, u.display_name, u.email, c.created_at FROM collaborators c
           JOIN users u ON u.id = CASE WHEN c.user_a = $1 THEN c.user_b ELSE c.user_a END
          WHERE c.user_a = $1 OR c.user_b = $1 ORDER BY c.created_at, u.id`,
        [userId],
      );
      return rows.map((r) => ({ userId: r.id, name: r.display_name || r.email, email: r.email, since: iso(r.created_at) }));
    },

    areCollaborators,

    /** Deletes the pair. Unsharing projects is a separate step the caller takes first. */
    async remove(userId: string, otherUserId: string): Promise<void> {
      const [a, b] = pair(userId, otherUserId);
      await db.query("DELETE FROM collaborators WHERE user_a = $1 AND user_b = $2", [a, b]);
    },
  };
}

export type CollaboratorsService = ReturnType<typeof createCollaboratorsService>;
