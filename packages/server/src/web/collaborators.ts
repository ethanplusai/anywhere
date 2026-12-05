import type { Context, Hono } from "hono";
import { html } from "hono/html";
import { recordEventForEmail } from "../auth/events.js";
import { getDisplayName } from "../auth/users.js";
import type { Deps } from "../deps.js";
import { accessEndedEmail, collaboratorAcceptedEmail, collaboratorRequestEmail, sharedWithYouEmail } from "../mail/templates.js";
import { AppError } from "../service/errors.js";
import { cleanName } from "../service/names.js";
import type { Project } from "../service/projects.js";
import type { ShareDraft } from "../service/share-drafts.js";
import { isPrivatePath, isStandardPage } from "../service/validate.js";
import { requireRecent } from "./account.js";
import { notify, personOf, rescuedLine, sendQuietly, tell } from "./notify.js";
import type { ViewHelpers } from "./pages.js";
import { dateLabel, flash, icon, type Flash, type Html } from "./render.js";
import { csrfOk, type WebEnv } from "./session.js";

/*
 * Collaborators and sharing in the browser (registered only when the server has sharing on).
 * Every POST checks the CSRF token. Anything that widens who can see something (accepting a
 * collaborator, sharing, approving a share draft, making a private note shared) also needs a
 * sign-in in the last ten minutes, on the page and on the post. Narrowing (declining, withdrawing,
 * unsharing, leaving, removing a collaborator, dismissing a draft) never does.
 *
 * Names other people chose are shown cleaned of hidden characters (and escaped by `html`), so a
 * name cannot make a confirmation read as something else. Notices name people and projects and
 * never carry page contents.
 */

type C = Context<WebEnv>;
type Status = 200 | 403 | 404 | 409 | 422 | 429;

/** Requests one account may send in an hour. */
const REQUESTS_PER_HOUR = 10;
const WEB = "web";

const FLASHES: Record<string, Flash> = {
  requested: { kind: "ok", text: "If that email can receive it, we sent a request." },
  accepted: { kind: "ok", text: "Accepted. You are collaborators now. Nothing is shared until one of you shares a project." },
  declined: { kind: "ok", text: "Request declined." },
  withdrawn: { kind: "ok", text: "Request withdrawn." },
  removed: { kind: "ok", text: "Removed. Nothing is shared between you any more." },
  shared: { kind: "ok", text: "Shared. They were told by email." },
  dismissed: { kind: "ok", text: "Draft dismissed. Nothing was shared." },
  unshared: { kind: "ok", text: "Stopped sharing. They were told by email." },
  left: { kind: "ok", text: "You left the project." },
};

const name = (s: string) => cleanName(s);
const projectName = (s: string) => cleanName(s, 200);
const str = (v: unknown): string => (typeof v === "string" ? v : Array.isArray(v) && typeof v[0] === "string" ? v[0] : "");
const list = (v: unknown): string[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]).filter((x): x is string => typeof x === "string");
const joinNames = (names: string[]) => names.join(", ");

/** "Sam (sam@example.com)", or just the email when the name is the email. */
function nameAndEmail(n: string, email: string): string {
  return n === email ? email : `${n} (${email})`;
}

/** The checkboxes "private:<slug>" carry: the pages the owner keeps to themself, per project. */
function keepPrivateFrom(form: Record<string, unknown>, slugs: string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const slug of slugs) {
    const paths = list(form[`private:${slug}`]);
    if (paths.length) out[slug] = paths;
  }
  return out;
}

export function registerCollaboratorRoutes(app: Hono<WebEnv>, deps: Deps, h: ViewHelpers): void {
  const { db, service, collaborators, shareDrafts, limiter } = deps;

  const expired = (c: C, back: string) =>
    h.view(
      c,
      "This form expired",
      html`<div><p class="code">403</p><h1>This form expired</h1><p>Reload the page and try again.</p><div class="actions"><a class="btn" href="${back}">Go back</a></div></div>`,
      403,
      "status",
    );
  const notFound = () => new AppError(404, "not_found", "That is not here. It may have expired, or been answered or removed.");

  /** Projects shared between the person and one other, each way. */
  async function sharedBetween(userId: string, otherId: string): Promise<{ mine: Project[]; theirs: Project[] }> {
    const projects = await service.listProjects(userId);
    const between = projects.filter((p) => p.sharing?.otherUserId === otherId);
    return { mine: between.filter((p) => p.sharing?.role === "owner"), theirs: between.filter((p) => p.sharing?.role === "member") };
  }

  // ---------- the Collaborators page ----------

  function namePage(c: C) {
    return h.view(
      c,
      "Collaborators",
      html`<div class="settings-body">
        <div class="head"><div><h1>Collaborators</h1><p>Collaborators are people you share projects with. First, your own name: the one they will see on your edits. You add the person you want to invite by email on the next page.</p></div></div>
        <form method="post" action="/account/name" class="card stack">
          ${h.csrfField(c)}
          <input type="hidden" name="next" value="/collaborators" />
          <div class="field">
            <label for="display-name">What should collaborators call you?</label>
            <input id="display-name" type="text" name="name" maxlength="60" autocomplete="name" required autofocus />
            <p class="hint">Type your own name, not theirs. They see it with your email, and so do their agents. You can change it on the account page.</p>
          </div>
          <div class="form-actions"><button type="submit">Continue</button></div>
        </form>
      </div>`,
    );
  }

  app.get("/collaborators", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const me = c.get("user")!;
    if (!(await getDisplayName(db, me.id))) return namePage(c);
    const [people, incoming, outgoing, drafts, projects] = await Promise.all([
      collaborators.list(me.id),
      collaborators.incoming(me.id),
      collaborators.outgoing(me.id),
      shareDrafts.listPending(me.id),
      service.listProjects(me.id),
    ]);
    const done = FLASHES[c.req.query("done") ?? ""];
    const projectLinks = (ps: Project[], end: "unshare" | "leave") =>
      ps.map(
        (p, i) =>
          html`${i ? ", " : ""}<a href="/projects/${p.slug}">${projectName(p.name)}</a> <a class="muted" href="/projects/${p.slug}/${end}">(${end === "unshare" ? "unshare" : "leave"})</a>`,
      );
    return h.view(
      c,
      "Collaborators",
      html`<div class="settings-body">
        ${flash(done)}
        <div class="head"><div><h1>Collaborators</h1><p>People you share projects with. Once you both agree, either of you can share your own projects with the other. Accepting shares nothing by itself.</p></div></div>

        ${incoming.length
          ? html`<section class="section">
              <h2>Requests for you</h2>
              <ul class="list">${incoming.map(
                (r) => html`<li><div class="item">
                  ${icon("info")}
                  <div class="item-main">
                    <div class="item-title">${name(r.fromName)}</div>
                    <div class="meta"><span>${r.fromEmail}</span><span>Expires ${dateLabel(r.expiresAt)}</span></div>
                  </div>
                  <div class="item-end">
                    <form method="post" action="/collaborators/requests/${r.id}/accept">${h.csrfField(c)}<button type="submit" class="btn-sm">Accept</button></form>
                    <form method="post" action="/collaborators/requests/${r.id}/decline">${h.csrfField(c)}<button type="submit" class="btn-sm secondary">Decline</button></form>
                  </div>
                </div></li>`,
              )}</ul>
            </section>`
          : ""}

        ${drafts.length
          ? html`<section class="section">
              <h2>Share drafts waiting for you</h2>
              <p class="muted">An agent suggested these. Nothing is shared until you approve one.</p>
              <ul class="list">${drafts.map(
                (d) => html`<li><div class="item">
                  ${icon("info")}
                  <div class="item-main">
                    <div class="item-title"><a href="/shares/${d.id}">Share ${d.projects.length === 1 ? projectName(d.projects[0]!.name) : `${d.projects.length} projects`} with ${name(d.collaboratorName)}</a></div>
                    <div class="meta"><span>Expires ${dateLabel(d.expiresAt)}</span></div>
                  </div>
                  <div class="item-end"><a class="btn btn-sm" href="/shares/${d.id}">Review</a></div>
                </div></li>`,
              )}</ul>
            </section>`
          : ""}

        <section class="section">
          <h2>Your collaborators</h2>
          ${people.length
            ? html`<ul class="list">${people.map((p) => {
                const between = projects.filter((x) => x.sharing?.otherUserId === p.userId);
                const mine = between.filter((x) => x.sharing?.role === "owner");
                const theirs = between.filter((x) => x.sharing?.role === "member");
                return html`<li><div class="item">
                  ${icon("key")}
                  <div class="item-main">
                    <div class="item-title">${name(p.name)}</div>
                    <div class="meta"><span>${p.email}</span><span>Since ${dateLabel(p.since)}</span></div>
                    <p class="small">You share: ${mine.length ? projectLinks(mine, "unshare") : html`<span class="muted">nothing yet</span>`}</p>
                    <p class="small">Shared with you: ${theirs.length ? projectLinks(theirs, "leave") : html`<span class="muted">nothing yet</span>`}</p>
                  </div>
                  <div class="item-end">
                    <a class="btn btn-sm" href="/share?with=${p.userId}">Share projects…</a>
                    <a class="btn btn-sm danger" href="/collaborators/${p.userId}/remove">Remove…</a>
                  </div>
                </div></li>`;
              })}</ul>`
            : html`<p class="muted">No collaborators yet.</p>`}
        </section>

        <section class="section">
          <h2>Add a collaborator</h2>
          <form method="post" action="/collaborators/request" class="card stack">
            ${h.csrfField(c)}
            <div class="field">
              <label for="collab-email">Their email</label>
              <input id="collab-email" type="email" name="email" maxlength="320" autocomplete="off" required />
              <p class="hint">They get an email with your name and email. It works only for an account with that address, and expires in 14 days.</p>
            </div>
            <div class="form-actions"><button type="submit">Send request</button></div>
          </form>
        </section>

        ${outgoing.length
          ? html`<section class="section">
              <h2>Requests you sent</h2>
              <ul class="list">${outgoing.map(
                (r) => html`<li><div class="item">
                  ${icon("info")}
                  <div class="item-main">
                    <div class="item-title">${r.toEmail}</div>
                    <div class="meta"><span>Expires ${dateLabel(r.expiresAt)}</span></div>
                  </div>
                  <div class="item-end">
                    <form method="post" action="/collaborators/requests/${r.id}/withdraw">${h.csrfField(c)}<button type="submit" class="btn-sm secondary">Withdraw</button></form>
                  </div>
                </div></li>`,
              )}</ul>
            </section>`
          : ""}
      </div>`,
    );
  });

  // ---------- requests ----------

  app.post("/collaborators/request", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf)) return expired(c, "/collaborators");
    const me = c.get("user")!;
    if ((await limiter.hit(`collab-request:${me.id}`, { limit: REQUESTS_PER_HOUR, windowS: 3600 })) !== null) {
      return h.view(
        c,
        "Too many requests",
        html`<div class="settings-body">${flash({ kind: "error", text: `You can send ${REQUESTS_PER_HOUR} requests an hour. Wait a while and try again.` })}<div class="actions"><a class="btn" href="/collaborators">Back to collaborators</a></div></div>`,
        429,
      );
    }
    let sent: { toEmail: string; existingUserId: string | null };
    try {
      sent = await collaborators.request(me.id, str(form.email));
    } catch (err) {
      if (err instanceof AppError && err.status === 422) {
        return h.view(
          c,
          "Add a collaborator",
          html`<div class="settings-body">${flash({ kind: "error", text: err.message })}<div class="actions"><a class="btn" href="/collaborators">Back to collaborators</a></div></div>`,
          422,
        );
      }
      throw err;
    }
    // Already collaborators: nothing to send. Otherwise the email differs by whether they have an
    // account; this response does not, and both paths look the address up and send one email.
    const already = sent.existingUserId ? await collaborators.areCollaborators(me.id, sent.existingUserId) : false;
    if (!already) {
      const from = (await personOf(deps, me.id))!;
      await sendQuietly(deps, collaboratorRequestEmail(deps.brand, sent.toEmail, from.name, from.email, sent.existingUserId !== null));
      // On their security page too, when the address has an account. The same statement runs either
      // way, so this adds nothing that tells the two apart.
      await recordEventForEmail(db, sent.toEmail, "collaborator_requested", `${from.name} (${from.email}) asked to be your collaborator`);
    }
    return c.redirect("/collaborators?done=requested", 302);
  });

  app.post("/collaborators/requests/:id/accept", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf)) return expired(c, "/collaborators");
    const stale = requireRecent(c, deps, "/collaborators");
    if (stale) return stale;
    const me = c.get("user")!;
    const { otherUserId } = await collaborators.accept(me.id, c.req.param("id"));
    const [mine, other] = [await personOf(deps, me.id), await personOf(deps, otherUserId)];
    if (mine && other) {
      await notify(deps, c, me, "collaborator_added", `Became collaborators with ${other.name}`);
      await tell(deps, other.id, "collaborator_added", `${mine.name} accepted your request`, collaboratorAcceptedEmail(deps.brand, other.email, mine.name));
    }
    return c.redirect("/collaborators?done=accepted", 302);
  });

  app.post("/collaborators/requests/:id/decline", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf)) return expired(c, "/collaborators");
    await collaborators.decline(c.get("user")!.id, c.req.param("id"));
    return c.redirect("/collaborators?done=declined", 302);
  });

  app.post("/collaborators/requests/:id/withdraw", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf)) return expired(c, "/collaborators");
    await collaborators.withdraw(c.get("user")!.id, c.req.param("id"));
    return c.redirect("/collaborators?done=withdrawn", 302);
  });

  // ---------- removing a collaborator ----------

  /** The other person, when they are the viewer's collaborator; otherwise not found. */
  async function collaborator(c: C, otherId: string) {
    const me = c.get("user")!;
    if (otherId === me.id || !(await collaborators.areCollaborators(me.id, otherId))) throw notFound();
    const other = await personOf(deps, otherId);
    if (!other) throw notFound();
    return other;
  }

  app.get("/collaborators/:userId/remove", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const other = await collaborator(c, c.req.param("userId"));
    const { mine, theirs } = await sharedBetween(c.get("user")!.id, other.id);
    const items = [...mine.map((p) => ({ p, how: `yours, shared with ${other.name}` })), ...theirs.map((p) => ({ p, how: `${other.name}'s, shared with you` }))];
    return h.view(
      c,
      `Remove ${other.name}`,
      html`<div class="settings-body">
        <div class="crumbs"><a href="/collaborators">Collaborators</a> /</div>
        <div class="head"><div><h1>Remove ${other.name}?</h1><p>${nameAndEmail(other.name, other.email)} stops being your collaborator.${items.length ? " These stop being shared at once, both ways:" : " Nothing is shared between you now."}</p></div></div>
        ${items.length ? html`<ul class="card stack">${items.map(({ p, how }) => html`<li><strong>${projectName(p.name)}</strong> <span class="muted">(${how})</span></li>`)}</ul>` : ""}
        ${items.length ? html`<p class="muted">Private notes on a project that stops being shared move to a project of their owner's own. Pages people wrote stay where they are.</p>` : ""}
        <form method="post" action="/collaborators/${other.id}/remove" class="card danger-zone">
          ${h.csrfField(c)}
          <div class="form-actions"><button type="submit" class="btn-solid-danger">Remove ${other.name}</button><a class="btn btn-ghost" href="/collaborators">Cancel</a></div>
        </form>
      </div>`,
    );
  });

  app.post("/collaborators/:userId/remove", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf)) return expired(c, "/collaborators");
    const me = c.get("user")!;
    const other = await collaborator(c, c.req.param("userId"));
    const mine = (await personOf(deps, me.id))!;
    // One transaction: the pair goes and every share between them ends, so none can slip in between.
    const ended = await service.endCollaboration(me.id, other.id);
    const names = ended.map((e) => projectName(e.name));
    const lines = [`${mine.name} removed you as a collaborator.`];
    if (names.length) lines.push(`These are no longer shared between you: ${joinNames(names)}.`);
    for (const e of ended) if (e.memberId === other.id) lines.push(...(await rescuedLine(deps, other.id, e.rescued)));
    await notify(deps, c, me, "collaborator_removed", `Removed ${other.name} as a collaborator`);
    await tell(deps, other.id, "collaborator_removed", `${mine.name} removed you as a collaborator`, accessEndedEmail(deps.brand, other.email, `${mine.name} removed you as a collaborator`, lines));
    return c.redirect("/collaborators?done=removed", 302);
  });

  // ---------- the Share screen ----------

  interface ScreenOptions {
    /** A share draft being reviewed: its projects and person are fixed. */
    draft?: ShareDraft;
    withId?: string;
    selected?: string[];
    keep?: Record<string, string[]>;
    error?: string;
    status?: Status;
  }

  async function shareScreen(c: C, opts: ScreenOptions) {
    const me = c.get("user")!;
    const draft = opts.draft;
    const people = await collaborators.list(me.id);
    if (!draft && !people.length) {
      return h.view(
        c,
        "Share",
        html`<div class="settings-body">
          <div class="head"><div><h1>Share projects</h1></div></div>
          ${flash(opts.error ? { kind: "error", text: opts.error } : null)}
          <div class="card"><p>You have no collaborators yet. Projects can be shared only with a collaborator. Add one on the <a href="/collaborators">Collaborators page</a> first.</p></div>
        </div>`,
        opts.status ?? 200,
      );
    }
    const withId = draft ? draft.collaboratorId : (opts.withId ?? (people.length === 1 ? people[0]!.userId : ""));
    const chosen = withId ? await personOf(deps, withId) : null;
    const selected = new Set(opts.selected ?? []);
    if (!draft && (!chosen || !people.some((p) => p.userId === withId))) {
      // Several collaborators and none picked yet: who first.
      const carry = (p: string) => `/share?with=${p}${selected.size ? `&projects=${encodeURIComponent([...selected].join(","))}` : ""}`;
      return h.view(
        c,
        "Share",
        html`<div class="settings-body">
          <div class="head"><div><h1>Share projects</h1><p>Who do you want to share with?</p></div></div>
          ${flash(opts.error ? { kind: "error", text: opts.error } : null)}
          <ul class="list">${people.map(
            (p) => html`<li><div class="item"><div class="item-main"><div class="item-title"><a href="${carry(p.userId)}">${name(p.name)}</a></div><div class="meta"><span>${p.email}</span></div></div></div></li>`,
          )}</ul>
        </div>`,
        opts.status ?? 200,
      );
    }
    const other = chosen ?? { id: withId, name: name(draft!.collaboratorName), email: "" };

    // The projects on the screen: a draft's own, or every project the person owns.
    const owned = (await service.listProjects(me.id)).filter((p) => !p.sharing || p.sharing.role === "owner");
    const rows = draft ? owned.filter((p) => draft.projects.some((d) => d.slug === p.slug)) : owned;
    const keep = opts.keep ?? {};
    const candidates = await Promise.all(
      rows.map(async (p) => {
        const busy = p.sharing && p.sharing.otherUserId !== other.id ? `Shared with ${name(p.sharing.otherName)}` : p.sharing ? `Already shared with ${other.name}` : "";
        const pages = busy ? [] : (await service.getProject(me.id, p.slug)).pages.filter((x) => !x.private && !isPrivatePath(x.path) && !isStandardPage(x.path)).map((x) => x.path);
        return { p, busy, pages };
      }),
    );
    const action = draft ? `/shares/${draft.id}/approve` : "/share";
    const warning = html`<div class="notice flash" role="status">${icon("info")}<div>
      <p><strong>Share with ${nameAndEmail(other.name, other.email)}?</strong></p>
      <p>Everything in these projects, all pages and their history, becomes visible to ${other.name} and every agent they connect. They can write, delete and restore pages.</p>
      <p>Pages you keep private become your private notes first, with their history. Only you see them. Nothing is shared until you press the button.</p>
    </div></div>`;
    const projectRow = ({ p, busy, pages }: (typeof candidates)[number]) => {
      const on = draft ? true : selected.has(p.slug);
      const picks = keep[p.slug] ?? [];
      return html`<li class="card stack">
        ${draft
          ? html`<input type="hidden" name="projects" value="${p.slug}" /><strong>${projectName(p.name)}</strong>`
          : html`<label><input type="checkbox" name="projects" value="${p.slug}"${on && !busy ? " checked" : ""}${busy ? " disabled" : ""} /> <strong>${projectName(p.name)}</strong></label>`}
        ${busy ? html`<p class="small muted">${busy}</p>` : ""}
        ${pages.length
          ? html`<details${picks.length ? " open" : ""}>
              <summary class="small">Keep some pages private</summary>
              <div class="stack">${pages.map(
                (path) => html`<label class="small"><input type="checkbox" name="private:${p.slug}" value="${path}"${picks.includes(path) ? " checked" : ""} /> <span class="mono">${path}</span></label>`,
              )}</div>
              <p class="hint">Standard pages stay shared. Empty one first if it holds anything private.</p>
            </details>`
          : ""}
      </li>`;
    };
    return h.view(
      c,
      `Share with ${other.name}`,
      html`<div class="settings-body">
        <div class="crumbs"><a href="/collaborators">Collaborators</a> /</div>
        <div class="head"><div><h1>${draft ? "Review a share draft" : "Share projects"}</h1>
          ${draft ? html`<p>An agent drafted this${draft.actor ? html` (${actorLabel(draft.actor)})` : ""}. Nothing is shared until you approve it. It expires ${dateLabel(draft.expiresAt)}.</p>` : html`<p>Choose the projects to share with ${other.name}.</p>`}
        </div></div>
        ${flash(opts.error ? { kind: "error", text: opts.error } : null)}
        ${warning}
        <form method="post" action="${action}" class="stack">
          ${h.csrfField(c)}
          ${draft ? "" : html`<input type="hidden" name="with" value="${other.id}" />`}
          <ul class="stack" style="list-style:none;padding:0">${candidates.map(projectRow)}</ul>
          ${!draft && !candidates.length ? html`<p class="muted">You have no projects of your own to share.</p>` : ""}
          <div class="form-actions"><button type="submit">Share with ${other.name}</button><a class="btn btn-ghost" href="/collaborators">Cancel</a></div>
        </form>
        ${draft
          ? html`<form method="post" action="/shares/${draft.id}/dismiss" class="form-actions">${h.csrfField(c)}<button type="submit" class="btn-sm secondary">Dismiss this draft</button></form>`
          : ""}
      </div>`,
      opts.status ?? 200,
    );
  }

  /** Statuses a refused share is shown with; anything else is a server error. */
  const shownStatus = (err: AppError): Status | null => ([403, 404, 409, 422] as const).find((s) => s === err.status) ?? null;

  /**
   * After a share: the sharer's own event, and an event and email for the other person. `projects`
   * are the ones newly shared; when there are none, nothing changed and nobody is told.
   */
  async function announceShare(c: C, otherId: string, projects: Project[]) {
    if (!projects.length) return;
    const me = c.get("user")!;
    const [mine, other] = [await personOf(deps, me.id), await personOf(deps, otherId)];
    if (!mine || !other) return;
    const names = projects.map((p) => projectName(p.name));
    await notify(deps, c, me, "project_shared", `Shared ${joinNames(names)} with ${other.name}`);
    await tell(deps, other.id, "project_shared", `${mine.name} shared ${joinNames(names)} with you`, sharedWithYouEmail(deps.brand, other.email, mine.name, names));
  }

  app.get("/share", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const url = new URL(c.req.url);
    const stale = requireRecent(c, deps, url.pathname + url.search);
    if (stale) return stale;
    const me = c.get("user")!;
    const selected = (c.req.query("projects") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const group = c.req.query("group");
    if (group !== undefined) {
      // A one-time selection: the group's projects now, never a standing rule.
      for (const p of await service.listProjects(me.id)) if (p.group === group && (!p.sharing || p.sharing.role === "owner")) selected.push(p.slug);
    }
    const withId = c.req.query("with");
    return shareScreen(c, { selected, ...(withId ? { withId } : {}) });
  });

  app.post("/share", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const form = await c.req.parseBody({ all: true });
    const withId = str(form.with);
    const slugs = [...new Set(list(form.projects))];
    const back = `/share?with=${encodeURIComponent(withId)}&projects=${encodeURIComponent(slugs.join(","))}`;
    if (!csrfOk(c, str(form._csrf))) return expired(c, back);
    const stale = requireRecent(c, deps, back);
    if (stale) return stale;
    const keep = keepPrivateFrom(form, slugs);
    const again = (error: string, status: Status) => shareScreen(c, { withId, selected: slugs, keep, error, status });
    if (!slugs.length) return again("Choose at least one project to share.", 422);
    let projects: Project[];
    try {
      projects = await service.shareProjects(c.get("user")!.id, slugs, withId, { keepPrivate: keep });
    } catch (err) {
      const status = err instanceof AppError ? shownStatus(err) : null;
      if (status) return again(`${(err as AppError).message} Nothing was shared.`, status);
      throw err;
    }
    await announceShare(c, withId, projects);
    return c.redirect("/collaborators?done=shared", 302);
  });

  // ---------- share drafts ----------

  /** Problems with a draft that approving it would refuse, shown before the person tries. */
  async function draftProblem(c: C, draft: ShareDraft): Promise<string | undefined> {
    if (draft.dropped) return "A project in this draft was deleted since it was drafted, so it cannot be approved. Nothing was shared. Dismiss it and ask again.";
    if (!(await collaborators.areCollaborators(c.get("user")!.id, draft.collaboratorId))) {
      return `You can share projects only with your collaborators, and ${name(draft.collaboratorName)} is not one any more. Nothing was shared.`;
    }
    return undefined;
  }

  app.get("/shares/:id", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const id = c.req.param("id");
    const stale = requireRecent(c, deps, `/shares/${encodeURIComponent(id)}`);
    if (stale) return stale;
    const draft = await shareDrafts.get(c.get("user")!.id, id);
    const problem = await draftProblem(c, draft);
    return shareScreen(c, { draft, ...(problem ? { error: problem } : {}) });
  });

  app.post("/shares/:id/approve", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const id = c.req.param("id");
    const form = await c.req.parseBody({ all: true });
    if (!csrfOk(c, str(form._csrf))) return expired(c, `/shares/${encodeURIComponent(id)}`);
    const stale = requireRecent(c, deps, `/shares/${encodeURIComponent(id)}`);
    if (stale) return stale;
    const me = c.get("user")!;
    const draft = await shareDrafts.get(me.id, id);
    // The draft decides what is shared; any projects field in the form is ignored.
    const slugs = draft.projects.map((p) => p.slug);
    const keep = keepPrivateFrom(form, slugs);
    const again = (error: string, status: Status) => shareScreen(c, { draft, keep, error, status });
    if (draft.dropped) return again((await draftProblem(c, draft))!, 409);
    let projects: Project[];
    try {
      // shareProjects checks again, inside its transaction, that they are still collaborators and
      // that each project is still the owner's and not shared with someone else. All or nothing:
      // on any refusal nothing is shared, no page moves, and the draft stays waiting.
      projects = await service.shareProjects(me.id, slugs, draft.collaboratorId, { keepPrivate: keep });
    } catch (err) {
      const status = err instanceof AppError ? shownStatus(err) : null;
      if (status) return again(`${(err as AppError).message} Nothing was shared.`, status);
      throw err;
    }
    await shareDrafts.markApproved(me.id, id).catch((err: unknown) => {
      // Approved twice at once: the projects are shared either way.
      if (!(err instanceof AppError && err.code === "not_found")) throw err;
    });
    await announceShare(c, draft.collaboratorId, projects);
    return c.redirect("/collaborators?done=shared", 302);
  });

  app.post("/shares/:id/dismiss", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf)) return expired(c, "/collaborators");
    await shareDrafts.dismiss(c.get("user")!.id, c.req.param("id"));
    return c.redirect("/collaborators?done=dismissed", 302);
  });

  // ---------- unsharing and leaving ----------

  /** The project as the viewer sees it, when they hold the given role on a shared project; otherwise not found. */
  async function sharedAs(c: C, slug: string, role: "owner" | "member"): Promise<Project & { sharing: NonNullable<Project["sharing"]> }> {
    const p = await service.viewProject(c.get("user")!.id, slug);
    if (!p.sharing || p.sharing.role !== role) throw notFound();
    return p as Project & { sharing: NonNullable<Project["sharing"]> };
  }

  function confirmPage(c: C, title: string, lead: Html | string, action: string, button: string, back: string) {
    return h.view(
      c,
      title,
      html`<div class="settings-body">
        <div class="crumbs"><a href="${back}">Back</a> /</div>
        <div class="head"><div><h1>${title}</h1><p>${lead}</p></div></div>
        <form method="post" action="${action}" class="card">
          ${h.csrfField(c)}
          <div class="form-actions"><button type="submit" class="btn-solid-danger">${button}</button><a class="btn btn-ghost" href="${back}">Cancel</a></div>
        </form>
      </div>`,
    );
  }

  app.get("/projects/:slug/unshare", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const p = await sharedAs(c, c.req.param("slug"), "owner");
    const other = name(p.sharing.otherName);
    return confirmPage(
      c,
      `Stop sharing ${projectName(p.name)}?`,
      `${other} and every agent they connect lose access at once. Their private notes on it move to a project of their own, and they are told.`,
      `/projects/${p.slug}/unshare`,
      "Stop sharing",
      `/projects/${p.slug}`,
    );
  });

  app.post("/projects/:slug/unshare", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const slug = c.req.param("slug");
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf)) return expired(c, `/projects/${slug}`);
    const me = c.get("user")!;
    const p = await sharedAs(c, slug, "owner");
    const { memberId, rescued } = await service.unshare(me.id, p.slug);
    const [mine, member] = [await personOf(deps, me.id), await personOf(deps, memberId)];
    if (mine && member) {
      const pn = projectName(p.name);
      await notify(deps, c, me, "project_unshared", `Stopped sharing ${pn} with ${member.name}`);
      const subject = `${mine.name} stopped sharing ${pn} with you`;
      await tell(deps, member.id, "project_unshared", subject, accessEndedEmail(deps.brand, member.email, subject, [`You and your agents no longer have access to ${pn}.`, ...(await rescuedLine(deps, member.id, rescued))]));
    }
    return c.redirect("/collaborators?done=unshared", 302);
  });

  app.get("/projects/:slug/leave", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const p = await sharedAs(c, c.req.param("slug"), "member");
    const owner = name(p.sharing.otherName);
    return confirmPage(
      c,
      `Leave ${projectName(p.name)}?`,
      `You and every agent you connect lose access at once. Your private notes on it move to a project of your own. ${owner} is told.`,
      `/projects/${p.slug}/leave`,
      "Leave project",
      `/projects/${p.slug}`,
    );
  });

  app.post("/projects/:slug/leave", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const slug = c.req.param("slug");
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf)) return expired(c, `/projects/${slug}`);
    const me = c.get("user")!;
    const p = await sharedAs(c, slug, "member");
    const { ownerId, rescued } = await service.leave(me.id, p.slug);
    const [mine, owner] = [await personOf(deps, me.id), await personOf(deps, ownerId)];
    if (mine && owner) {
      const pn = projectName(p.name);
      await notify(deps, c, me, "project_unshared", `Left ${pn}, shared by ${owner.name}`);
      const subject = `${mine.name} left ${pn}`;
      await tell(deps, owner.id, "project_unshared", subject, accessEndedEmail(deps.brand, owner.email, subject, [`${mine.name} and their agents no longer have access to ${pn}. Their changes to it stay.`]));
    }
    const notes = await rescuedLine(deps, me.id, rescued);
    if (notes.length) {
      return h.view(c, "You left", html`<div class="settings-body">${flash({ kind: "ok", text: `You left ${projectName(p.name)}. ${notes[0]}` })}<div class="actions"><a class="btn" href="/projects/${rescued}">Open your notes</a></div></div>`);
    }
    return c.redirect("/collaborators?done=left", 302);
  });

  // ---------- making a private note shared ----------

  /** The private note path from /projects/:slug/pages/me/<path>/make-shared. */
  function notePath(c: C): string {
    const m = /^\/projects\/[^/]+\/pages\/(me\/.+)\/make-shared$/.exec(c.req.path);
    if (!m?.[1]) throw notFound();
    try {
      return decodeURIComponent(m[1]);
    } catch {
      throw notFound();
    }
  }

  async function makeSharedPage(c: C, slug: string, path: string, error?: string, status: Status = 200) {
    const me = c.get("user")!;
    const p = await service.viewProject(me.id, slug);
    await service.getPage(me.id, slug, path);
    const target = path.slice(3);
    const who = p.sharing ? html`${name(p.sharing.otherName)} and every agent they connect will see it, and can change it.` : html`It becomes a shared page. If you share this project later, the person you share it with will see it.`;
    return h.view(
      c,
      "Make shared",
      html`<div class="settings-body">
        <div class="crumbs"><a href="/projects/${p.slug}/pages/${path}">${path}</a> /</div>
        <div class="head"><div><h1>Make this note shared?</h1><p>Your private note <span class="mono">${path}</span> becomes the shared page <span class="mono">${target}</span>. ${who} Its private history stays behind.</p></div></div>
        ${flash(error ? { kind: "error", text: error } : null)}
        <form method="post" action="/projects/${p.slug}/pages/${path}/make-shared" class="card">
          ${h.csrfField(c)}
          <div class="form-actions"><button type="submit">Make shared</button><a class="btn btn-ghost" href="/projects/${p.slug}/pages/${path}">Cancel</a></div>
        </form>
      </div>`,
      status,
    );
  }

  app.get("/projects/:slug/pages/me/*", async (c, next) => {
    if (!c.req.path.endsWith("/make-shared")) return next();
    const gate = h.requireUser(c);
    if (gate) return gate;
    const stale = requireRecent(c, deps, c.req.path);
    if (stale) return stale;
    return makeSharedPage(c, c.req.param("slug"), notePath(c));
  });

  app.post("/projects/:slug/pages/me/*", async (c, next) => {
    if (!c.req.path.endsWith("/make-shared")) return next();
    const gate = h.requireUser(c);
    if (gate) return gate;
    const slug = c.req.param("slug");
    const path = notePath(c);
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf)) return expired(c, `/projects/${slug}/pages/${path}`);
    const stale = requireRecent(c, deps, c.req.path);
    if (stale) return stale;
    let moved;
    try {
      moved = await service.movePrivateToShared(c.get("user")!.id, slug, path, WEB);
    } catch (err) {
      if (err instanceof AppError && err.code === "exists") return makeSharedPage(c, slug, path, err.message, 409);
      throw err;
    }
    const p = await service.viewProject(c.get("user")!.id, slug);
    return c.redirect(`/projects/${p.slug}/pages/${moved.path}`, 302);
  });
}

/** An agent name from a draft's actor ("app:Claude" → Claude), cleaned. */
function actorLabel(actor: string): string {
  return cleanName(actor.replace(/^(app|token):/, ""));
}
