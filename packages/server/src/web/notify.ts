import type { Context } from "hono";
import { coarseIp, describeAgent, recordEvent, type EventKind, type RequestPlace } from "../auth/events.js";
import type { User } from "../auth/users.js";
import type { Deps } from "../deps.js";
import { clientIp } from "../http.js";
import type { Mail } from "../mail/mailer.js";
import { accessEndedEmail, securityEmail } from "../mail/templates.js";
import { cleanName } from "../service/names.js";
import type { LeftProject, RescuedMember } from "../service/projects.js";

/** The browser and network a request came from, coarse enough to show the owner and no more. */
export function placeOf(c: Context, deps: Deps): RequestPlace {
  return { device: describeAgent(c.req.header("user-agent")), ip: coarseIp(clientIp(c, deps.config)) };
}

/** Sends an email without letting a provider failure undo or block what the person just did. */
export async function sendQuietly(deps: Deps, mail: Mail): Promise<boolean> {
  try {
    await deps.mailer.send(mail);
    return true;
  } catch (err) {
    console.error(`mail: could not send "${mail.tag}":`, (err as Error).message);
    return false;
  }
}

/** Which events are also emailed, and what the email says. */
const EMAILED: Partial<Record<EventKind, (detail: string, product: string) => { subject: string; heading: string; lines: string[] }>> = {
  signin: (d, n) => ({ subject: `New sign-in to ${n}`, heading: "New sign-in to your account", lines: [`Your account was signed in to${d ? ` with ${d}` : ""}.`] }),
  app_connected: (d, n) => ({
    subject: `${d || "An app"} was connected to ${n}`,
    heading: `${d || "An app"} can now use your account`,
    lines: [`${d || "An app"} was approved and can read, create, change and delete pages in all your projects.`],
  }),
  token_created: (d, n) => ({ subject: `New ${n} token: ${d}`, heading: "A personal access token was created", lines: [`A token named “${d}” was created. Anything that has it can read and write your projects.`] }),
  passkey_added: (d, n) => ({ subject: `Passkey added to ${n}`, heading: "A passkey was added", lines: [`A passkey (“${d}”) can now sign in to your account.`] }),
  passkey_removed: (d, n) => ({ subject: `Passkey removed from ${n}`, heading: "A passkey was removed", lines: [`The passkey “${d}” can no longer sign in to your account.`] }),
  github_linked: (d, n) => ({ subject: `GitHub linked to ${n}`, heading: "GitHub was linked", lines: [`The GitHub account ${d} can now sign in to your account.`] }),
  github_unlinked: (_d, n) => ({ subject: `GitHub unlinked from ${n}`, heading: "GitHub was unlinked", lines: ["GitHub can no longer sign in to your account."] }),
  skill_published: (d, n) => ({
    subject: `A skill was published to ${n}`,
    heading: "A skill was published",
    lines: [`“${d}” is now available to every agent you connect.`, "If this wasn't you, sign out everywhere and remove the skill."],
  }),
  email_changed: (d, n) => ({ subject: `Your ${n} email was changed`, heading: "Your email was changed", lines: [`Your account now uses ${d}. Sign-in codes and notices go there from now on.`] }),
};

/**
 * Records what happened on the account and, for the changes that matter, emails the owner with
 * where it came from. `to` overrides the address (an email change notifies the old one).
 */
export async function notify(deps: Deps, c: Context, user: User, kind: EventKind, detail = "", opts: { email?: boolean; to?: string } = {}): Promise<void> {
  const place = placeOf(c, deps);
  await recordEvent(deps.db, user.id, kind, detail, place);
  const template = EMAILED[kind];
  if (!template || opts.email === false || deps.local) return;
  const t = template(detail, deps.brand.productName);
  await sendQuietly(deps, securityEmail(deps.brand, opts.to ?? user.email, t.subject, t.heading, t.lines, { when: new Date(), ...place }, `notice-${kind}`));
}

/**
 * Tells someone other than the person acting: a security event on their account and, when given, an
 * email. No browser or network is recorded: those are the actor's, not theirs to see.
 */
export async function tell(deps: Deps, userId: string, kind: EventKind, detail: string, mail?: Mail): Promise<void> {
  await recordEvent(deps.db, userId, kind, detail, { device: "", ip: "" });
  if (mail && !deps.local) await sendQuietly(deps, mail);
}

/** A person's name and email for a notice, the name cleaned of hidden characters. */
export async function personOf(deps: Deps, userId: string): Promise<{ id: string; name: string; email: string } | null> {
  const rows = await deps.db.query<{ display_name: string; email: string }>("SELECT display_name, email FROM users WHERE id = $1", [userId]);
  const r = rows[0];
  return r ? { id: userId, name: cleanName(r.display_name || r.email), email: r.email } : null;
}

/** "Your private notes from it are now in your project “X (my notes)”.", or nothing when none were saved. */
export async function rescuedLine(deps: Deps, userId: string, slug: string | null): Promise<string[]> {
  if (!slug) return [];
  const rows = await deps.db.query<{ name: string }>("SELECT name FROM projects WHERE user_id = $1 AND slug = $2", [userId, slug]);
  const name = cleanName(rows[0]?.name ?? slug, 200);
  return [`Your private notes from it are now in a project of your own, “${name}”.`];
}

/**
 * Tells each member of a deleted shared project (or of every shared project of a deleted account)
 * that their access ended, naming the project and where their private notes went. Never contents.
 */
export async function tellMembersDeleted(deps: Deps, ownerName: string, members: RescuedMember[], how: "project" | "account"): Promise<void> {
  const owner = cleanName(ownerName);
  for (const m of members) {
    const who = await personOf(deps, m.memberId);
    if (!who) continue;
    const project = cleanName(m.projectName, 200);
    const subject = how === "project" ? `${owner} deleted ${project}` : `${project} is gone: ${owner} deleted their account`;
    const first = how === "project" ? `${owner} deleted ${project}, which they had shared with you. You no longer have access to it.` : `${owner} deleted their account, and with it ${project}, which they had shared with you.`;
    await tell(
      deps,
      m.memberId,
      "project_unshared",
      subject,
      accessEndedEmail(deps.brand, who.email, subject, [first, ...(await rescuedLine(deps, m.memberId, m.rescued))], { deleted: true }),
    );
  }
}

/**
 * Tells the owner of each project a person was a member of that they left by deleting their
 * account: the same notice as an ordinary leave. `memberName` is read before the account goes.
 */
export async function tellOwnersLeft(deps: Deps, memberName: string, left: LeftProject[]): Promise<void> {
  const member = cleanName(memberName);
  for (const l of left) {
    const owner = await personOf(deps, l.ownerId);
    if (!owner) continue;
    const project = cleanName(l.projectName, 200);
    const subject = `${member} left ${project}`;
    const line = `${member} deleted their account, so they and their agents no longer have access to ${project}. Their changes to it stay.`;
    await tell(deps, owner.id, "project_unshared", subject, accessEndedEmail(deps.brand, owner.email, subject, [line]));
  }
}
