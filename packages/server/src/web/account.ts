import type { Context, Hono } from "hono";
import { html, raw } from "hono/html";
import { deleteUserSessions, isRecent } from "../auth/sessions.js";
import { deleteUser, getDisplayName, nameOrEmail, setDisplayName } from "../auth/users.js";
import { unlimited } from "../config.js";
import type { Deps } from "../deps.js";
import { listGrants, revokeAllGrants, revokeGrant } from "../oauth/grants.js";
import { deletedEmail, problemReport } from "../mail/templates.js";
import { AppError } from "../service/errors.js";
import { cleanName } from "../service/names.js";
import { notify, sendQuietly, tellMembersDeleted, tellOwnersLeft } from "./notify.js";
import { meterClass, usageBanner } from "./limits.js";
import { ago, appBadge, bytes, dateLabel, flash, icon, mark, type Flash, type Html } from "./render.js";
import { clearSessionCookie, csrfOk, safeNext, type WebEnv } from "./session.js";

type C = Context<WebEnv>;
type Status = 200 | 400 | 403 | 404 | 409 | 422 | 429;
type Kind = "app" | "flush" | "auth" | "status";
type View = (c: C, title: string, body: Html, status?: Status, kind?: Kind) => Response | Promise<Response>;

interface Helpers {
  view: View;
  csrfField: (c: C) => Html;
  requireUser: (c: C) => Response | null;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** Drops characters a person cannot see, so a report stays a plain message. */
function visible(s: string): string {
  let out = "";
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 9 || code === 10 || code === 13 || code >= 32) out += ch;
  }
  return out;
}

/** Where a connected app sends people back to. */
function appTarget(redirectUris: string[]): string {
  const first = redirectUris[0];
  if (!first) return "unknown";
  try {
    const u = new URL(first);
    return u.host ? u.host : first.slice(0, 80);
  } catch {
    return first.slice(0, 80);
  }
}

const SECTIONS = [
  ["/account", "Account"],
  ["/account/security", "Security"],
  ["/account/apps", "Connected apps"],
  ["/tokens", "Tokens"],
] as const;

/** A settings page: the section list on the left, the page on the right. */
export function settingsPage(c: C, view: View, here: string, title: string, body: Html, status: Status = 200) {
  return view(
    c,
    title,
    html`<div class="settings">
      <nav class="settings-nav" aria-label="Settings">
        ${SECTIONS.map(([href, label]) => html`<a href="${href}"${href === here ? raw(' aria-current="page"') : ""}>${label}</a>`)}
      </nav>
      <div class="settings-body"><h1>${title}</h1>${body}</div>
    </div>`,
    status,
  );
}

/**
 * Sends the person to confirm it is them (a passkey or an email code) unless this browser did so in
 * the last ten minutes. Destructive and account-changing actions call it on both the page and the
 * form post. Local mode has no account to confirm: the unlocked browser is the owner.
 */
export function requireRecent(c: C, deps: Deps, back: string): Response | null {
  if (deps.local || isRecent(c.get("session"))) return null;
  return c.redirect(`/account/confirm?next=${encodeURIComponent(back)}`, 302);
}

/**
 * Account pages (audit A3, D5): usage, connected apps with revoke, sign out everywhere, delete
 * project and delete account. Every form carries the CSRF token; destructive ones also need the
 * person to have confirmed it is them in the last ten minutes (see requireRecent).
 */
export function registerAccountRoutes(app: Hono<WebEnv>, deps: Deps, h: Helpers): void {
  const { db, config, service } = deps;

  const expired = (c: C, back: string) =>
    h.view(
      c,
      "This form expired",
      html`<div><p class="code">403</p><h1>This form expired</h1><p>Reload the page and try again.</p><div class="actions"><a class="btn" href="${back}">Go back</a></div></div>`,
      403,
      "status",
    );

  const DONE: Record<string, Flash> = {
    disconnected: { kind: "ok", text: "App disconnected. It has to be approved again to use your account." },
    "disconnected-all": { kind: "ok", text: "Every app was disconnected." },
  };

  async function accountPage(c: C, notice?: Flash, status: Status = 200, nameValue?: string) {
    const user = c.get("user")!;
    const usage = await service.usage(user.id);
    // Display names exist for sharing: with it off, the field is not shown.
    const name = config.sharing ? (nameValue ?? (await getDisplayName(db, user.id))) : "";
    const pct = Math.min(100, Math.round((usage.bytes / Math.max(usage.limits.maxBytesPerUser, 1)) * 100));
    const banner = usageBanner(usage);
    // Deleting the account ends every share: the confirmation names who loses access to what.
    const shared = config.sharing && !deps.local ? (await service.listProjects(user.id)).filter((p) => p.sharing) : [];
    const owned = shared.filter((p) => p.sharing!.role === "owner");
    const joined = shared.filter((p) => p.sharing!.role === "member");
    return settingsPage(
      c,
      h.view,
      "/account",
      "Account",
      html`${flash(notice ?? DONE[c.req.query("done") ?? ""])}
        <section class="section">
          <div class="card row-card">
            ${deps.local
              ? html`<div>
                  <div class="label muted">Runs on this computer only</div>
                  <div class="item-title">No account. Your pages and tokens are in <code>${config.home}</code></div>
                </div>`
              : html`<div>
                  <div class="label muted">Signed in as</div>
                  <div class="item-title">${user.email}</div>
                </div>`}
            <form method="post" action="/signout">${h.csrfField(c)}<button type="submit" class="secondary btn-sm">${deps.local ? "Lock this browser" : "Sign out"}</button></form>
          </div>
        </section>

        ${config.sharing
          ? html`<section class="section" id="name">
              <h2>Your name</h2>
              <form method="post" action="/account/name" class="card stack">
                ${h.csrfField(c)}
                <input type="hidden" name="next" value="/account" />
                <div class="field">
                  <label for="display-name">Name</label>
                  <input id="display-name" type="text" name="name" maxlength="60" value="${name}" autocomplete="name" required />
                  <p class="hint">Collaborators see this name with your email, and so do their agents.</p>
                </div>
                <div class="form-actions"><button type="submit" class="btn-sm">Save name</button></div>
              </form>
            </section>`
          : ""}

        <section class="section">
          <h2>Usage</h2>
          ${unlimited(usage.limits.maxBytesPerUser)
            ? html`<p>Nothing is limited on your own computer. This is what Anywhere is keeping.</p>
                <div class="card">
                  <div class="stats">
                    <div class="stat"><div class="label muted">Storage</div><div class="n">${bytes(usage.bytes)}</div></div>
                    <div class="stat"><div class="label muted">Projects</div><div class="n">${usage.projects}</div></div>
                  </div>
                  <p class="small muted">Storage counts every page plus the last ${usage.limits.revisionsKept} versions of each.</p>
                </div>`
            : html`${banner ?? html`<p>Anywhere is free. These limits keep it that way for everyone.</p>`}
          <div class="card">
            <div class="stats">
              <div class="stat"><div class="label muted">Storage</div><div class="n">${bytes(usage.bytes)} <small>of ${bytes(usage.limits.maxBytesPerUser)}</small></div></div>
              <div class="stat"><div class="label muted">Projects</div><div class="n">${usage.projects} <small>of ${usage.limits.maxProjectsPerUser}</small></div></div>
            </div>
            <div class="${meterClass(usage)}" role="meter" aria-label="Storage used" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span style="width:${Math.max(pct, usage.bytes ? 1 : 0)}%"></span></div>
            <p class="small muted">Storage counts every page plus the last ${usage.limits.revisionsKept} versions of each. Each project can hold ${usage.limits.maxPagesPerProject} pages. Delete a project, or delete pages, to free storage.</p>
          </div>`}
        </section>

        ${deps.local || !config.mail.supportEmail ? "" : html`<section class="section">
          <h2>Report a problem</h2>
          <div class="card row-card">
            <p class="muted" style="max-width:28rem">Something broken, or a limit that does not make sense? It is emailed privately to the person who runs Anywhere. It is not posted anywhere public, and your pages are not included.</p>
            <a class="btn btn-sm" href="/report">Report a problem</a>
          </div>
        </section>`}

        ${deps.local ? "" : html`<section class="section">
          <h2>Sign-in and security</h2>
          <div class="card row-card">
            <p class="muted" style="max-width:28rem">You sign in with a code sent to your email${config.github ? ", with GitHub" : ""} or with a passkey. See every signed-in browser and recent activity on the security page.</p>
            <a class="btn btn-sm btn-quiet" href="/account/security">Security</a>
          </div>
        </section>`}

        <section class="section">
          <h2>Other browsers</h2>
          <div class="card row-card">
            <p class="muted" style="max-width:28rem">Signs out every browser where you are signed in, this one too. Connected apps and tokens keep working.</p>
            <form method="post" action="/account/signout-everywhere">${h.csrfField(c)}<button type="submit" class="secondary btn-sm">Sign out everywhere</button></form>
          </div>
        </section>

        ${deps.local ? html`<section class="section">
          <h2>Start over</h2>
          <div class="card"><p class="muted">Everything lives in <code>${config.home}</code>. Stop Anywhere and delete that folder to start from nothing. Download any project you want to keep first.</p></div>
        </section>` : html`<section class="section">
          <h2>Delete account</h2>
          <details class="reveal card danger-zone">
            <summary class="row-card">
              <p class="muted" style="max-width:28rem">Deletes your account, every project and page, their history, your tokens and connected apps. This cannot be undone.</p>
              <span class="btn btn-sm btn-danger">Delete account…</span>
            </summary>
            <form method="post" action="/account/delete" class="stack">
              ${h.csrfField(c)}
              <p>Everything goes, for you and every connected agent. Download any project you want to keep first.</p>
              ${owned.length
                ? html`<div><p>You share these projects. They are deleted too, and the other person is told. Their private notes on them are saved for them.</p>
                    <ul>${owned.map((p) => html`<li><strong>${p.name}</strong>: ${cleanName(p.sharing!.otherName)} loses access</li>`)}</ul></div>`
                : ""}
              ${joined.length
                ? html`<div><p>You leave these projects shared with you, and their owners are told. Your changes to them stay.</p>
                    <ul>${joined.map((p) => html`<li><strong>${cleanName(p.name, 200)}</strong>, shared by ${cleanName(p.sharing!.otherName)}</li>`)}</ul></div>`
                : ""}
              <div class="field"><label for="del-email">Type your email to confirm</label><input id="del-email" type="email" name="email" autocomplete="off" required /></div>
              <p class="hint">If you have not confirmed it is you in the last ten minutes, we ask you to first.</p>
              <div class="form-actions"><button type="submit" class="btn-solid-danger">Delete my account</button></div>
            </form>
          </details>
        </section>`}`,
      status,
    );
  }

  async function appsPage(c: C) {
    const user = c.get("user")!;
    const grants = await listGrants(db, user.id);
    return settingsPage(
      c,
      h.view,
      "/account/apps",
      "Connected apps",
      html`${flash(DONE[c.req.query("done") ?? ""])}
        <p class="muted" style="margin-block-end:1.5rem;max-width:40rem">Apps you approved through sign-in. Each one can read, create, change and delete pages in all your projects. A connection ends by itself ${config.grantLifetimeDays} days after you approve it.</p>
        ${grants.length
          ? html`<ul class="list">
              ${grants.map(
                (g) => html`<li><div class="item">
                  ${appBadge(g.clientName)}
                  <div class="item-main">
                    <div class="item-title">${g.clientName ?? "Unnamed app"}</div>
                    <div class="meta">
                      <span>Returns to ${appTarget(g.redirectUris)}</span>
                      <span>Approved ${ago(new Date(g.createdAt).toISOString())}</span>
                      <span>${g.lastUsedAt ? html`Used ${ago(new Date(g.lastUsedAt).toISOString())}` : "Not used yet"}</span>
                      <span>Ends ${dateLabel(new Date(g.expiresAt).toISOString())}</span>
                    </div>
                  </div>
                  <div class="item-end">
                    <form method="post" action="/account/apps/${g.familyId}/revoke" data-confirm="Disconnect ${g.clientName ?? "this app"}?">
                      ${h.csrfField(c)}<button type="submit" class="btn-sm danger">Disconnect</button>
                    </form>
                  </div>
                </div></li>`,
              )}
            </ul>
            ${grants.length > 1
              ? html`<form method="post" action="/account/apps/revoke-all" class="form-actions" data-confirm="Disconnect every app?">${h.csrfField(c)}<button type="submit" class="btn-sm danger">Disconnect all</button></form>`
              : ""}`
          : html`<div class="empty"><h2>No connected apps</h2><p>Connect Claude, ChatGPT, Claude Code or Codex and it shows up here.</p><div class="actions"><a class="btn" href="/connect">Connect an agent</a></div></div>`}`,
    );
  }

  app.get("/account", async (c) => h.requireUser(c) ?? accountPage(c, c.req.query("done") === "name" ? { kind: "ok", text: "Name saved." } : undefined));

  if (config.sharing) {
    // The name collaborators see. Asked for on the Collaborators page first, editable here.
    app.post("/account/name", async (c) => {
      const gate = h.requireUser(c);
      if (gate) return gate;
      const form = await c.req.parseBody();
      const next = safeNext(form.next);
      const back = next === "/account" ? "/account?done=name" : next;
      if (!csrfOk(c, form._csrf)) return expired(c, next);
      const value = str(form.name);
      try {
        await setDisplayName(db, c.get("user")!.id, value);
      } catch (err) {
        if (err instanceof AppError && err.code === "invalid_name") {
          if (next === "/account") return accountPage(c, { kind: "error", text: err.message }, 422, value.slice(0, 60));
          return h.view(
            c,
            "Your name",
            html`<div class="settings-body">
              ${flash({ kind: "error", text: err.message })}
              <div class="actions"><a class="btn" href="${next}">Try again</a></div>
            </div>`,
            422,
          );
        }
        throw err;
      }
      return c.redirect(back, 302);
    });
  }

  function reportPage(c: C, opts: { error?: string; message?: string; where?: string; done?: boolean } = {}, status: Status = 200) {
    const where = opts.where ?? (c.req.query("from") ?? "");
    return h.view(
      c,
      "Report a problem",
      html`<div class="settings-body">
        <div class="crumbs"><a href="/account">Account</a> /</div>
        <div class="head"><div><h1>Report a problem</h1><p>This is emailed privately to the person who runs Anywhere. It is not posted anywhere public, and your pages are not included.</p></div></div>
        ${opts.done ? flash({ kind: "ok", text: "Sent. A reply comes back to the email on this account." }) : ""}
        ${opts.error ? flash({ kind: "error", text: opts.error }) : ""}
        ${opts.done ? "" : html`<form method="post" action="/report" class="card stack">
          ${h.csrfField(c)}
          <div class="field">
            <label for="report-what">What happened</label>
            <textarea id="report-what" name="message" rows="6" maxlength="2000" required autofocus>${opts.message ?? ""}</textarea>
            <p class="hint">Say what you were trying to do. Leave out passwords, tokens and other people's pages.</p>
          </div>
          <div class="field">
            <label for="report-where">Where <span class="muted">(optional)</span></label>
            <input id="report-where" type="text" name="where" maxlength="200" value="${where}" />
          </div>
          <div class="form-actions"><button type="submit" class="btn">Send</button></div>
        </form>`}
      </div>`,
      status,
    );
  }

  app.get("/report", (c) => {
    if (!config.mail.supportEmail) return c.notFound();
    const denied = h.requireUser(c);
    if (denied) return denied;
    return reportPage(c, { done: c.req.query("done") === "sent" });
  });

  app.post("/report", async (c) => {
    if (!config.mail.supportEmail) return c.notFound();
    const denied = h.requireUser(c);
    if (denied) return denied;
    const form = await c.req.parseBody();
    const message = visible(str(form.message)).trim();
    const where = visible(str(form.where)).replace(/\s+/g, " ").trim().slice(0, 200);
    const again = (error: string, status: Status) => reportPage(c, { error, message, where }, status);
    if (!csrfOk(c, str(form._csrf))) return again("This form expired. Reload the page and try again.", 403);
    if (message.length < 10 || message.length > 2000) return again("Say what happened, in a sentence or two.", 422);
    const user = c.get("user")!;
    if ((await deps.limiter.hit(`report:${user.id}`, { limit: 5, windowS: 3600 })) !== null) {
      return again("You have sent several reports in the last hour. Wait a while and try again.", 429);
    }
    const sent = await sendQuietly(deps, problemReport(deps.brand, config.mail.supportEmail, user.email, message, where));
    if (!sent) return again("It could not be sent. Try again in a moment.", 422);
    return c.redirect("/report?done=sent", 303);
  });
  app.get("/account/apps", async (c) => h.requireUser(c) ?? appsPage(c));

  app.post("/account/apps/revoke-all", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf)) return expired(c, "/account/apps");
    await revokeAllGrants(db, c.get("user")!.id);
    return c.redirect("/account/apps?done=disconnected-all", 302);
  });

  app.post("/account/apps/:family/revoke", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf)) return expired(c, "/account/apps");
    if (await revokeGrant(db, c.get("user")!.id, c.req.param("family"))) await notify(deps, c, c.get("user")!, "app_disconnected", "", { email: false });
    return c.redirect("/account/apps?done=disconnected", 302);
  });

  app.post("/account/signout-everywhere", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf)) return expired(c, "/account");
    await notify(deps, c, c.get("user")!, "signed_out_everywhere", "", { email: false });
    await deleteUserSessions(db, c.get("user")!.id);
    clearSessionCookie(c, config);
    return c.redirect("/signin", 302);
  });

  app.post("/account/delete", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf)) return accountPage(c, { kind: "error", text: "This form expired. Try again." }, 403);
    const user = c.get("user")!;
    if (str(form.email).trim().toLowerCase() !== user.email.toLowerCase()) {
      return accountPage(c, { kind: "error", text: "Type your email exactly to delete the account." }, 422);
    }
    const stale = requireRecent(c, deps, "/account#delete");
    if (stale) return stale;
    // Members of this person's shared projects keep their private notes, moved into projects of their own.
    const ownerName = await nameOrEmail(db, user.id);
    // Owners of projects shared with them are told they left.
    const { members, left } = await service.prepareAccountDeletion(user.id);
    await deleteUser(db, user.id);
    await sendQuietly(deps, deletedEmail(deps.brand, user.email));
    await tellMembersDeleted(deps, ownerName, members, "account");
    await tellOwnersLeft(deps, ownerName, left);
    clearSessionCookie(c, config);
    c.set("user", null);
    return h.view(
      c,
      "Account deleted",
      html`<div class="auth-box">${mark(44)}<h1>Your account is deleted</h1><p class="lead">Every project, page, token and connection in it is gone.</p><a class="btn" href="/signup">Create a new account</a></div>`,
      200,
      "auth",
    );
  });

  // ---------- delete a project ----------

  async function deleteProjectPage(c: C, slug: string, error?: string, status: Status = 200) {
    const { project, pages } = await service.getProject(c.get("user")!.id, slug);
    return h.view(
      c,
      `Delete ${project.name}`,
      html`<div class="settings-body">
        <div class="crumbs"><a href="/projects">Projects</a> / <a href="/projects/${slug}">${project.name}</a> /</div>
        <div class="head"><div><h1>Delete ${project.name}?</h1><p>All ${pages.length} pages and their history are removed for you and every connected agent. This cannot be undone.</p>
          ${project.sharing?.role === "owner"
            ? html`<p><strong>${cleanName(project.sharing.otherName)} loses access</strong>, and every agent they connect. They are told, and their private notes on it are saved for them.</p>`
            : ""}</div></div>
        ${flash(error ? { kind: "error", text: error } : null)}
        <div class="card row-card" style="margin-block-end:1rem">
          <p class="muted">Want a copy first? The zip has every page as a markdown file.</p>
          <a class="btn btn-sm btn-quiet" href="/projects/${slug}/export.zip">${icon("download")} Download as zip</a>
        </div>
        <form method="post" action="/projects/${slug}/delete" class="card danger-zone">
          ${h.csrfField(c)}
          <div class="field"><label for="confirm">Type <span class="mono">${slug}</span> to confirm</label><input id="confirm" type="text" name="confirm" autocomplete="off" required /></div>
          <div class="form-actions"><button type="submit" class="btn-solid-danger">Delete project</button><a class="btn btn-ghost" href="/projects/${slug}">Cancel</a></div>
        </form>
      </div>`,
      status,
    );
  }

  app.get("/projects/:slug/delete", async (c) => h.requireUser(c) ?? requireRecent(c, deps, `/projects/${c.req.param("slug")}/delete`) ?? deleteProjectPage(c, c.req.param("slug")));

  app.post("/projects/:slug/delete", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const form = await c.req.parseBody();
    const slug = c.req.param("slug");
    if (!csrfOk(c, form._csrf)) return deleteProjectPage(c, slug, "This form expired. Try again.", 403);
    const userId = c.get("user")!.id;
    const { project } = await service.getProject(userId, slug);
    if (str(form.confirm).trim() !== project.slug) return deleteProjectPage(c, slug, "Type the slug exactly to delete the project.", 422);
    const stale = requireRecent(c, deps, `/projects/${slug}/delete`);
    if (stale) return stale;
    const members = await service.deleteProject(userId, project.slug);
    await tellMembersDeleted(deps, await nameOrEmail(db, userId), members, "project");
    return c.redirect("/projects", 302);
  });
}
