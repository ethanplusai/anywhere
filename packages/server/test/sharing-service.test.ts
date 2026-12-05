import { afterEach, describe, expect, it } from "vitest";
import { createService, type Service } from "../src/service/projects.js";
import { createCollaboratorsService } from "../src/service/collaborators.js";
import { loadLayout } from "../src/content/layout.js";
import { newId } from "../src/auth/crypto.js";
import { deleteUser, setDisplayName, type User } from "../src/auth/users.js";
import { AppError } from "../src/service/errors.js";
import { addUser, makeTestApp, spyDb, type TestApp } from "./helpers.js";

let t: TestApp;
afterEach(async () => t?.close());

async function code(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    if (e instanceof AppError) return e.code;
    throw e;
  }
  return undefined;
}

async function befriend(a: User, b: User): Promise<void> {
  const collab = createCollaboratorsService(t.db);
  const { id } = await collab.request(a.id, b.email);
  await collab.accept(b.id, id);
}

/** Two collaborators, Ethan (the app's user) and Sam, with sharing on. */
async function setup(): Promise<{ svc: Service; owner: User; member: User; stranger: User }> {
  t = await makeTestApp({ ANYWHERE_SHARING: "on" });
  expect(t.config.sharing).toBe(true);
  const svc = createService(t.db, loadLayout(), t.config.limits, { sharing: true });
  const owner = t.user;
  const member = (await addUser(t, "sam@example.com")).user;
  const stranger = (await addUser(t, "stranger@example.com")).user;
  await setDisplayName(t.db, owner.id, "Ethan");
  await setDisplayName(t.db, member.id, "Sam");
  await befriend(owner, member);
  return { svc, owner, member, stranger };
}

/** A private note written straight into the table (Task 4 adds the write path), with two revisions. */
async function privateNote(projectSlug: string, ownerId: string, userId: string, path: string, versions: string[]): Promise<void> {
  const [p] = await t.db.query<{ id: string }>("SELECT id FROM projects WHERE user_id = $1 AND slug = $2", [ownerId, projectSlug]);
  const id = newId();
  const last = versions[versions.length - 1]!;
  await t.db.query(
    `INSERT INTO pages (id, project_id, path, content, search_text, search, version, sha256, size, private_to)
     VALUES ($1, $2, $3, $4, $5, to_tsvector('english', $5), $6, 'x', $7, $8)`,
    [id, p!.id, path, Buffer.from(last), last, versions.length, Buffer.byteLength(last), userId],
  );
  for (const [i, v] of versions.entries()) {
    await t.db.query("INSERT INTO revisions (page_id, version, content, sha256, size, via, actor, user_id) VALUES ($1, $2, $3, 'x', $4, 'write', 'test', $5)", [
      id,
      i + 1,
      Buffer.from(v),
      Buffer.byteLength(v),
      userId,
    ]);
  }
}

describe("sharing projects", () => {
  it("locks the chosen projects in id order, whatever order they were asked for in", async () => {
    const { owner, member } = await setup();
    const spy = spyDb(t.db);
    const svc = createService(spy.db, loadLayout(), t.config.limits, { sharing: true });
    for (const name of ["Alpha", "Beta", "Gamma"]) await svc.createProject(owner.id, { name });
    spy.statements.length = 0;
    const shared = await svc.shareProjects(owner.id, ["gamma", "alpha", "beta"], member.id);
    expect(shared.map((p) => p.slug).sort()).toEqual(["alpha", "beta", "gamma"]);
    // The first lock taken on projects covers all of them, in id order: two shares at once cannot
    // each hold a project the other is waiting for.
    const locks = spy.statements.filter((q) => /FROM projects/.test(q) && /FOR UPDATE/.test(q));
    expect(locks[0]).toMatch(/slug = ANY\(\$2::text\[\]\) ORDER BY id FOR UPDATE/);
  });

  it("the owner shares a project and the member sees it in their list labelled shared by the owner", async () => {
    const { svc, owner, member } = await setup();
    await svc.createProject(owner.id, { name: "Acme idea", group: "Work" });
    const shared = await svc.shareProjects(owner.id, ["acme-idea"], member.id);
    expect(shared).toHaveLength(1);
    expect(shared[0]!.sharing).toEqual({ role: "owner", otherUserId: member.id, otherName: "Sam" });

    const list = await svc.listProjects(member.id);
    expect(list.map((p) => p.slug)).toEqual(["acme-idea"]);
    expect(list[0]!.sharing).toEqual({ role: "member", otherUserId: owner.id, otherName: "Ethan" });
    expect(list[0]!.group).toBe("");
    const summaries = await svc.listProjectSummaries(member.id);
    expect(summaries[0]!.sharing?.otherName).toBe("Ethan");
    expect(summaries[0]!.pages).toBe(8);

    const mine = await svc.listProjects(owner.id);
    expect(mine[0]!.sharing).toEqual({ role: "owner", otherUserId: member.id, otherName: "Sam" });
    expect(mine[0]!.group).toBe("Work");
    const got = await svc.getProject(member.id, "acme-idea");
    expect(got.project.sharing?.role).toBe("member");
  });

  it("sharing needs a collaborator", async () => {
    const { svc, owner, stranger } = await setup();
    await svc.createProject(owner.id, { name: "Acme" });
    expect(await code(svc.shareProjects(owner.id, ["acme"], stranger.id))).toBe("not_collaborator");
    expect(await code(svc.getProject(stranger.id, "acme"))).toBe("not_found");
  });

  it("a project can be shared with one person for now", async () => {
    const { svc, owner, member, stranger } = await setup();
    await befriend(owner, stranger);
    await svc.createProject(owner.id, { name: "Acme" });
    await svc.createProject(owner.id, { name: "Beta" });
    await svc.shareProjects(owner.id, ["acme"], member.id);
    expect(await code(svc.shareProjects(owner.id, ["beta", "acme"], stranger.id))).toBe("already_shared");
    // All or nothing: beta was not shared either.
    expect(await svc.listProjects(stranger.id)).toEqual([]);
  });

  it("members can read and write pages but cannot rename, regroup, delete or share the project", async () => {
    const { svc, owner, member, stranger } = await setup();
    await befriend(member, stranger);
    await svc.createProject(owner.id, { name: "Acme" });
    await svc.shareProjects(owner.id, ["acme"], member.id);
    const page = await svc.getPage(member.id, "acme", "overview.md");
    await svc.putPage(member.id, "acme", "overview.md", "# Acme\n\nBy Sam.\n", page.version, null, { for: "shared" });
    await svc.appendPage(member.id, "acme", "log.md", "- Sam was here", null, { for: "shared" });
    expect((await svc.getPage(owner.id, "acme", "overview.md")).content).toContain("By Sam.");

    expect(await code(svc.updateProject(member.id, "acme", { name: "Mine now" }))).toBe("owner_only");
    expect(await code(svc.updateProject(member.id, "acme", { group: "Sam's" }))).toBe("owner_only");
    expect(await code(svc.deleteProject(member.id, "acme"))).toBe("owner_only");
    expect(await code(svc.shareProjects(member.id, ["acme"], stranger.id))).toBe("owner_only");
    expect(await code(svc.unshare(member.id, "acme"))).toBe("owner_only");
    try {
      await svc.deleteProject(member.id, "acme");
    } catch (e) {
      expect((e as AppError).status).toBe(403);
      expect((e as AppError).message).toBe("Only Ethan can do that.");
    }
    expect((await svc.getProject(owner.id, "acme")).project.name).toBe("Acme");
  });

  it("unshare takes effect on the next request", async () => {
    const { svc, owner, member } = await setup();
    await svc.createProject(owner.id, { name: "Acme" });
    await svc.shareProjects(owner.id, ["acme"], member.id);
    const page = await svc.getPage(member.id, "acme", "overview.md");
    const result = await svc.unshare(owner.id, "acme");
    expect(result).toEqual({ memberId: member.id, rescued: null });
    expect(await code(svc.getPage(member.id, "acme", "overview.md"))).toBe("not_shared");
    expect(await code(svc.putPage(member.id, "acme", "overview.md", "x", page.version))).toBe("not_shared");
    expect(await code(svc.search(member.id, "acme", "acme"))).toBe("not_shared");
    expect(await svc.listProjects(member.id)).toEqual([]);
    expect(await svc.listProjectSummaries(member.id)).toEqual([]);
    expect(await svc.search(member.id, "acme")).toEqual([]);
    expect((await svc.listProjects(owner.id))[0]!.sharing).toBeNull();
    const events = await t.db.query<{ kind: string }>("SELECT kind FROM project_events ORDER BY id");
    expect(events.map((e) => e.kind)).toEqual(["shared", "unshared"]);
    // Sharing again works, and access is back.
    await svc.shareProjects(owner.id, ["acme"], member.id);
    expect((await svc.getPage(member.id, "acme", "overview.md")).path).toBe("overview.md");
  });

  it("leaving and removing a collaborator end access both ways", async () => {
    const { svc, owner, member } = await setup();
    await svc.createProject(owner.id, { name: "Acme" });
    await svc.createProject(owner.id, { name: "Beta" });
    await svc.createProject(member.id, { name: "Sams" });
    await svc.shareProjects(owner.id, ["acme", "beta"], member.id);
    await svc.shareProjects(member.id, ["sams"], owner.id);

    const left = await svc.leave(member.id, "beta");
    expect(left).toEqual({ ownerId: owner.id, rescued: null });
    expect(await code(svc.getProject(member.id, "beta"))).toBe("not_shared");
    expect(await code(svc.leave(member.id, "beta"))).toBe("not_shared");

    const ended = await svc.unshareAllBetween(owner.id, member.id);
    expect(ended.map((e) => [e.slug, e.ownerId]).sort()).toEqual([
      ["acme", owner.id],
      ["sams", member.id],
    ]);
    expect(await code(svc.getProject(member.id, "acme"))).toBe("not_shared");
    expect(await code(svc.getProject(owner.id, "sams"))).toBe("not_shared");
    expect((await svc.listProjects(member.id)).map((p) => p.slug)).toEqual(["sams"]);
    expect((await svc.listProjects(owner.id)).map((p) => p.slug).sort()).toEqual(["acme", "beta"]);
  });

  it("member slugs never collide", async () => {
    const { svc, owner, member } = await setup();
    await svc.createProject(member.id, { name: "Acme" });
    await svc.createProject(owner.id, { name: "Acme" });
    const page = await svc.getPage(owner.id, "acme", "overview.md");
    await svc.putPage(owner.id, "acme", "overview.md", "Ethan's acme\n", page.version);
    await svc.shareProjects(owner.id, ["acme"], member.id);
    const slugs = (await svc.listProjects(member.id)).map((p) => p.slug).sort();
    expect(slugs).toEqual(["acme", "acme-2"]);
    expect((await svc.getPage(member.id, "acme-2", "overview.md")).content).toBe("Ethan's acme\n");
    expect((await svc.getPage(member.id, "acme", "overview.md")).content).not.toBe("Ethan's acme\n");
    expect(await code(svc.createProject(member.id, { name: "Other", slug: "acme-2" }))).toBe("slug_taken");
    // The search result names the project by the slug the member uses.
    expect((await svc.search(member.id, "Ethan's")).map((r) => r.project)).toEqual(["acme-2"]);
  });

  it("deleting a shared project rescues the member's notes", async () => {
    const { svc, owner, member } = await setup();
    await svc.createProject(owner.id, { name: "Acme idea" });
    await svc.shareProjects(owner.id, ["acme-idea"], member.id);
    await privateNote("acme-idea", owner.id, member.id, "me/thoughts.md", ["first thought\n", "second thought\n"]);
    await privateNote("acme-idea", owner.id, owner.id, "me/owner.md", ["mine\n"]);

    const affected = await svc.deleteProject(owner.id, "acme-idea");
    expect(affected).toMatchObject([{ memberId: member.id, projectName: "Acme idea" }]);

    const mine = await svc.listProjects(member.id);
    expect(mine.map((p) => p.name)).toEqual(["Acme idea (my notes)"]);
    expect(mine[0]!.sharing).toBeNull();
    const slug = mine[0]!.slug;
    expect((await svc.getPage(member.id, slug, "thoughts.md")).content).toBe("second thought\n");
    const history = await svc.listRevisions(member.id, slug, "thoughts.md");
    expect(history.map((r) => r.version)).toEqual([2, 1]);
    expect((await svc.getRevision(member.id, slug, "thoughts.md", 1)).revision.content).toBe("first thought\n");
    // The owner's own private note went with the project; nothing of theirs moved.
    expect(await svc.listProjects(owner.id)).toEqual([]);
  });

  it("unshare and leave rescue the leaving person's notes", async () => {
    const { svc, owner, member } = await setup();
    await svc.createProject(owner.id, { name: "Acme" });
    await svc.shareProjects(owner.id, ["acme"], member.id);
    await privateNote("acme", owner.id, member.id, "me/plan.md", ["sam's plan\n"]);
    const { rescued } = await svc.unshare(owner.id, "acme");
    expect(rescued).toBe("acme-my-notes");
    expect((await svc.getPage(member.id, "acme-my-notes", "plan.md")).content).toBe("sam's plan\n");
    const left = await t.db.query("SELECT 1 FROM pages WHERE private_to = $1", [member.id]);
    expect(left).toEqual([]);

    await svc.shareProjects(owner.id, ["acme"], member.id);
    await privateNote("acme", owner.id, member.id, "me/plan.md", ["again\n"]);
    const out = await svc.leave(member.id, "acme");
    expect(out.rescued).toBe("acme-my-notes-2");
  });

  it("the owner's account deletion rescues members' notes and reports them", async () => {
    const { svc, owner, member } = await setup();
    await svc.createProject(owner.id, { name: "Acme" });
    await svc.createProject(owner.id, { name: "Quiet" });
    await svc.shareProjects(owner.id, ["acme"], member.id);
    await privateNote("acme", owner.id, member.id, "me/thoughts.md", ["keep me\n"]);

    const affected = await svc.prepareAccountDeletion(owner.id);
    expect(affected).toMatchObject({ members: [{ memberId: member.id, projectName: "Acme" }], left: [] });
    await deleteUser(t.db, owner.id);

    const mine = await svc.listProjects(member.id);
    expect(mine.map((p) => p.name)).toEqual(["Acme (my notes)"]);
    expect((await svc.getPage(member.id, mine[0]!.slug, "thoughts.md")).content).toBe("keep me\n");
  });

  it("with sharing off nothing about members is consulted", async () => {
    t = await makeTestApp();
    expect(t.config.sharing).toBe(false);
    const member = (await addUser(t, "sam@example.com")).user;
    await befriend(t.user, member);
    const on = createService(t.db, loadLayout(), t.config.limits, { sharing: true });
    const off = createService(t.db, loadLayout(), t.config.limits, { sharing: false });
    await off.createProject(t.user.id, { name: "Acme" });
    expect(await code(off.shareProjects(t.user.id, ["acme"], member.id))).toBe("not_found");
    // A membership made while sharing was on gives nothing once it is off.
    await on.shareProjects(t.user.id, ["acme"], member.id);
    expect(await code(off.getProject(member.id, "acme"))).toBe("not_found");
    expect(await off.listProjects(member.id)).toEqual([]);
    expect("sharing" in (await off.listProjects(t.user.id))[0]!).toBe(false);
  });
});
