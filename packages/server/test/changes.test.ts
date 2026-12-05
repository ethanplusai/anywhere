import { afterEach, describe, expect, it } from "vitest";
import { createService, type Service } from "../src/service/projects.js";
import { createCollaboratorsService } from "../src/service/collaborators.js";
import { loadLayout } from "../src/content/layout.js";
import { deleteUser, setDisplayName, type User } from "../src/auth/users.js";
import { AppError } from "../src/service/errors.js";
import { addUser, BASE, csrfFrom, makeTestApp, type TestApp } from "./helpers.js";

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
async function setup(): Promise<{ svc: Service; owner: User; member: User; memberCookie: string }> {
  t = await makeTestApp({ ANYWHERE_SHARING: "on" });
  const svc = createService(t.db, loadLayout(), t.config.limits, { sharing: true });
  const owner = t.user;
  const { user: member, cookie: memberCookie } = await addUser(t, "sam@example.com");
  await setDisplayName(t.db, owner.id, "Ethan");
  await setDisplayName(t.db, member.id, "Sam");
  const collab = createCollaboratorsService(t.db);
  const { id } = await collab.request(owner.id, member.email);
  await collab.accept(member.id, id);
  await svc.createProject(owner.id, { name: "Acme", slug: "acme" });
  await svc.shareProjects(owner.id, ["acme"], member.id);
  return { svc, owner, member, memberCookie };
}

/**
 * PGlite's clock has millisecond resolution (Postgres has microseconds), so two steps can share a
 * time. Tests that care about order wait a moment between steps.
 */
const tick = () => new Promise((resolve) => setTimeout(resolve, 3));
const SHARED = { for: "shared" } as const;
const ME = { for: "me" } as const;

describe("who changed what", () => {
  it("each version records the person and the agent", async () => {
    const { svc, owner, member } = await setup();
    await svc.putPage(member.id, "acme", "plan.md", "# Plan\n\nSam's plan\n", 1, "app:ChatGPT", SHARED);
    const [latest, first] = await svc.listRevisions(owner.id, "acme", "plan.md");
    expect(latest).toMatchObject({ version: 2, person: "Sam", actor: "app:ChatGPT" });
    // Made by the owner when the project was created.
    expect(first).toMatchObject({ version: 1, person: "Ethan" });
    expect((await svc.getRevision(owner.id, "acme", "plan.md", 2)).revision).toMatchObject({ person: "Sam", actor: "app:ChatGPT" });

    const recent = (await svc.resume(owner.id, "acme")).recent[0]!;
    expect(recent).toMatchObject({ path: "plan.md", version: 2, person: "Sam", actor: "app:ChatGPT" });
    const activity = (await svc.recentActivity(owner.id))[0]!;
    expect(activity).toMatchObject({ path: "plan.md", version: 2, person: "Sam", actor: "app:ChatGPT" });

    // Revisions from before people were recorded are the owner's.
    await t.db.query("UPDATE revisions SET user_id = NULL, person_name = NULL");
    expect((await svc.listRevisions(member.id, "acme", "plan.md"))[0]).toMatchObject({ person: "Ethan", actor: "app:ChatGPT" });
  });

  it("a run of appends is one version per person, so nobody's line is credited to someone else", async () => {
    const { svc, owner, member } = await setup();
    await svc.appendPage(member.id, "acme", "log.md", "- Sam's line\n", "app:ChatGPT", SHARED);
    await svc.appendPage(member.id, "acme", "log.md", "- Sam again\n", "app:ChatGPT", SHARED);
    await svc.appendPage(owner.id, "acme", "log.md", "- Ethan's line\n", "web", SHARED);
    const history = await svc.listRevisions(owner.id, "acme", "log.md");
    expect(history.map((r) => `${r.version} ${r.via} ${r.person}`)).toEqual(["4 append Ethan", "3 append Sam", "1 write Ethan"]);
  });

  it("restoring records who restored", async () => {
    const { svc, owner, member } = await setup();
    await svc.putPage(owner.id, "acme", "ideas.md", "# Ideas\n\n- a bad idea\n", 1, "web", SHARED);
    const meta = await svc.restorePage(member.id, "acme", "ideas.md", 1, "app:Claude", SHARED);
    expect(meta.version).toBe(3);
    const page = await svc.getPage(owner.id, "acme", "ideas.md");
    expect(page.content).not.toContain("bad idea");
    expect(page.content).toBe((await svc.getRevision(owner.id, "acme", "ideas.md", 1)).revision.content);
    const [latest] = await svc.listRevisions(owner.id, "acme", "ideas.md");
    expect(latest).toMatchObject({ version: 3, via: "restore", person: "Sam", actor: "app:Claude" });

    // On a shared project restore needs for, like every write.
    expect((await failure(svc.restorePage(member.id, "acme", "ideas.md", 1, null))).code).toBe("choose_audience");
    // A version that is not kept is a 404.
    expect((await failure(svc.restorePage(member.id, "acme", "ideas.md", 9, null, SHARED))).status).toBe(404);

    // A private note restores as the author's own note, and only they can restore it.
    await svc.putPage(member.id, "acme", "draft.md", "one\n", 0, null, ME);
    await svc.putPage(member.id, "acme", "me/draft.md", "two\n", 1, null, ME);
    const back = await svc.restorePage(member.id, "acme", "draft.md", 1, "web", ME);
    expect(back).toMatchObject({ path: "me/draft.md", version: 3, private: true });
    expect((await svc.getPage(member.id, "acme", "me/draft.md")).content).toBe("one\n");
    expect((await failure(svc.restorePage(owner.id, "acme", "me/draft.md", 1, null, ME))).status).toBe(404);

    // With the version the person last saw, a page that changed since is a conflict and nothing is written.
    const stale = await failure(svc.restorePage(member.id, "acme", "ideas.md", 1, null, { ...SHARED, baseVersion: 2 }));
    expect(stale.code).toBe("version_conflict");
    expect((stale.extra as { current: { person: string } }).current.person).toBe("Sam");
    expect((await svc.getPage(owner.id, "acme", "ideas.md")).version).toBe(3);
  });

  it("the browser restores a shared page as shared and a private note as private", async () => {
    const { svc, owner, member, memberCookie: cookie } = await setup();
    await svc.putPage(owner.id, "acme", "ideas.md", "# Ideas\n\n- a bad idea\n", 1, "web", SHARED);
    await svc.putPage(member.id, "acme", "draft.md", "one\n", 0, null, ME);
    await svc.putPage(member.id, "acme", "me/draft.md", "two\n", 1, null, ME);
    const history = await (await t.fetch("/projects/acme/history/ideas.md?v=1", { headers: { cookie } })).text();
    const restore = (path: string, baseVersion: string) =>
      t.fetch(`/projects/acme/restore/1/${path}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE, cookie },
        body: new URLSearchParams({ _csrf: csrfFrom(history), baseVersion }).toString(),
        redirect: "manual",
      });

    const shared = await restore("ideas.md", "2");
    expect(shared.headers.get("location")).toBe("/projects/acme/pages/ideas.md?done=restored");
    expect(await svc.getPage(owner.id, "acme", "ideas.md")).toMatchObject({ version: 3, private: false });
    expect((await svc.listRevisions(owner.id, "acme", "ideas.md"))[0]).toMatchObject({ via: "restore", person: "Sam", actor: "web" });

    const mine = await restore("me/draft.md", "2");
    expect(mine.headers.get("location")).toBe("/projects/acme/pages/me/draft.md?done=restored");
    expect(await svc.getPage(member.id, "acme", "me/draft.md")).toMatchObject({ version: 3, private: true, content: "one\n" });

    // A page that changed since goes back to its history, unchanged.
    const late = await restore("ideas.md", "2");
    expect(late.headers.get("location")).toBe("/projects/acme/history/ideas.md?v=1");
    expect((await svc.getPage(owner.id, "acme", "ideas.md")).version).toBe(3);
  });

  it("Changes lists both people's edits and sharing events newest first, without anyone else's private notes", async () => {
    const { svc, owner, member } = await setup();
    await svc.putPage(owner.id, "acme", "topics/a.md", "a\n", 0, "web", SHARED);
    await tick();
    await svc.appendPage(member.id, "acme", "log.md", "- 2026-12-05 hello\n", "app:ChatGPT", SHARED);
    await tick();
    await svc.putPage(member.id, "acme", "secret.md", "sam only\n", 0, "app:ChatGPT", ME);
    await tick();
    await svc.putPage(owner.id, "acme", "mine.md", "ethan only\n", 0, "web", ME);
    await tick();
    await svc.restorePage(owner.id, "acme", "log.md", 1, "web", SHARED);
    await tick();
    await svc.putPage(member.id, "acme", "idea.md", "becomes shared\n", 0, "web", ME);
    await tick();
    await svc.movePrivateToShared(member.id, "acme", "me/idea.md", "web");
    await tick();
    await svc.deletePage(owner.id, "acme", "topics/a.md", 1, "web", SHARED);
    await tick();

    const forMember = await svc.listChanges(member.id, "acme");
    const line = (c: { person: string | null; kind: string; path: string | null }) => `${c.person} ${c.kind} ${c.path ?? "-"}`;
    // Deleting a page drops its earlier versions (as today), so topics/a.md and me/idea.md show only their deletion.
    expect([forMember[0]!, ...forMember.slice(4, 8)].map(line)).toEqual([
      "Ethan delete topics/a.md",
      "Ethan restore log.md",
      "Sam write me/secret.md",
      "Sam append log.md",
      "Ethan shared -",
    ]);
    // A move is one step: the shared page, the note's deletion and the event happen together.
    expect(forMember.slice(1, 4).map(line).sort()).toEqual(["Sam delete me/idea.md", "Sam moved_to_shared idea.md", "Sam write idea.md"]);
    expect(forMember.find((c) => c.kind === "append")).toMatchObject({ actor: "app:ChatGPT", version: 2 });
    expect(forMember.find((c) => c.kind === "shared")).toMatchObject({ person: "Ethan", path: null, version: null });
    expect(forMember.some((c) => c.path === "me/mine.md")).toBe(false);
    const times = forMember.map((c) => c.at);
    expect([...times].sort().reverse()).toEqual(times);

    const forOwner = await svc.listChanges(owner.id, "acme");
    expect(forOwner.some((c) => c.path === "me/secret.md" || c.path === "me/idea.md")).toBe(false);
    expect(forOwner.some((c) => c.path === "me/mine.md")).toBe(true);
    expect(forOwner.some((c) => c.kind === "moved_to_shared" && c.path === "idea.md")).toBe(true);
    expect(JSON.stringify(forOwner)).not.toContain("secret");

    // A limit and a cursor page through it.
    const two = await svc.listChanges(member.id, "acme", { limit: 2 });
    expect(two).toEqual(forMember.slice(0, 2));
    const older = await svc.listChanges(member.id, "acme", { before: forMember[4]!.cursor });
    expect(older[0]).toEqual(forMember[5]);
    expect((await failure(svc.listChanges(member.id, "acme", { before: "not a time" }))).code).toBe("invalid_body");

    // Someone who is not on the project sees nothing.
    const stranger = (await addUser(t, "stranger@example.com")).user;
    expect((await failure(svc.listChanges(stranger.id, "acme"))).status).toBe(404);
  });

  it("since you were last here shows only the other person's changes", async () => {
    const { svc, owner, member } = await setup();
    expect(await svc.sinceLastSeen(owner.id, "acme")).toEqual({ since: null, changes: [] });

    await svc.markSeen(owner.id, "acme");
    await tick();
    const seen = await svc.sinceLastSeen(owner.id, "acme");
    expect(seen.since).not.toBeNull();
    expect(seen.changes).toEqual([]);

    await svc.putPage(owner.id, "acme", "plan.md", "# Plan\n\nmine\n", 1, "web", SHARED);
    await tick();
    await svc.putPage(member.id, "acme", "decisions.md", "# Decisions\n\nhers\n", 1, "app:ChatGPT", SHARED);
    await tick();
    await svc.appendPage(member.id, "acme", "log.md", "- a line\n", "app:ChatGPT", SHARED);
    await tick();
    await svc.putPage(member.id, "acme", "private.md", "only sam\n", 0, "app:ChatGPT", ME);
    await tick();

    const since = await svc.sinceLastSeen(owner.id, "acme");
    expect(since.since).toBe(seen.since);
    expect(since.changes.map((c) => `${c.person} ${c.kind} ${c.path}`)).toEqual(["Sam append log.md", "Sam write decisions.md"]);
    expect((await svc.resume(owner.id, "acme")).since).toEqual(since);

    // Looking again starts the count over.
    await svc.markSeen(owner.id, "acme");
    await tick();
    expect((await svc.sinceLastSeen(owner.id, "acme")).changes).toEqual([]);

    // The member sees the owner's change after their own last look, and never their own.
    await svc.markSeen(member.id, "acme");
    await tick();
    await svc.putPage(owner.id, "acme", "ideas.md", "# Ideas\n\nnew\n", 1, "web", SHARED);
    await tick();
    await svc.putPage(owner.id, "acme", "notes.md", "only ethan\n", 0, "web", ME);
    await tick();
    expect((await svc.sinceLastSeen(member.id, "acme")).changes.map((c) => `${c.person} ${c.kind} ${c.path}`)).toEqual([
      "Ethan write ideas.md",
    ]);
  });

  it("a deleted member's changes stay theirs, marked account deleted, never the owner's", async () => {
    const { svc, owner, member } = await setup();
    await svc.markSeen(owner.id, "acme");
    await tick();
    await svc.putPage(member.id, "acme", "plan.md", "# Plan\n\nSam's plan\n", 1, "app:ChatGPT", SHARED);
    await svc.putPage(member.id, "acme", "topics/gone.md", "x\n", 0, "app:ChatGPT", SHARED);
    await svc.deletePage(member.id, "acme", "topics/gone.md", 1, "app:ChatGPT", SHARED);
    await svc.prepareAccountDeletion(member.id);
    await deleteUser(t.db, member.id);

    const gone = "Sam (account deleted)";
    expect((await svc.listRevisions(owner.id, "acme", "plan.md")).map((r) => r.person)).toEqual([gone, "Ethan"]);
    expect((await svc.getRevision(owner.id, "acme", "plan.md", 2)).revision.person).toBe(gone);
    const changes = await svc.listChanges(owner.id, "acme");
    expect(changes.find((c) => c.kind === "left")?.person).toBe(gone);
    expect(changes.filter((c) => c.version !== null).slice(0, 2).map((c) => `${c.person} ${c.kind} ${c.path}`)).toEqual([
      `${gone} delete topics/gone.md`,
      `${gone} write plan.md`,
    ]);
    expect((await svc.resume(owner.id, "acme")).recent[0]).toMatchObject({ path: "topics/gone.md", person: gone });
    expect((await svc.recentActivity(owner.id)).find((a) => a.path === "plan.md")?.person).toBe(gone);
    // Still someone else's change to the owner, so it is news to them.
    expect((await svc.sinceLastSeen(owner.id, "acme")).changes.filter((c) => c.path).map((c) => `${c.person} ${c.kind} ${c.path}`)).toEqual([
      `${gone} delete topics/gone.md`,
      `${gone} write plan.md`,
    ]);
    const err = await failure(svc.putPage(owner.id, "acme", "plan.md", "mine\n", 1));
    expect((err.extra as { current: { person: string } }).current.person).toBe(gone);
  });

  it("paging through Changes sees every entry once, even among entries made at the same instant", async () => {
    const { svc, owner, member } = await setup();
    // Each of these is one transaction, so its entries share one time: creating a project writes
    // every standard page at once, and a move writes the page, deletes the note and records the event.
    await svc.putPage(member.id, "acme", "idea.md", "moves\n", 0, "web", ME);
    await svc.movePrivateToShared(member.id, "acme", "me/idea.md", "web");
    await svc.createProject(owner.id, { name: "Other", slug: "other" });
    for (const [slug, viewer] of [["acme", member.id], ["other", owner.id]] as const) {
      const all = await svc.listChanges(viewer, slug);
      expect(all.length).toBeGreaterThan(3);
      expect(new Set(all.map((c) => c.at)).size).toBeLessThan(all.length);
      for (const size of [1, 2]) {
        const seen: string[] = [];
        let before: string | undefined;
        for (;;) {
          const page = await svc.listChanges(viewer, slug, { limit: size, ...(before ? { before } : {}) });
          seen.push(...page.map((c) => c.cursor));
          if (page.length < size) break;
          before = page[page.length - 1]!.cursor;
        }
        expect(seen).toEqual(all.map((c) => c.cursor));
      }
    }
  });

  it("limit is 1 to 50", async () => {
    const { svc, member } = await setup();
    expect(await svc.listChanges(member.id, "acme", { limit: 0 })).toHaveLength(1);
    expect(await svc.listChanges(member.id, "acme", { limit: -5 })).toHaveLength(1);
    expect(await svc.listChanges(member.id, "acme", { limit: 3 })).toHaveLength(3);
    for (let i = 0; i < 45; i++) await svc.putPage(member.id, "acme", `topics/p${i}.md`, `${i}\n`, 0, null, SHARED);
    expect(await svc.listChanges(member.id, "acme", { limit: 500 })).toHaveLength(50);
    expect(await svc.listChanges(member.id, "acme")).toHaveLength(50);
    for (const bad of ["not a cursor", Buffer.from(JSON.stringify(["2026-12-05", "x"])).toString("base64url")]) {
      expect((await failure(svc.listChanges(member.id, "acme", { before: bad }))).code).toBe("invalid_body");
    }
  });

  it("a conflict names who got there first", async () => {
    const { svc, owner, member } = await setup();
    await svc.putPage(member.id, "acme", "plan.md", "# Plan\n\nSam's\n", 1, "app:ChatGPT", SHARED);
    const err = await failure(svc.putPage(owner.id, "acme", "plan.md", "# Plan\n\nEthan's\n", 1, "web", SHARED));
    expect(err.code).toBe("version_conflict");
    const current = (err.extra as { current: { person: string; actor: string; version: number; content: string } }).current;
    expect(current).toMatchObject({ person: "Sam", actor: "app:ChatGPT", version: 2, content: "# Plan\n\nSam's\n" });

    await svc.putPage(owner.id, "acme", "topics/b.md", "b\n", 0, "web", SHARED);
    await svc.putPage(member.id, "acme", "topics/b.md", "b, by Sam\n", 1, "app:ChatGPT", SHARED);
    const del = await failure(svc.deletePage(owner.id, "acme", "topics/b.md", 1, "web", SHARED));
    expect((del.extra as { current: { person: string } }).current.person).toBe("Sam");
  });
});

describe("recent activity across projects", () => {
  it("covers owned and shared projects under the viewer's own slug, newest first, and nothing after leaving", async () => {
    const { svc, owner, member } = await setup();
    // Sam has a "beta" of his own, so Ethan's shared "beta" has another slug in his list.
    await svc.createProject(member.id, { name: "Sam's Beta", slug: "beta" });
    await svc.createProject(owner.id, { name: "Beta", slug: "beta" });
    await svc.createProject(owner.id, { name: "Old", slug: "old" });
    await svc.shareProjects(owner.id, ["beta", "old"], member.id);
    await tick();
    await svc.putPage(owner.id, "beta", "topics/a.md", "a\n", 0, "web", SHARED);
    await tick();
    await svc.putPage(member.id, "beta", "topics/mine.md", "his own\n", 0, "web");
    await tick();
    await svc.putPage(owner.id, "old", "topics/old.md", "old\n", 0, "web", SHARED);
    await tick();
    await svc.putPage(owner.id, "beta", "me/secret.md", "owner only\n", 0, "web", ME);
    const memberSlug = (await svc.listProjects(member.id)).find((p) => p.name === "Beta")!.slug;
    expect(memberSlug).not.toBe("beta");

    const before = await svc.recentActivity(member.id, 3);
    expect(before.map((a) => [a.project, a.path])).toEqual([
      ["old", "topics/old.md"],
      ["beta", "topics/mine.md"],
      [memberSlug, "topics/a.md"],
    ]);

    await svc.leave(member.id, "old");
    const after = await svc.recentActivity(member.id, 100);
    expect(after.some((a) => a.project === "old" || a.path === "topics/old.md")).toBe(false);
    expect(after.some((a) => a.path === "me/secret.md")).toBe(false);
    expect(after[0]).toMatchObject({ project: "beta", path: "topics/mine.md", projectName: "Sam's Beta", live: true });
    expect(after.filter((a) => a.project === "acme").length).toBeGreaterThan(0);
    // Times never go backwards down the list.
    const times = after.map((a) => a.createdAt);
    expect([...times].sort().reverse()).toEqual(times);

    const own = await svc.recentActivity(owner.id, 2);
    expect(own.map((a) => [a.project, a.path])).toEqual([
      ["beta", "me/secret.md"],
      ["old", "topics/old.md"],
    ]);
  });
});
