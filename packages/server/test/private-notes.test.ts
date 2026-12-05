import { afterEach, describe, expect, it } from "vitest";
import { createService, type Service } from "../src/service/projects.js";
import { createCollaboratorsService } from "../src/service/collaborators.js";
import { loadLayout } from "../src/content/layout.js";
import { setDisplayName, type User } from "../src/auth/users.js";
import { AppError } from "../src/service/errors.js";
import { addUser, makeTestApp, type TestApp } from "./helpers.js";

let t: TestApp;
afterEach(async () => t?.close());

async function failure(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof AppError) return e;
    throw e;
  }
  throw new Error("expected an AppError");
}

/** Ethan (the app's user) owns "acme" and shares it with Sam. Sharing is on. */
async function setup(env: Record<string, string> = {}): Promise<{ svc: Service; owner: User; member: User }> {
  t = await makeTestApp({ ANYWHERE_SHARING: "on", ...env });
  const svc = createService(t.db, loadLayout(), t.config.limits, { sharing: true });
  const owner = t.user;
  const member = (await addUser(t, "sam@example.com")).user;
  await setDisplayName(t.db, owner.id, "Ethan");
  await setDisplayName(t.db, member.id, "Sam");
  const collab = createCollaboratorsService(t.db);
  const { id } = await collab.request(owner.id, member.email);
  await collab.accept(member.id, id);
  await svc.createProject(owner.id, { name: "Acme", slug: "acme" });
  await svc.shareProjects(owner.id, ["acme"], member.id);
  return { svc, owner, member };
}

/**
 * Each person's storage counter against what they actually hold: shared pages count against the
 * project's owner, private notes against the person they are private to.
 */
async function storageIsRight(...users: User[]): Promise<void> {
  for (const u of users) {
    const [row] = await t.db.query<{ counter: string; actual: string }>(
      `SELECT u.storage_bytes AS counter,
              COALESCE((SELECT sum(p.size) FROM pages p JOIN projects pr ON pr.id = p.project_id
                         WHERE COALESCE(p.private_to, pr.user_id) = u.id), 0)
            + COALESCE((SELECT sum(r.size) FROM revisions r JOIN pages p ON p.id = r.page_id JOIN projects pr ON pr.id = p.project_id
                         WHERE COALESCE(p.private_to, pr.user_id) = u.id), 0) AS actual
         FROM users u WHERE u.id = $1`,
      [u.id],
    );
    expect({ user: u.email, bytes: Number(row!.counter) }).toEqual({ user: u.email, bytes: Number(row!.actual) });
  }
}

async function bytesOf(svc: Service, u: User): Promise<number> {
  return (await svc.usage(u.id)).bytes;
}

async function exported(svc: Service, userId: string, slug: string, word = "\0"): Promise<string[]> {
  const paths: string[] = [];
  for await (const p of svc.iteratePages(userId, slug, 3)) {
    expect(p.content).not.toContain(word);
    paths.push(p.path);
  }
  return paths;
}

describe("private notes", () => {
  it("on a shared project a write without for is refused and nothing is saved", async () => {
    const { svc, owner, member } = await setup();
    const before = await svc.getProject(owner.id, "acme");

    const put = await failure(svc.putPage(owner.id, "acme", "topics/x.md", "hello\n", 0));
    expect(put.status).toBe(422);
    expect(put.code).toBe("choose_audience");
    expect(put.message).toBe(
      'This project is shared with Sam. Say for: "shared" to write where they can see it, or for: "me" for your private notes.',
    );
    const byMember = await failure(svc.putPage(member.id, "acme", "topics/x.md", "hello\n", 0));
    expect(byMember.code).toBe("choose_audience");
    expect(byMember.message).toBe(
      'This project is shared with Ethan. Say for: "shared" to write where they can see it, or for: "me" for your private notes.',
    );
    expect((await failure(svc.appendPage(member.id, "acme", "log.md", "more\n"))).code).toBe("choose_audience");
    const plan = before.pages.find((p) => p.path === "plan.md")!;
    expect((await failure(svc.putPage(owner.id, "acme", "plan.md", "changed\n", plan.version))).code).toBe("choose_audience");
    await svc.putPage(owner.id, "acme", "topics/gone.md", "x\n", 0, null, { for: "shared" });
    expect((await failure(svc.deletePage(owner.id, "acme", "topics/gone.md", 1))).code).toBe("choose_audience");
    expect((await failure(svc.putPage(owner.id, "acme", "topics/x.md", "x\n", 0, null, { for: "everyone" as "me" }))).code).toBe(
      "invalid_body",
    );

    const after = await svc.getProject(owner.id, "acme");
    const versions = (pages: { path: string; version: number }[]) => pages.map((p) => `${p.path}@${p.version}`).sort();
    expect(versions(after.pages)).toEqual([...versions(before.pages), "topics/gone.md@1"].sort());
    expect((await svc.getPage(owner.id, "acme", "log.md")).version).toBe(1);
    await storageIsRight(owner, member);
  });

  it("for me writes a private note only its author sees", async () => {
    const { svc, owner, member } = await setup();
    const ownerBefore = await bytesOf(svc, owner);
    const memberBefore = await bytesOf(svc, member);

    const meta = await svc.putPage(member.id, "acme", "thoughts.md", "Ethan is slow to reply\n", 0, "token:test", { for: "me" });
    expect(meta.path).toBe("me/thoughts.md");
    expect(meta.private).toBe(true);
    expect((await svc.getPage(member.id, "acme", "me/thoughts.md")).content).toBe("Ethan is slow to reply\n");
    expect((await svc.getProject(member.id, "acme")).pages.find((p) => p.path === "me/thoughts.md")?.private).toBe(true);
    expect((await svc.getProject(member.id, "acme")).pages.find((p) => p.path === "plan.md")?.private).toBe(false);
    // The private note counts against Sam, not against the owner of the project.
    expect(await bytesOf(svc, owner)).toBe(ownerBefore);
    expect(await bytesOf(svc, member)).toBeGreaterThan(memberBefore);

    // A me/ path with for: "me" is the same note.
    const appended = await svc.appendPage(member.id, "acme", "me/thoughts.md", "but kind\n", null, { for: "me" });
    expect(appended.version).toBe(2);
    await svc.putPage(member.id, "acme", "thoughts.md", "rewritten\n", 2, null, { for: "me" });
    expect((await svc.getPage(member.id, "acme", "me/thoughts.md")).content).toBe("rewritten\n");

    expect((await failure(svc.getPage(owner.id, "acme", "me/thoughts.md"))).status).toBe(404);
    expect((await svc.getProject(owner.id, "acme")).pages.some((p) => p.path.startsWith("me/"))).toBe(false);

    // A shared write by the member counts against the owner.
    const ownerMid = await bytesOf(svc, owner);
    await svc.putPage(member.id, "acme", "topics/shared.md", "for both\n", 0, null, { for: "shared" });
    expect(await bytesOf(svc, owner)).toBeGreaterThan(ownerMid);
    expect((await svc.getPage(owner.id, "acme", "topics/shared.md")).private).toBe(false);

    // Deleting the private note gives its bytes back to the member.
    await svc.deletePage(member.id, "acme", "thoughts.md", 3, null, { for: "me" });
    expect((await failure(svc.getPage(member.id, "acme", "me/thoughts.md"))).status).toBe(404);
    expect(await bytesOf(svc, member)).toBe(memberBefore);
    await storageIsRight(owner, member);
  });

  it("two people's private notes with the same name stay separate", async () => {
    const { svc, owner, member } = await setup();
    await svc.putPage(owner.id, "acme", "plan.md", "ethan's own plan\n", 0, null, { for: "me" });
    await svc.putPage(member.id, "acme", "plan.md", "sam's own plan\n", 0, null, { for: "me" });
    expect((await svc.getPage(owner.id, "acme", "me/plan.md")).content).toBe("ethan's own plan\n");
    expect((await svc.getPage(member.id, "acme", "me/plan.md")).content).toBe("sam's own plan\n");
    // The shared plan.md is untouched.
    expect((await svc.getPage(owner.id, "acme", "plan.md")).version).toBe(1);
    expect((await svc.getPage(member.id, "acme", "plan.md")).private).toBe(false);

    await svc.putPage(member.id, "acme", "me/plan.md", "sam's plan, again\n", 1, null, { for: "me" });
    expect((await svc.getPage(owner.id, "acme", "me/plan.md")).content).toBe("ethan's own plan\n");
    expect(await svc.listRevisions(owner.id, "acme", "me/plan.md")).toHaveLength(1);
    expect(await svc.listRevisions(member.id, "acme", "me/plan.md")).toHaveLength(2);
    await storageIsRight(owner, member);
  });

  it("private notes are unreachable by every path", async () => {
    const { svc, owner, member } = await setup();
    // A shared page, so the other side has something to find.
    await svc.putPage(owner.id, "acme", "topics/open.md", "visible pelican\n", 0, null, { for: "shared" });

    const cases: [User, User, string, string][] = [
      [owner, member, "zebrafish", "plan.md"],
      [member, owner, "axolotl", "diary.md"],
    ];
    for (const [author, other, word, name] of cases) {
      const actor = `token:${word}`;
      await svc.putPage(author.id, "acme", name, `first ${word} draft\n`, 0, actor, { for: "me" });
      await svc.putPage(author.id, "acme", `me/${name}`, `second ${word} draft\n`, 1, actor, { for: "me" });
      const path = `me/${name}`;
      // The author sees it everywhere.
      expect((await svc.getPage(author.id, "acme", path)).content).toContain(word);
      expect((await svc.search(author.id, word)).map((r) => r.path)).toEqual([path]);
      expect(await exported(svc, author.id, "acme")).toContain(path);

      // The other person by every path, by name and by guessing versions.
      expect((await failure(svc.getPage(other.id, "acme", path))).status).toBe(404);
      expect((await failure(svc.listRevisions(other.id, "acme", path))).status).toBe(404);
      for (const v of [1, 2, 3]) expect((await failure(svc.getRevision(other.id, "acme", path, v))).status).toBe(404);
      expect(await svc.search(other.id, word)).toEqual([]);
      expect(await svc.search(other.id, word, "acme")).toEqual([]);
      expect((await svc.search(other.id, "pelican")).map((r) => r.path)).toEqual(["topics/open.md"]);
      // (In the second round the owner has their own note from the first, which they do see.)
      const paths = await exported(svc, other.id, "acme", word);
      expect(paths).toContain("topics/open.md");
      expect(paths).not.toContain(path);
      const size = await svc.exportSize(other.id, "acme");
      expect(size.pages).toBe(paths.length);
      const resume = await svc.resume(other.id, "acme");
      expect(resume.recent.some((r) => r.path === path)).toBe(false);
      expect(JSON.stringify(resume)).not.toContain(word);
      const activity = await svc.recentActivity(other.id);
      expect(activity.some((a) => a.path === path || a.actor === actor)).toBe(false);
      const sidebar = await svc.getProjectPages(other.id, "acme");
      expect(sidebar.pages.some((p) => p.path === path)).toBe(false);
      expect((await svc.getProject(other.id, "acme")).pages.some((p) => p.path === path)).toBe(false);
      const withOverview = await svc.getProjectWithOverview(other.id, "acme");
      expect(withOverview.pages.some((p) => p.path === path)).toBe(false);
      expect(JSON.stringify(withOverview)).not.toContain(word);
      const [summary] = await svc.listProjectSummaries(other.id);
      expect(summary!.lastActor).not.toBe(actor);
      expect(summary!.pages).toBe(paths.length);

      // Writes cannot reach it either: the other person's own me/plan.md does not exist.
      const put = await failure(svc.putPage(other.id, "acme", path, "overwrite\n", 2, null, { for: "me" }));
      expect(put.code).toBe("version_conflict");
      expect(put.extra).toEqual({ current: null });
      expect((await failure(svc.appendPage(other.id, "acme", path, "more\n", null, { for: "me" }))).status).toBe(404);
      expect((await failure(svc.deletePage(other.id, "acme", path, 2, null, { for: "me" }))).status).toBe(404);
      expect((await failure(svc.putPage(other.id, "acme", path, "x\n", 0, null, { for: "shared" }))).code).toBe("invalid_path");
      expect((await failure(svc.movePrivateToShared(other.id, "acme", path))).status).toBe(404);
      expect((await svc.getPage(author.id, "acme", path)).content).toBe(`second ${word} draft\n`);
    }
    await storageIsRight(owner, member);
  });

  it("private notes stay private after unshare and re-share", async () => {
    const { svc, owner, member } = await setup();
    await svc.putPage(owner.id, "acme", "secret.md", "owner only\n", 0, null, { for: "me" });
    await svc.putPage(member.id, "acme", "mine.md", "sam only\n", 0, null, { for: "me" });
    const memberBytes = await bytesOf(svc, member);

    const { rescued } = await svc.unshare(owner.id, "acme");
    expect(rescued).toBeTruthy();
    // Sam's note moved into a project of Sam's own, and still counts against Sam.
    expect((await svc.getPage(member.id, rescued!, "mine.md")).content).toBe("sam only\n");
    expect(await bytesOf(svc, member)).toBe(memberBytes);
    // The owner's note is still private on the unshared project.
    const own = await svc.getPage(owner.id, "acme", "me/secret.md");
    expect(own.private).toBe(true);
    await storageIsRight(owner, member);

    await svc.shareProjects(owner.id, ["acme"], member.id);
    expect((await failure(svc.getPage(member.id, "acme", "me/secret.md"))).status).toBe(404);
    expect((await svc.getProject(member.id, "acme")).pages.some((p) => p.path.startsWith("me/"))).toBe(false);
    expect(await svc.search(member.id, "owner")).toEqual([]);
    await storageIsRight(owner, member);
  });

  it("moving a private note to shared starts a new page without its private history", async () => {
    const { svc, owner, member } = await setup();
    await svc.putPage(member.id, "acme", "draft.md", "rough idea\n", 0, null, { for: "me" });
    await svc.putPage(member.id, "acme", "draft.md", "better idea\n", 1, null, { for: "me" });
    const ownerBefore = await bytesOf(svc, owner);

    const moved = await svc.movePrivateToShared(member.id, "acme", "me/draft.md");
    expect(moved.path).toBe("draft.md");
    expect(moved.version).toBe(1);
    expect(moved.private).toBe(false);
    expect((await svc.getPage(owner.id, "acme", "draft.md")).content).toBe("better idea\n");
    const history = await svc.listRevisions(owner.id, "acme", "draft.md");
    expect(history).toHaveLength(1);
    expect((await failure(svc.getRevision(owner.id, "acme", "draft.md", 2))).status).toBe(404);
    expect((await failure(svc.getPage(member.id, "acme", "me/draft.md"))).status).toBe(404);
    expect(JSON.stringify(await svc.search(owner.id, "rough"))).toBe("[]");
    // The shared page counts against the owner now.
    expect(await bytesOf(svc, owner)).toBeGreaterThan(ownerBefore);
    const events = await t.db.query<{ kind: string; user_id: string; path: string }>(
      "SELECT kind, user_id, path FROM project_events WHERE kind = 'moved_to_shared'",
    );
    expect(events).toEqual([{ kind: "moved_to_shared", user_id: member.id, path: "draft.md" }]);
    await storageIsRight(owner, member);

    // A shared page already at that path is never overwritten.
    await svc.putPage(member.id, "acme", "draft.md", "another\n", 0, null, { for: "me" });
    const exists = await failure(svc.movePrivateToShared(member.id, "acme", "me/draft.md"));
    expect([exists.status, exists.code]).toEqual([409, "exists"]);
    expect((await svc.getPage(member.id, "acme", "me/draft.md")).content).toBe("another\n");
    expect((await failure(svc.movePrivateToShared(member.id, "acme", "draft.md"))).code).toBe("invalid_path");
    await storageIsRight(owner, member);
  });

  it("a private note path is me/ once: me/me/ is refused by write, move and so never reaches a rescue", async () => {
    const { svc, owner, member } = await setup();
    for (const opts of [{ for: "me" as const }, { for: "shared" as const }]) {
      expect((await failure(svc.putPage(member.id, "acme", "me/me/x.md", "x\n", 0, null, opts))).code).toBe("invalid_path");
    }
    expect((await failure(svc.putPage(member.id, "acme", "me/x.md", "x\n", 0, null, { for: "shared" }))).code).toBe("invalid_path");
    expect((await failure(svc.getPage(member.id, "acme", "me/me/x.md"))).code).toBe("invalid_path");
    expect((await failure(svc.movePrivateToShared(member.id, "acme", "me/me/x.md"))).code).toBe("invalid_path");
    // me/x.md with for: "me" is the note x.md, never me/me/x.md.
    expect((await svc.putPage(member.id, "acme", "me/x.md", "x\n", 0, null, { for: "me" })).path).toBe("me/x.md");
    await svc.putPage(member.id, "acme", "topics/y.md", "y\n", 0, null, { for: "me" });
    // Moving gives a shared path that is never under me/.
    expect((await svc.movePrivateToShared(member.id, "acme", "me/x.md")).path).toBe("x.md");

    const { rescued } = await svc.unshare(owner.id, "acme");
    const pages = (await svc.getProject(member.id, rescued!)).pages.map((p) => p.path);
    expect(pages).toContain("topics/y.md");
    expect(pages.filter((p) => p.startsWith("me/"))).toEqual([]);
    const shared = await t.db.query("SELECT path FROM pages WHERE private_to IS NULL AND path LIKE 'me/%'");
    expect(shared).toEqual([]);
    await storageIsRight(owner, member);
  });

  it("history pruning gives private bytes back to the note's author", async () => {
    const { svc, owner, member } = await setup({ ANYWHERE_REVISIONS_KEPT: "2" });
    let v = 0;
    for (const text of ["one\n", "two two\n", "three three three\n", "four\n"]) {
      v = (await svc.putPage(member.id, "acme", "notes.md", text, v, null, { for: "me" })).version;
    }
    expect(await svc.listRevisions(member.id, "acme", "me/notes.md")).toHaveLength(2);
    await storageIsRight(owner, member);
  });

  it("writing or deleting a private note does not move the project's updated time", async () => {
    const { svc, owner, member } = await setup();
    const updatedAt = async () => (await svc.listProjects(member.id)).find((p) => p.name === "Acme")!.updatedAt;
    const before = await updatedAt();
    await new Promise((r) => setTimeout(r, 5));
    await svc.putPage(owner.id, "acme", "me/quiet.md", "one\n", 0, "web", { for: "me" });
    await svc.putPage(owner.id, "acme", "me/quiet.md", "two\n", 1, "web", { for: "me" });
    await svc.appendPage(owner.id, "acme", "me/quiet.md", "three\n", "web", { for: "me" });
    await svc.deletePage(owner.id, "acme", "me/quiet.md", 3, "web", { for: "me" });
    expect(await updatedAt()).toBe(before);
    await svc.putPage(owner.id, "acme", "topics/open.md", "seen\n", 0, "web", { for: "shared" });
    expect(await updatedAt()).not.toBe(before);
  });

  it("unshared projects need no for", async () => {
    t = await makeTestApp({ ANYWHERE_SHARING: "on" });
    const svc = createService(t.db, loadLayout(), t.config.limits, { sharing: true });
    await svc.createProject(t.user.id, { name: "Solo", slug: "solo" });
    const meta = await svc.putPage(t.user.id, "solo", "topics/a.md", "hello\n", 0);
    expect(meta.private).toBe(false);
    await svc.appendPage(t.user.id, "solo", "topics/a.md", "more\n");
    await svc.deletePage(t.user.id, "solo", "topics/a.md", 2);
    // Private notes can be kept before a project is ever shared.
    const mine = await svc.putPage(t.user.id, "solo", "later.md", "just me\n", 0, null, { for: "me" });
    expect([mine.path, mine.private]).toEqual(["me/later.md", true]);
    await storageIsRight(t.user);
    await t.close();

    // With sharing off there is no for at all, and pages look as they always have.
    t = await makeTestApp();
    const off = createService(t.db, loadLayout(), t.config.limits);
    await off.createProject(t.user.id, { name: "Solo", slug: "solo" });
    const plain = await off.putPage(t.user.id, "solo", "topics/a.md", "hello\n", 0);
    expect(plain).not.toHaveProperty("private");
    expect((await failure(off.putPage(t.user.id, "solo", "topics/b.md", "x\n", 0, null, { for: "me" }))).code).toBe("invalid_body");
    expect((await failure(off.putPage(t.user.id, "solo", "topics/b.md", "x\n", 0, null, { for: "shared" }))).code).toBe("invalid_body");
    // A me/ page is an ordinary page with sharing off, as it always was, and three segments are still refused.
    const mePage = await off.putPage(t.user.id, "solo", "me/x.md", "plain\n", 0);
    expect(mePage.path).toBe("me/x.md");
    expect(mePage).not.toHaveProperty("private");
    expect((await off.getPage(t.user.id, "solo", "me/x.md")).content).toBe("plain\n");
    // Stored as the owner's own note, so it stays theirs if sharing is turned on later.
    expect(await t.db.query("SELECT private_to FROM pages WHERE path = 'me/x.md'")).toEqual([{ private_to: t.user.id }]);
    expect((await failure(off.putPage(t.user.id, "solo", "me/topics/x.md", "x\n", 0))).code).toBe("invalid_path");
    await storageIsRight(t.user);
  });
});
