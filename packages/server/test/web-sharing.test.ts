import { afterEach, describe, expect, it } from "vitest";
import { listEvents } from "../src/auth/events.js";
import { createSession, sessionCookieName } from "../src/auth/sessions.js";
import { setDisplayName, type User } from "../src/auth/users.js";
import { loadLayout } from "../src/content/layout.js";
import type { Db } from "../src/db/db.js";
import { createCollaboratorsService } from "../src/service/collaborators.js";
import { createService, type Service } from "../src/service/projects.js";
import { createShareDraftsService } from "../src/service/share-drafts.js";
import { addUser, BASE, csrfFrom, makeTestApp, type TestApp } from "./helpers.js";

/*
 * Collaborators and sharing in the browser: requests, the Share screen with its warning, share
 * drafts, unsharing, leaving and removing a collaborator. Anything that widens access needs a
 * recent sign-in; narrowing never does. Every form checks its CSRF token.
 */

let t: TestApp;
afterEach(async () => {
  await t?.close();
});

type Res = { status: number; text: string; location: string | null };

async function get(path: string, cookie: string): Promise<Res> {
  const res = await t.fetch(path, { headers: { cookie }, redirect: "manual" });
  return { status: res.status, text: await res.text(), location: res.headers.get("location") };
}
async function post(path: string, body: Record<string, string | string[]>, cookie: string): Promise<Res> {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(body)) for (const one of Array.isArray(v) ? v : [v]) params.append(k, one);
  const res = await t.fetch(path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE, cookie },
    body: params.toString(),
    redirect: "manual",
  });
  return { status: res.status, text: await res.text(), location: res.headers.get("location") };
}
const csrf = async (path: string, cookie: string) => csrfFrom((await get(path, cookie)).text);
const stale = (userId: string) => t.db.query("UPDATE web_sessions SET reauth_at = now() - interval '11 minutes' WHERE user_id = $1", [userId]);
const mailTo = (email: string) => t.mailer.sent.filter((m) => m.to === email);

async function cookieFor(userId: string): Promise<string> {
  const sid = await createSession(t.db, userId);
  return `${sessionCookieName(true)}=${sid}`;
}

interface World {
  svc: Service;
  owner: User;
  member: User;
  ownerCookie: string;
  samCookie: string;
}

/** Ethan (the app's user) and Sam, both named, with sharing on. Collaborators when `collab`. */
async function world(collab = true): Promise<World> {
  t = await makeTestApp({ ANYWHERE_SHARING: "on" });
  const svc = createService(t.db, loadLayout(), t.config.limits, { sharing: true });
  const owner = t.user;
  const sam = await addUser(t, "sam@example.com");
  await setDisplayName(t.db, owner.id, "Ethan");
  await setDisplayName(t.db, sam.user.id, "Sam");
  if (collab) {
    const c = createCollaboratorsService(t.db);
    const { id } = await c.request(owner.id, sam.user.email);
    await c.accept(sam.user.id, id);
  }
  await svc.createProject(owner.id, { name: "Acme idea", slug: "acme" });
  return { svc, owner, member: sam.user, ownerCookie: await cookieFor(owner.id), samCookie: sam.cookie };
}

describe("with sharing off", () => {
  it("routes do not exist when sharing is off", async () => {
    t = await makeTestApp();
    const cookie = await cookieFor(t.user.id);
    for (const path of ["/collaborators", "/share", "/shares/abc", "/collaborators/x/remove", "/projects/acme/unshare", "/projects/acme/leave"]) {
      expect((await get(path, cookie)).status, path).toBe(404);
    }
    for (const path of ["/collaborators/request", "/share", "/shares/abc/approve", "/account/name", "/projects/acme/unshare", "/projects/acme/leave"]) {
      expect((await post(path, { _csrf: "x" }, cookie)).status, path).toBe(404);
    }
    const account = (await get("/account", cookie)).text;
    expect(account).not.toContain("Collaborators");
    expect(account).not.toContain("Your name");
  });
});

describe("collaborators", () => {
  it("asks for a display name first, and refuses hidden characters", async () => {
    await world(false);
    const lee = await addUser(t, "lee@example.com");
    const page = await get("/collaborators", lee.cookie);
    expect(page.status).toBe(200);
    expect(page.text).toContain("What should collaborators call you?");
    expect(page.text).toContain("your own name");
    const bad = await post("/account/name", { _csrf: csrfFrom(page.text), name: "Lee‮", next: "/collaborators" }, lee.cookie);
    expect(bad.status).toBe(422);
    const email = await post("/account/name", { _csrf: csrfFrom(page.text), name: "sam@example.com", next: "/collaborators" }, lee.cookie);
    expect(email.status).toBe(422);
    expect(email.text).toContain("looks like an email address");
    const ok = await post("/account/name", { _csrf: csrfFrom(page.text), name: "Lee", next: "/collaborators" }, lee.cookie);
    expect(ok.location).toBe("/collaborators");
    expect((await get("/collaborators", lee.cookie)).text).toContain("Add a collaborator");
    // The account page shows and edits it too, and the nav has Collaborators.
    const account = (await get("/account", lee.cookie)).text;
    expect(account).toContain("Your name");
    expect(account).toContain('href="/collaborators"');
  });

  it("the request page answers the same for an email with and without an account", async () => {
    const w = await world(false);
    await addUser(t, "has@example.com");
    const token = await csrf("/collaborators", w.ownerCookie);
    const a = await post("/collaborators/request", { _csrf: token, email: "has@example.com" }, w.ownerCookie);
    const b = await post("/collaborators/request", { _csrf: token, email: "nobody@example.com" }, w.ownerCookie);
    expect(a.status).toBe(b.status);
    expect(a.location).toBe(b.location);
    expect(a.text).toBe(b.text);
    const after = (await get(a.location!, w.ownerCookie)).text;
    expect(after).toContain("If that email can receive it, we sent a request.");
    // Both got an email naming Ethan; the one without an account is asked to create one.
    const has = mailTo("has@example.com").at(-1)!;
    const none = mailTo("nobody@example.com").at(-1)!;
    expect(has.text).toContain("Ethan");
    expect(has.text).toContain("me@example.com");
    expect(has.text).toContain("/signin?next=");
    expect(none.text).toContain("/signup?next=");
    // The sent list shows both addresses the same way.
    expect(after).toContain("has@example.com");
    expect(after).toContain("nobody@example.com");
  });

  it("a request reaching an existing account is a security event there, and the requester sees the same either way", async () => {
    const w = await world(false);
    const has = await addUser(t, "has@example.com");
    const token = await csrf("/collaborators", w.ownerCookie);
    const a = await post("/collaborators/request", { _csrf: token, email: "Has@Example.com" }, w.ownerCookie);
    const b = await post("/collaborators/request", { _csrf: token, email: "nobody@example.com" }, w.ownerCookie);
    expect([a.status, a.location, a.text]).toEqual([b.status, b.location, b.text]);
    const events = await listEvents(t.db, has.user.id);
    expect(events.map((e) => [e.kind, e.detail])).toEqual([["collaborator_requested", "Ethan (me@example.com) asked to be your collaborator"]]);
    expect(events[0]!.device).toBe("");
    expect(events[0]!.ip).toBe("");
    // Nothing is recorded for the requester, and nothing for an address without an account.
    expect((await listEvents(t.db, w.owner.id)).map((e) => e.kind)).not.toContain("collaborator_requested");
    expect((await t.db.query("SELECT 1 FROM security_events WHERE kind = 'collaborator_requested'")).length).toBe(1);
    expect((await get("/account/security", has.cookie)).text).toContain("Ethan (me@example.com) asked to be your collaborator");
  });

  it("requests are rate limited per account", async () => {
    const w = await world(false);
    const token = await csrf("/collaborators", w.ownerCookie);
    for (let i = 0; i < 10; i++) {
      expect((await post("/collaborators/request", { _csrf: token, email: `p${i}@example.com` }, w.ownerCookie)).status).toBe(302);
    }
    const over = await post("/collaborators/request", { _csrf: token, email: "p10@example.com" }, w.ownerCookie);
    expect(over.status).toBe(429);
    expect(mailTo("p10@example.com")).toHaveLength(0);
  });

  it("accepting needs a recent sign-in and the right email", async () => {
    const w = await world(false);
    const c = createCollaboratorsService(t.db);
    const { id } = await c.request(w.owner.id, w.member.email);
    // Someone else, signed in with another address, cannot accept it.
    const lee = await addUser(t, "lee@example.com");
    await setDisplayName(t.db, lee.user.id, "Lee");
    const leeToken = await csrf("/collaborators", lee.cookie);
    expect((await post(`/collaborators/requests/${id}/accept`, { _csrf: leeToken }, lee.cookie)).status).toBe(404);
    expect(await c.areCollaborators(w.owner.id, lee.user.id)).toBe(false);
    // Sam sees it with Ethan's name and email.
    const page = (await get("/collaborators", w.samCookie)).text;
    expect(page).toContain("Ethan");
    expect(page).toContain("me@example.com");
    // Not signed in recently: sent to confirm, nothing accepted.
    await stale(w.member.id);
    const asked = await post(`/collaborators/requests/${id}/accept`, { _csrf: csrfFrom(page) }, w.samCookie);
    expect(asked.location).toMatch(/^\/account\/confirm\?next=/);
    expect(await c.areCollaborators(w.owner.id, w.member.id)).toBe(false);
    await t.db.query("UPDATE web_sessions SET reauth_at = now() WHERE user_id = $1", [w.member.id]);
    const ok = await post(`/collaborators/requests/${id}/accept`, { _csrf: csrfFrom(page) }, w.samCookie);
    expect(ok.status).toBe(302);
    expect(await c.areCollaborators(w.owner.id, w.member.id)).toBe(true);
    // Ethan is told, and both see it on the security page.
    expect(mailTo("me@example.com").at(-1)!.subject).toContain("Sam");
    expect((await listEvents(t.db, w.owner.id)).map((e) => e.kind)).toContain("collaborator_added");
    expect((await listEvents(t.db, w.member.id)).map((e) => e.kind)).toContain("collaborator_added");
  });

  it("declining and withdrawing need no recent sign-in", async () => {
    const w = await world(false);
    const c = createCollaboratorsService(t.db);
    const one = await c.request(w.owner.id, w.member.email);
    await stale(w.member.id);
    await stale(w.owner.id);
    const samToken = await csrf("/collaborators", w.samCookie);
    expect((await post(`/collaborators/requests/${one.id}/decline`, { _csrf: samToken }, w.samCookie)).status).toBe(302);
    expect(await c.incoming(w.member.id)).toHaveLength(0);
    const two = await c.request(w.owner.id, "x@example.com");
    const token = await csrf("/collaborators", w.ownerCookie);
    expect((await post(`/collaborators/requests/${two.id}/withdraw`, { _csrf: token }, w.ownerCookie)).status).toBe(302);
    expect(await c.outgoing(w.owner.id)).toHaveLength(0);
  });
});

describe("sharing", () => {
  it("sharing needs a recent sign-in, shows the warning naming the person, and shares on confirm", async () => {
    const w = await world();
    await stale(w.owner.id);
    const away = await get("/share?projects=acme", w.ownerCookie);
    expect(away.location).toMatch(/^\/account\/confirm\?next=/);
    await t.db.query("UPDATE web_sessions SET reauth_at = now() WHERE user_id = $1", [w.owner.id]);
    const page = await get("/share?projects=acme", w.ownerCookie);
    expect(page.status).toBe(200);
    expect(page.text).toContain("becomes visible to Sam and every agent they connect");
    expect(page.text).toContain("They can write, delete and restore pages.");
    expect(page.text).toContain("sam@example.com");
    expect(page.text).toContain("Share with Sam");
    expect(page.text).toMatch(/value="acme"[^>]*checked/);
    // Stale at the moment of posting: nothing is shared.
    await stale(w.owner.id);
    const refused = await post("/share", { _csrf: csrfFrom(page.text), with: w.member.id, projects: "acme" }, w.ownerCookie);
    expect(refused.location).toMatch(/^\/account\/confirm\?next=/);
    expect((await w.svc.listProjects(w.member.id)).map((p) => p.slug)).toEqual([]);
    await t.db.query("UPDATE web_sessions SET reauth_at = now() WHERE user_id = $1", [w.owner.id]);
    const done = await post("/share", { _csrf: csrfFrom(page.text), with: w.member.id, projects: "acme" }, w.ownerCookie);
    expect(done.status).toBe(302);
    expect((await w.svc.listProjects(w.member.id)).map((p) => p.slug)).toEqual(["acme"]);
    expect((await listEvents(t.db, w.owner.id)).map((e) => e.kind)).toContain("project_shared");
    expect((await listEvents(t.db, w.member.id)).map((e) => e.kind)).toContain("project_shared");
  });

  it("refuses sharing with someone who is not a collaborator, and says so", async () => {
    const w = await world(false);
    const page = await get("/share?projects=acme", w.ownerCookie);
    expect(page.text).toContain("no collaborators yet");
    const res = await post("/share", { _csrf: await csrf("/collaborators", w.ownerCookie), with: w.member.id, projects: "acme" }, w.ownerCookie);
    expect(res.status).toBe(403);
    expect(res.text).toContain("only with your collaborators");
    expect(await w.svc.listProjects(w.member.id)).toEqual([]);
  });

  it("a group preselects that group's current projects", async () => {
    const w = await world();
    await w.svc.createProject(w.owner.id, { name: "Beta", slug: "beta", group: "Clients" });
    await w.svc.createProject(w.owner.id, { name: "Gamma", slug: "gamma", group: "Clients" });
    const page = (await get("/share?group=Clients", w.ownerCookie)).text;
    expect(page).toMatch(/value="beta"[^>]*checked/);
    expect(page).toMatch(/value="gamma"[^>]*checked/);
    expect(page).not.toMatch(/value="acme"[^>]*checked/);
  });

  it("pages chosen to keep private are moved before sharing", async () => {
    const w = await world();
    await w.svc.putPage(w.owner.id, "acme", "topics/salary.md", "v1", 0);
    await w.svc.putPage(w.owner.id, "acme", "topics/salary.md", "v2", 1);
    await w.svc.putPage(w.owner.id, "acme", "topics/plan-b.md", "open", 0);
    const page = await get("/share?projects=acme", w.ownerCookie);
    expect(page.text).toContain("topics/salary.md");
    const res = await post(
      "/share",
      { _csrf: csrfFrom(page.text), with: w.member.id, projects: "acme", "private:acme": "topics/salary.md" },
      w.ownerCookie,
    );
    expect(res.status).toBe(302);
    // Sam sees the open page but not the moved one; Ethan has it as a private note, with its history.
    const samPages = (await w.svc.getProject(w.member.id, "acme")).pages.map((p) => p.path);
    expect(samPages).toContain("topics/plan-b.md");
    expect(samPages).not.toContain("topics/salary.md");
    expect(samPages).not.toContain("me/topics/salary.md");
    const note = await w.svc.getPage(w.owner.id, "acme", "me/topics/salary.md");
    expect(note).toMatchObject({ content: "v2", private: true });
    expect((await w.svc.listRevisions(w.owner.id, "acme", "me/topics/salary.md")).map((r) => r.version)).toEqual([2, 1]);
  });

  it("a failed share moves no pages", async () => {
    const w = await world();
    await w.svc.putPage(w.owner.id, "acme", "topics/salary.md", "v1", 0);
    // Already shared with someone else: all or nothing.
    const lee = await addUser(t, "lee@example.com");
    await setDisplayName(t.db, lee.user.id, "Lee");
    const c = createCollaboratorsService(t.db);
    const { id } = await c.request(w.owner.id, lee.user.email);
    await c.accept(lee.user.id, id);
    await w.svc.createProject(w.owner.id, { name: "Beta", slug: "beta" });
    await w.svc.shareProjects(w.owner.id, ["beta"], lee.user.id);
    // Two collaborators: the screen asks who first.
    expect((await get("/share?projects=acme", w.ownerCookie)).text).toContain("Who do you want to share with?");
    const page = await get(`/share?projects=acme&with=${w.member.id}`, w.ownerCookie);
    expect(page.text).toContain("Shared with Lee");
    const res = await post(
      "/share",
      { _csrf: csrfFrom(page.text), with: w.member.id, projects: ["acme", "beta"], "private:acme": "topics/salary.md" },
      w.ownerCookie,
    );
    expect(res.status).toBe(409);
    expect(res.text).toContain("shared with one person for now");
    expect((await w.svc.getPage(w.owner.id, "acme", "topics/salary.md")).content).toBe("v1");
    expect(await w.svc.listProjects(w.member.id)).toEqual([]);
  });

  it("the member gets an email that names the project and never its contents", async () => {
    const w = await world();
    await w.svc.putPage(w.owner.id, "acme", "plan.md", "SECRET-PLAN-TEXT", 1);
    const page = await get("/share?projects=acme", w.ownerCookie);
    await post("/share", { _csrf: csrfFrom(page.text), with: w.member.id, projects: "acme" }, w.ownerCookie);
    const mail = mailTo("sam@example.com").at(-1)!;
    expect(mail.subject).toContain("Ethan shared Acme idea with you");
    expect(mail.text).toContain("Acme idea");
    for (const m of t.mailer.sent) {
      expect(m.text).not.toContain("SECRET-PLAN-TEXT");
      expect(m.html).not.toContain("SECRET-PLAN-TEXT");
    }
    // Unsharing tells Sam too, again without contents.
    const token = await csrf("/projects/acme/unshare", w.ownerCookie);
    await post("/projects/acme/unshare", { _csrf: token }, w.ownerCookie);
    const ended = mailTo("sam@example.com").at(-1)!;
    expect(ended.subject).toContain("Acme idea");
    expect(ended.text).not.toContain("SECRET-PLAN-TEXT");
  });

  it("a hidden-character name cannot spoof the confirmation screen", async () => {
    const w = await world();
    await t.db.query("UPDATE users SET display_name = $2 WHERE id = $1", [w.member.id, "Sam‮evil​"]);
    const page = (await get("/share?projects=acme", w.ownerCookie)).text;
    expect(page).toContain("Share with Samevil");
    expect(page).not.toContain("‮");
    expect(page).not.toContain("​");
  });
});

describe("share drafts", () => {
  it("approving a draft shares exactly the drafted projects; a stale or other person's draft is not found", async () => {
    const w = await world();
    await w.svc.createProject(w.owner.id, { name: "Beta", slug: "beta" });
    const drafts = createShareDraftsService(t.db);
    const draft = await drafts.create(w.owner.id, ["acme"], w.member.id, "app:Claude");
    // A new draft is on the security page.
    expect((await listEvents(t.db, w.owner.id)).map((e) => e.kind)).toContain("share_drafted");
    // Waiting on the Collaborators page.
    expect((await get("/collaborators", w.ownerCookie)).text).toContain(`/shares/${draft.id}`);
    const page = await get(`/shares/${draft.id}`, w.ownerCookie);
    expect(page.status).toBe(200);
    expect(page.text).toContain("Acme idea");
    expect(page.text).not.toContain("Beta");
    expect(page.text).toContain("sam@example.com");
    expect(page.text).toContain("becomes visible to Sam");
    // Sam cannot see or approve Ethan's draft.
    expect((await get(`/shares/${draft.id}`, w.samCookie)).status).toBe(404);
    expect((await post(`/shares/${draft.id}/approve`, { _csrf: await csrf("/collaborators", w.samCookie) }, w.samCookie)).status).toBe(404);
    // Stale sign-in: nothing shared.
    await stale(w.owner.id);
    const asked = await post(`/shares/${draft.id}/approve`, { _csrf: csrfFrom(page.text), projects: "beta" }, w.ownerCookie);
    expect(asked.location).toMatch(/^\/account\/confirm\?next=/);
    expect(await w.svc.listProjects(w.member.id)).toEqual([]);
    await t.db.query("UPDATE web_sessions SET reauth_at = now() WHERE user_id = $1", [w.owner.id]);
    // A projects field smuggled into the form is ignored: the draft decides.
    const ok = await post(`/shares/${draft.id}/approve`, { _csrf: csrfFrom(page.text), projects: "beta" }, w.ownerCookie);
    expect(ok.status).toBe(302);
    expect((await w.svc.listProjects(w.member.id)).map((p) => p.slug)).toEqual(["acme"]);
    // Approved once: now it is gone.
    expect((await get(`/shares/${draft.id}`, w.ownerCookie)).status).toBe(404);
    expect((await post(`/shares/${draft.id}/approve`, { _csrf: csrfFrom(page.text) }, w.ownerCookie)).status).toBe(404);
    // An expired draft is not found either.
    const old = await drafts.create(w.owner.id, ["beta"], w.member.id, null);
    await t.db.query("UPDATE share_drafts SET expires_at = now() - interval '1 minute' WHERE id = $1", [old.id]);
    expect((await get(`/shares/${old.id}`, w.ownerCookie)).status).toBe(404);
  });

  it("approving announces only the projects newly shared, and nothing when all already were", async () => {
    const w = await world();
    await w.svc.createProject(w.owner.id, { name: "Beta", slug: "beta" });
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    const drafts = createShareDraftsService(t.db);
    const draft = await drafts.create(w.owner.id, ["acme", "beta"], w.member.id, null);
    const before = mailTo("sam@example.com").length;
    const page = await get(`/shares/${draft.id}`, w.ownerCookie);
    expect((await post(`/shares/${draft.id}/approve`, { _csrf: csrfFrom(page.text) }, w.ownerCookie)).status).toBe(302);
    const mails = mailTo("sam@example.com").slice(before);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.text).toContain("Beta");
    expect(mails[0]!.text).not.toContain("Acme idea");
    const shared = (await listEvents(t.db, w.member.id)).filter((e) => e.kind === "project_shared").map((e) => e.detail);
    expect(shared).toEqual(["Ethan shared Beta with you"]);

    // Everything in it already shared: nothing to announce.
    const again = await drafts.create(w.owner.id, ["acme", "beta"], w.member.id, null);
    const page2 = await get(`/shares/${again.id}`, w.ownerCookie);
    expect((await post(`/shares/${again.id}/approve`, { _csrf: csrfFrom(page2.text) }, w.ownerCookie)).status).toBe(302);
    expect(mailTo("sam@example.com").slice(before)).toHaveLength(1);
    expect((await listEvents(t.db, w.member.id)).filter((e) => e.kind === "project_shared")).toHaveLength(1);
    expect((await listEvents(t.db, w.owner.id)).filter((e) => e.kind === "project_shared")).toHaveLength(1);
  });

  it("approval re-checks: a removed collaborator or a project shared since leaves the draft pending and shares nothing", async () => {
    const w = await world();
    await w.svc.createProject(w.owner.id, { name: "Beta", slug: "beta" });
    const drafts = createShareDraftsService(t.db);
    const draft = await drafts.create(w.owner.id, ["acme", "beta"], w.member.id, null);
    const page = await get(`/shares/${draft.id}`, w.ownerCookie);
    // Beta is shared with someone else in the meantime.
    const lee = await addUser(t, "lee@example.com");
    const c = createCollaboratorsService(t.db);
    const { id } = await c.request(w.owner.id, lee.user.email);
    await c.accept(lee.user.id, id);
    await w.svc.shareProjects(w.owner.id, ["beta"], lee.user.id);
    const busy = await post(`/shares/${draft.id}/approve`, { _csrf: csrfFrom(page.text) }, w.ownerCookie);
    expect(busy.status).toBe(409);
    expect(busy.text).toContain("Nothing was shared");
    expect(await w.svc.listProjects(w.member.id)).toEqual([]);
    expect((await drafts.get(w.owner.id, draft.id)).id).toBe(draft.id);
    // Sam stops being a collaborator.
    await w.svc.unshare(w.owner.id, "beta");
    await w.svc.endCollaboration(w.owner.id, w.member.id);
    const gone = await post(`/shares/${draft.id}/approve`, { _csrf: csrfFrom(page.text) }, w.ownerCookie);
    expect(gone.status).toBe(403);
    expect(gone.text).toContain("only with your collaborators");
    expect(await w.svc.listProjects(w.member.id)).toEqual([]);
    expect((await drafts.get(w.owner.id, draft.id)).id).toBe(draft.id);
  });

  it("approval refuses a draft whose project was deleted since", async () => {
    const w = await world();
    await w.svc.createProject(w.owner.id, { name: "Beta", slug: "beta" });
    const drafts = createShareDraftsService(t.db);
    const draft = await drafts.create(w.owner.id, ["acme", "beta"], w.member.id, null);
    const page = await get(`/shares/${draft.id}`, w.ownerCookie);
    await w.svc.deleteProject(w.owner.id, "beta");
    const res = await post(`/shares/${draft.id}/approve`, { _csrf: csrfFrom(page.text) }, w.ownerCookie);
    expect(res.status).toBe(409);
    expect(res.text).toContain("Nothing was shared");
    expect(await w.svc.listProjects(w.member.id)).toEqual([]);
    expect((await drafts.get(w.owner.id, draft.id)).id).toBe(draft.id);
  });

  it("dismissing needs no recent sign-in", async () => {
    const w = await world();
    const drafts = createShareDraftsService(t.db);
    const draft = await drafts.create(w.owner.id, ["acme"], w.member.id, null);
    const token = await csrf("/collaborators", w.ownerCookie);
    await stale(w.owner.id);
    expect((await post(`/shares/${draft.id}/dismiss`, { _csrf: token }, w.ownerCookie)).status).toBe(302);
    await expect(drafts.get(w.owner.id, draft.id)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("narrowing access", () => {
  it("unshare and leave need no recent sign-in and end access at once", async () => {
    const w = await world();
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    await w.svc.putPage(w.member.id, "acme", "notes.md", "mine", 0, null, { for: "me" });
    await stale(w.owner.id);
    await stale(w.member.id);
    const confirm = await get("/projects/acme/unshare", w.ownerCookie);
    expect(confirm.text).toContain("Sam");
    const res = await post("/projects/acme/unshare", { _csrf: csrfFrom(confirm.text) }, w.ownerCookie);
    expect(res.status).toBe(302);
    await expect(w.svc.getProject(w.member.id, "acme")).rejects.toMatchObject({ code: "not_shared" });
    // Sam's email names the project holding his rescued notes.
    expect(mailTo("sam@example.com").at(-1)!.text).toContain("Acme idea (my notes)");
    expect((await listEvents(t.db, w.member.id)).map((e) => e.kind)).toContain("project_unshared");
    // A member cannot unshare, and the owner cannot leave.
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    const samToken = await csrf("/collaborators", w.samCookie);
    expect((await post("/projects/acme/unshare", { _csrf: samToken }, w.samCookie)).status).toBe(404);
    expect((await post("/projects/acme/leave", { _csrf: csrfFrom(confirm.text) }, w.ownerCookie)).status).toBe(404);
    const leave = await get("/projects/acme/leave", w.samCookie);
    expect(leave.text).toContain("Ethan");
    expect((await post("/projects/acme/leave", { _csrf: csrfFrom(leave.text) }, w.samCookie)).status).toBe(302);
    await expect(w.svc.getProject(w.member.id, "acme")).rejects.toMatchObject({ code: "not_shared" });
    expect(mailTo("me@example.com").at(-1)!.subject).toContain("Sam left Acme idea");
  });

  it("removing a collaborator lists and unshares every project both ways", async () => {
    const w = await world();
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    await w.svc.createProject(w.member.id, { name: "Sam's thing", slug: "sams" });
    await w.svc.shareProjects(w.member.id, ["sams"], w.owner.id);
    await stale(w.owner.id);
    const page = await get(`/collaborators/${w.member.id}/remove`, w.ownerCookie);
    expect(page.status).toBe(200);
    expect(page.text).toContain("Acme idea");
    expect(page.text).toContain("Sam&#39;s thing");
    const res = await post(`/collaborators/${w.member.id}/remove`, { _csrf: csrfFrom(page.text) }, w.ownerCookie);
    expect(res.status).toBe(302);
    expect(await w.svc.listProjects(w.member.id)).toMatchObject([{ slug: "sams", sharing: null }]);
    expect((await w.svc.listProjects(w.owner.id)).map((p) => p.slug)).toEqual(["acme"]);
    expect(await createCollaboratorsService(t.db).areCollaborators(w.owner.id, w.member.id)).toBe(false);
    expect((await listEvents(t.db, w.owner.id)).map((e) => e.kind)).toContain("collaborator_removed");
    expect((await listEvents(t.db, w.member.id)).map((e) => e.kind)).toContain("collaborator_removed");
    expect(mailTo("sam@example.com").at(-1)!.text).toContain("Acme idea");
    // Not a collaborator any more: the page is not found.
    expect((await get(`/collaborators/${w.member.id}/remove`, w.ownerCookie)).status).toBe(404);
  });

  it("removing a collaborator ends the shares and the pair in one transaction", async () => {
    const w = await world();
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    // Watch which statements run inside a transaction.
    const log: { sql: string; tx: number }[] = [];
    let txs = 0;
    const wrap = (inner: Db, tx: number): Db => ({
      query: (sql, params) => {
        log.push({ sql, tx });
        return inner.query(sql, params);
      },
      transaction: (fn) => inner.transaction((inside) => fn(wrap(inside, tx || ++txs))),
      close: () => inner.close(),
    });
    const svc = createService(wrap(t.db, 0), loadLayout(), t.config.limits, { sharing: true });
    await svc.endCollaboration(w.owner.id, w.member.id);
    const pair = log.filter((l) => /DELETE FROM collaborators/.test(l.sql));
    const ended = log.filter((l) => /UPDATE project_members SET removed_at/.test(l.sql));
    expect(pair).toHaveLength(1);
    expect(ended.length).toBeGreaterThan(0);
    expect(pair[0]!.tx).toBeGreaterThan(0);
    expect(new Set([...pair, ...ended].map((l) => l.tx)).size).toBe(1);
    // And the share check locks the pair, so a share cannot slip in between.
    log.length = 0;
    await expect(svc.shareProjects(w.owner.id, ["acme"], w.member.id)).rejects.toMatchObject({ code: "not_collaborator" });
    expect(log.some((l) => /FROM collaborators[\s\S]*FOR SHARE/.test(l.sql))).toBe(true);
  });

  it("moving a private note to shared needs a recent sign-in and names who will see it", async () => {
    const w = await world();
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    await w.svc.putPage(w.owner.id, "acme", "idea.md", "draft", 0, null, { for: "me" });
    // Reading the note itself still works: only .../make-shared is this route.
    const note = await get("/projects/acme/pages/me/idea.md", w.ownerCookie);
    expect(note.status).toBe(200);
    expect(note.text).toContain("draft");
    // The Collaborators page links to unsharing and leaving.
    expect((await get("/collaborators", w.ownerCookie)).text).toContain('href="/projects/acme/unshare"');
    expect((await get("/collaborators", w.samCookie)).text).toContain('href="/projects/acme/leave"');
    const confirm = await get("/projects/acme/pages/me/idea.md/make-shared", w.ownerCookie);
    expect(confirm.status).toBe(200);
    expect(confirm.text).toContain("Sam and every agent they connect");
    await stale(w.owner.id);
    const asked = await post("/projects/acme/pages/me/idea.md/make-shared", { _csrf: csrfFrom(confirm.text) }, w.ownerCookie);
    expect(asked.location).toMatch(/^\/account\/confirm\?next=/);
    await expect(w.svc.getPage(w.member.id, "acme", "idea.md")).rejects.toMatchObject({ code: "not_found" });
    await t.db.query("UPDATE web_sessions SET reauth_at = now() WHERE user_id = $1", [w.owner.id]);
    const ok = await post("/projects/acme/pages/me/idea.md/make-shared", { _csrf: csrfFrom(confirm.text) }, w.ownerCookie);
    expect(ok.location).toBe("/projects/acme/pages/idea.md");
    expect((await w.svc.getPage(w.member.id, "acme", "idea.md")).content).toBe("draft");
  });
});

describe("deleting what is shared (R3)", () => {
  it("members are told when a shared project is deleted", async () => {
    const w = await world();
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    const page = await get("/projects/acme/delete", w.ownerCookie);
    expect(page.text).toContain("Sam loses access");
    const res = await post("/projects/acme/delete", { _csrf: csrfFrom(page.text), confirm: "acme" }, w.ownerCookie);
    expect(res.status).toBe(302);
    const mail = mailTo("sam@example.com").at(-1)!;
    expect(mail.subject).toContain("Ethan deleted Acme idea");
    expect(mail.text).toContain("Its shared pages were deleted with it. Your own projects are not affected.");
    expect(mail.text).not.toContain("Nothing of yours was lost");
    expect((await listEvents(t.db, w.member.id)).map((e) => e.kind)).toContain("project_unshared");
  });

  it("members are told when the owner deletes their account", async () => {
    const w = await world();
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    const token = await csrf("/account", w.ownerCookie);
    const res = await post("/account/delete", { _csrf: token, email: "me@example.com" }, w.ownerCookie);
    expect(res.status).toBe(200);
    const mail = mailTo("sam@example.com").at(-1)!;
    expect(mail.subject).toContain("Acme idea");
    expect(mail.text).toContain("deleted their account");
    expect((await listEvents(t.db, w.member.id)).map((e) => e.kind)).toContain("project_unshared");
  });
});

describe("deleting an account that shares", () => {
  it("the confirmation lists what is shared, and everyone on the other side is told", async () => {
    const w = await world();
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    await w.svc.putPage(w.member.id, "acme", "sams.md", "Sam's own note\n", 0, null, { for: "me" });
    // Sam shares a project of his own with Ethan.
    await w.svc.createProject(w.member.id, { name: "Beta plan", slug: "beta" });
    await w.svc.shareProjects(w.member.id, ["beta"], w.owner.id);

    const page = await get("/account", w.ownerCookie);
    const zone = page.text.slice(page.text.indexOf("Delete account"));
    expect(zone).toContain("Acme idea");
    expect(zone).toContain("Sam loses access");
    expect(zone).toContain("Beta plan");
    expect(zone).toContain("shared by Sam");
    // Nobody else's account page lists anything.
    const lee = await addUser(t, "lee@example.com");
    expect((await get("/account", lee.cookie)).text).not.toContain("loses access");

    const before = mailTo("sam@example.com").length;
    const res = await post("/account/delete", { _csrf: csrfFrom(page.text), email: "me@example.com" }, w.ownerCookie);
    expect(res.status).toBe(200);
    const mails = mailTo("sam@example.com").slice(before);

    // The project Ethan owned: gone, and Sam's private note on it was saved (R1, through the route).
    const gone = mails.find((m) => m.subject.includes("Acme idea"))!;
    expect(gone.text).toContain("deleted their account");
    expect(gone.text).not.toContain("Nothing of yours was lost");
    expect(gone.text).toContain("Its shared pages were deleted with it");
    const rescued = (await w.svc.listProjects(w.member.id)).find((p) => p.name.startsWith("Acme idea"))!;
    expect((await w.svc.getPage(w.member.id, rescued.slug, "sams.md")).content).toBe("Sam's own note\n");

    // The project Ethan was a member of: Sam is told he left, as with any leave.
    const left = mails.find((m) => m.subject === "Ethan left Beta plan")!;
    expect(left).toBeDefined();
    expect(left.text).toContain("deleted their account");
    expect(left.text).toContain("Nothing of yours was lost");
    const events = await listEvents(t.db, w.member.id);
    expect(events.some((e) => e.kind === "project_unshared" && e.detail === "Ethan left Beta plan")).toBe(true);
    expect((await w.svc.listProjects(w.member.id)).find((p) => p.slug === "beta")?.sharing).toBeNull();
  });
});

describe("CSRF", () => {
  it("every form refuses a missing CSRF token", async () => {
    const w = await world();
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    await w.svc.putPage(w.owner.id, "acme", "idea.md", "draft", 0, null, { for: "me" });
    const c = createCollaboratorsService(t.db);
    const req = await c.request(w.member.id, "z@example.com");
    const incoming = await c.request((await addUser(t, "q@example.com")).user.id, w.owner.email);
    const draft = await createShareDraftsService(t.db).create(w.owner.id, ["acme"], w.member.id, null);
    const sent = t.mailer.sent.length;
    const forms: [string, Record<string, string>, string][] = [
      ["/account/name", { name: "Changed" }, w.ownerCookie],
      ["/collaborators/request", { email: "new@example.com" }, w.ownerCookie],
      [`/collaborators/requests/${incoming.id}/accept`, {}, w.ownerCookie],
      [`/collaborators/requests/${incoming.id}/decline`, {}, w.ownerCookie],
      [`/collaborators/requests/${req.id}/withdraw`, {}, w.samCookie],
      [`/collaborators/${w.member.id}/remove`, {}, w.ownerCookie],
      ["/share", { with: w.member.id, projects: "acme" }, w.ownerCookie],
      [`/shares/${draft.id}/approve`, {}, w.ownerCookie],
      [`/shares/${draft.id}/dismiss`, {}, w.ownerCookie],
      ["/projects/acme/unshare", {}, w.ownerCookie],
      ["/projects/acme/leave", {}, w.samCookie],
      ["/projects/acme/pages/me/idea.md/make-shared", {}, w.ownerCookie],
    ];
    for (const [path, body, cookie] of forms) {
      expect((await post(path, body, cookie)).status, path).toBe(403);
      expect((await post(path, { ...body, _csrf: "wrong" }, cookie)).status, path).toBe(403);
    }
    // Nothing changed.
    expect(t.mailer.sent.length).toBe(sent);
    expect((await w.svc.listProjects(w.member.id)).map((p) => p.slug)).toEqual(["acme"]);
    expect(await c.areCollaborators(w.owner.id, w.member.id)).toBe(true);
    expect(await c.incoming(w.owner.id)).toHaveLength(1);
    expect(await c.outgoing(w.member.id)).toHaveLength(1);
    expect((await createShareDraftsService(t.db).get(w.owner.id, draft.id)).id).toBe(draft.id);
    expect((await w.svc.getPage(w.owner.id, "acme", "me/idea.md")).content).toBe("draft");
    expect((await t.db.query<{ display_name: string }>("SELECT display_name FROM users WHERE id = $1", [w.owner.id]))[0]!.display_name).toBe("Ethan");
  });
});
