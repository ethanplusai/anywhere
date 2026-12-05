import { afterEach, describe, expect, it } from "vitest";
import { createSession, sessionCookieName } from "../src/auth/sessions.js";
import { setDisplayName, type User } from "../src/auth/users.js";
import { loadLayout } from "../src/content/layout.js";
import { createCollaboratorsService } from "../src/service/collaborators.js";
import { createService, type Service } from "../src/service/projects.js";
import { addUser, BASE, csrfFrom, makeTestApp, type TestApp } from "./helpers.js";

/*
 * Groups, "Shared with me", the label on shared projects, the Changes timeline and who-changed-what
 * in history and the editor, all in the browser. With sharing off there are groups and nothing else.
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
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
/** The visible words of a page: tags removed, entities for quotes left alone. */
const words = (htmlText: string) => htmlText.replace(/<(style|script)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
const SHARED = { for: "shared" } as const;
const ME = { for: "me" } as const;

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

/** Ethan (the app's user) and Sam, collaborators, with sharing on and Ethan's project "acme". */
async function world(env: Record<string, string> = { ANYWHERE_SHARING: "on" }): Promise<World> {
  t = await makeTestApp(env);
  const on = env.ANYWHERE_SHARING === "on";
  const svc = createService(t.db, loadLayout(), t.config.limits, { sharing: on });
  const owner = t.user;
  const sam = await addUser(t, "sam@example.com");
  await setDisplayName(t.db, owner.id, "Ethan");
  await setDisplayName(t.db, sam.user.id, "Sam");
  if (on) {
    const c = createCollaboratorsService(t.db);
    const { id } = await c.request(owner.id, sam.user.email);
    await c.accept(sam.user.id, id);
  }
  await svc.createProject(owner.id, { name: "Acme idea", slug: "acme" });
  return { svc, owner, member: sam.user, ownerCookie: await cookieFor(owner.id), samCookie: sam.cookie };
}

describe("the project list", () => {
  it("is grouped by group, ungrouped last", async () => {
    const w = await world();
    await w.svc.createProject(w.owner.id, { name: "Zed site", slug: "zed", group: "Beta Co" });
    await w.svc.createProject(w.owner.id, { name: "Aardvark app", slug: "aardvark", group: "Alpha Ltd" });
    const page = (await get("/projects", w.ownerCookie)).text;
    const headings = [...page.matchAll(/<h2 class="group-head">(.*?)<\/h2>/gs)].map((m) => words(m[1]!).trim());
    expect(headings).toEqual(["Alpha Ltd Share this group…", "Beta Co Share this group…", "No group"]);
    expect(page.indexOf("Aardvark app")).toBeLessThan(page.indexOf("Zed site"));
    expect(page.indexOf("Zed site")).toBeLessThan(page.indexOf("Acme idea"));
    expect(page).toContain('href="/share?group=Alpha%20Ltd"');
    expect(page).not.toContain("group=No%20group");
  });

  it("moves several projects to a group at once; members cannot regroup", async () => {
    const w = await world();
    await w.svc.createProject(w.owner.id, { name: "Two", slug: "two" });
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    await w.svc.createProject(w.member.id, { name: "Sam's own", slug: "sams" });

    // CSRF is checked.
    const bad = await post("/projects/regroup", { projects: ["acme", "two"], group: "Clients", _csrf: "nope" }, w.ownerCookie);
    expect(bad.status).toBe(403);
    expect((await w.svc.listProjects(w.owner.id)).map((p) => p.group)).toEqual(["", ""]);

    const token = await csrf("/projects", w.ownerCookie);
    const ok = await post("/projects/regroup", { projects: ["acme", "two"], group: "Clients", _csrf: token }, w.ownerCookie);
    expect(ok.status).toBe(302);
    expect((await w.svc.listProjects(w.owner.id)).map((p) => p.group)).toEqual(["Clients", "Clients"]);

    // Sam is a member of acme: refused, and nothing at all changes, even for his own project in the same request.
    const samToken = await csrf("/projects", w.samCookie);
    const refused = await post("/projects/regroup", { projects: ["sams", "acme"], group: "Mine", _csrf: samToken }, w.samCookie);
    expect(refused.status).toBe(403);
    expect(words(refused.text)).toContain("Only the owner");
    expect((await w.svc.listProjects(w.member.id)).find((p) => p.slug === "sams")!.group).toBe("");
    expect((await w.svc.listProjects(w.owner.id)).find((p) => p.slug === "acme")!.group).toBe("Clients");

    // His own project alone is fine, and an empty group takes projects out of a group.
    expect((await post("/projects/regroup", { projects: "sams", group: "Mine", _csrf: samToken }, w.samCookie)).status).toBe(302);
    expect((await w.svc.listProjects(w.member.id)).find((p) => p.slug === "sams")!.group).toBe("Mine");
    expect((await post("/projects/regroup", { projects: "two", group: "", _csrf: token }, w.ownerCookie)).status).toBe(302);
    expect((await w.svc.listProjects(w.owner.id)).find((p) => p.slug === "two")!.group).toBe("");

    // A project that is not yours is not found.
    expect((await post("/projects/regroup", { projects: "nope", group: "X", _csrf: token }, w.ownerCookie)).status).toBe(404);
  });

  it("each project page has a group field for its owner only", async () => {
    const w = await world();
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    expect((await get("/projects/acme", w.ownerCookie)).text).toContain('name="group"');
    expect((await get("/projects/acme", w.samCookie)).text).not.toContain('name="group"');
    const token = await csrf("/projects/acme", w.ownerCookie);
    const res = await post("/projects/regroup", { projects: "acme", group: "Clients", from: "project", _csrf: token }, w.ownerCookie);
    expect(res.location).toBe("/projects/acme?done=regrouped");
  });

  it("lists shared projects by owner under Shared with me, each labelled", async () => {
    const w = await world();
    await w.svc.updateProject(w.owner.id, "acme", { group: "Ethans" });
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    await w.svc.createProject(w.member.id, { name: "Sam's own", slug: "sams", group: "Mine" });
    const sam = (await get("/projects", w.samCookie)).text;
    expect(sam).toContain("Shared with me");
    const text = words(sam);
    expect(text.indexOf("Shared with me")).toBeGreaterThan(text.indexOf("Sam's own"));
    expect(text).toMatch(/Shared with me.*Ethan.*Acme idea · shared by Ethan/);
    // The member's view of the group is empty: the owner's groups are not theirs.
    expect(sam).toContain("/share?group=Mine");
    expect(sam).not.toContain("/share?group=Ethans");
    const ethan = words((await get("/projects", w.ownerCookie)).text);
    expect(ethan).toContain("Acme idea · shared with Sam");
    expect(ethan).not.toContain("Shared with me");
  });
});

describe("links for the right role", () => {
  it("shows Share…, Stop sharing and Leave only to whom they are for", async () => {
    const w = await world();
    // The links sit in the project bar in the page itself, not the side column that narrow screens hide.
    const bar = (html: string) => /<div class="project-bar"[\s\S]*?<\/div>/.exec(html)?.[0] ?? "";
    const alone0 = (await get("/projects/acme", w.ownerCookie)).text;
    expect(bar(alone0)).toContain('href="/share?projects=acme"');
    expect(bar(alone0)).toContain('href="/projects/acme/changes"');
    expect(bar(alone0)).not.toContain("/unshare");
    const alone = (await get("/projects/acme", w.ownerCookie)).text;
    expect(alone).toContain('href="/share?projects=acme"');
    expect(alone).not.toContain("/unshare");
    expect(alone).not.toContain("/leave");

    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    const owner = (await get("/projects/acme", w.ownerCookie)).text;
    expect(owner).toContain('href="/projects/acme/unshare"');
    expect(owner).not.toContain('href="/share?projects=acme"');
    expect(words(owner)).toContain("Acme idea · shared with Sam");
    expect(owner).toContain('href="/projects/acme/changes"');
    expect(bar(owner)).toContain('href="/projects/acme/unshare"');
    expect(bar(owner)).toContain("shared with Sam");
    expect(bar(owner)).toContain('href="/projects/acme/changes"');

    const member = (await get("/projects/acme", w.samCookie)).text;
    expect(member).toContain('href="/projects/acme/leave"');
    expect(member).not.toContain("/unshare");
    expect(member).not.toContain('href="/share?projects=acme"');
    expect(member).not.toContain("/delete");
    expect(words(member)).toContain("Acme idea · shared by Ethan");
    expect(bar(member)).toContain('href="/projects/acme/leave"');
    expect(bar(member)).toContain('href="/projects/acme/changes"');
    expect(bar(member)).not.toContain("/unshare");
  });

  it("marks private notes only you, with Make shared… for owner and member", async () => {
    const w = await world();
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    await w.svc.putPage(w.member.id, "acme", "me/brainstorm.md", "# Ideas\n\nsecret-sam-idea\n", 0, "web", ME);
    await w.svc.putPage(w.owner.id, "acme", "me/mine.md", "# Mine\n", 0, "web", ME);
    for (const [cookie, path] of [
      [w.samCookie, "me/brainstorm.md"],
      [w.ownerCookie, "me/mine.md"],
    ] as const) {
      const page = (await get(`/projects/acme/pages/${path}`, cookie)).text;
      expect(words(page)).toContain("only you");
      expect(page).toContain(`href="/projects/acme/pages/${path}/make-shared"`);
    }
    // A shared page says nothing of the kind.
    const shared = (await get("/projects/acme/pages/plan.md", w.ownerCookie)).text;
    const doc = /<section class="doc[^>]*>[\s\S]*<\/section>/.exec(shared)![0];
    expect(words(doc)).not.toContain("only you");
    expect(doc).not.toContain("make-shared");
    // The other person's list of pages never names the note.
    expect((await get("/projects/acme", w.ownerCookie)).text).not.toContain("brainstorm.md");
  });

  it("offers Share this group… only on the owner's own groups", async () => {
    const w = await world();
    await w.svc.updateProject(w.owner.id, "acme", { group: "Ethans" });
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    expect((await get("/projects", w.ownerCookie)).text).toContain('href="/share?group=Ethans"');
    expect((await get("/projects", w.samCookie)).text).not.toContain("Share this group");
  });

  it("shows no sharing words, links or labels with sharing off, groups still there", async () => {
    const w = await world({});
    await w.svc.createProject(w.owner.id, { name: "Zed site", slug: "zed", group: "Beta Co" });
    const list = (await get("/projects", w.ownerCookie)).text;
    expect(list).toContain("Beta Co");
    expect(list).toContain("No group");
    const project = (await get("/projects/acme", w.ownerCookie)).text;
    for (const page of [list, project, (await get("/projects/acme/history/overview.md", w.ownerCookie)).text]) {
      const m = /shar(e|ed|ing)|collaborat|only you|>Changes<|make-shared|\/leave|\/unshare/i.exec(words(page) + page.replace(/<style[\s\S]*?<\/style>/g, ""));
      expect(m ? m[0] + " @ " + (words(page) + page).slice(Math.max(0, (words(page) + page).indexOf(m[0]) - 60), (words(page) + page).indexOf(m[0]) + 60) : null).toBeNull();
    }
    expect((await get("/projects/acme/changes", w.ownerCookie)).status).toBe(404);
  });
});

describe("Changes", () => {
  it("shows both people's edits and sharing events, never the other person's private notes", async () => {
    const w = await world();
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    await tick();
    await w.svc.putPage(w.member.id, "acme", "plan.md", "# Plan\n\nsam-plan-edit\n", 1, "app:ChatGPT", SHARED);
    await tick();
    await w.svc.putPage(w.member.id, "acme", "me/brainstorm.md", "# Ideas\n\nsecret-sam-note\n", 0, "app:ChatGPT", ME);
    await tick();
    await w.svc.putPage(w.owner.id, "acme", "decisions.md", "# Decisions\n\nethan-edit\n", 1, "app:Claude", SHARED);
    await tick();
    await w.svc.putPage(w.owner.id, "acme", "me/mine.md", "# Mine\n\nethan-secret\n", 0, "web", ME);

    const ethan = (await get("/projects/acme/changes", w.ownerCookie)).text;
    const text = words(ethan);
    expect(text).toContain("Sam via ChatGPT");
    expect(text).toContain("Ethan via Claude");
    expect(text).toMatch(/Ethan shared this project/);
    // Each page change links to its comparison (where it can be restored).
    expect(ethan).toContain('href="/projects/acme/history/plan.md?v=2"');
    expect(ethan).toContain('href="/projects/acme/history/decisions.md?v=2"');
    // Sam's note is not Ethan's to see: not its path, not its words.
    expect(ethan).not.toContain("brainstorm.md");
    expect(ethan).not.toContain("secret-sam-note");
    // His own note is his.
    expect(ethan).toContain("me/mine.md");

    const sam = (await get("/projects/acme/changes", w.samCookie)).text;
    expect(sam).toContain("brainstorm.md");
    expect(sam).not.toContain("mine.md");
    expect(sam).not.toContain("ethan-secret");
  });

  it("pages back through the timeline", async () => {
    const w = await world();
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    // Several pages, so no page's kept versions run out before the timeline does.
    for (const page of ["plan.md", "where.md", "rules.md", "decisions.md"]) {
      for (let i = 0; i < 13; i++) {
        await tick();
        await w.svc.putPage(w.owner.id, "acme", page, `# Page\n\nedit ${i}\n`, i + 1, "web", SHARED);
      }
    }
    const first = (await get("/projects/acme/changes", w.ownerCookie)).text;
    const more = /href="([^"]*before=[^"]+)"/.exec(first);
    expect(more).toBeTruthy();
    const older = (await get(more![1]!.replace(/&amp;/g, "&"), w.ownerCookie)).text;
    expect(words(older)).toContain("Ethan shared this project");
    expect(older).not.toContain("before=");
  });

  it("is not there for someone with no access", async () => {
    const w = await world();
    const stranger = await addUser(t, "eve@example.com");
    expect((await get("/projects/acme/changes", stranger.cookie)).status).toBe(404);
    expect((await get("/projects/acme/changes", w.samCookie)).status).toBe(404);
  });

  it("shows Since you last looked on the project page, once", async () => {
    const w = await world();
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    // The first visit has nothing to compare with.
    expect(words((await get("/projects/acme", w.samCookie)).text)).not.toContain("Since you last looked");
    await tick();
    await w.svc.putPage(w.owner.id, "acme", "plan.md", "# Plan\n\nethan-new-plan\n", 1, "app:Claude", SHARED);
    await tick();
    await w.svc.putPage(w.member.id, "acme", "decisions.md", "# Decisions\n\nsams-own-edit\n", 1, "web", SHARED);
    const second = (await get("/projects/acme", w.samCookie)).text;
    expect(words(second)).toContain("Since you last looked");
    expect(words(second)).toContain("Ethan via Claude");
    // Only the other person's changes.
    expect(second).toContain('href="/projects/acme/history/plan.md?v=2"');
    expect(second).not.toContain("history/decisions.md");
    // Seen now.
    expect(words((await get("/projects/acme", w.samCookie)).text)).not.toContain("Since you last looked");
  });
});

describe("who changed what", () => {
  it("history names the person and the agent", async () => {
    const w = await world();
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    await w.svc.putPage(w.member.id, "acme", "plan.md", "# Plan\n\nfrom sam\n", 1, "app:ChatGPT", SHARED);
    const page = words((await get("/projects/acme/history/plan.md", w.ownerCookie)).text);
    expect(page).toContain("Sam via ChatGPT edited this page");
    expect(page).toContain("Ethan created this page");
    const detail = words((await get("/projects/acme/history/plan.md?v=2", w.ownerCookie)).text);
    expect(detail).toContain("Sam via ChatGPT");
  });

  it("with sharing off the history rows look as they always did", async () => {
    const w = await world({});
    await w.svc.putPage(w.owner.id, "acme", "plan.md", "# Plan\n\nedit\n", 1, "app:ChatGPT");
    const page = words((await get("/projects/acme/history/plan.md", w.ownerCookie)).text);
    expect(page).toContain("ChatGPT edited this page");
    expect(page).not.toContain(" via ");
    expect(page).not.toContain("Ethan");
  });

  it("the editor conflict names who saved first and keeps the unsaved text", async () => {
    const w = await world();
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    const token = await csrf("/projects/acme/edit/plan.md", w.ownerCookie);
    await w.svc.putPage(w.member.id, "acme", "plan.md", "# Plan\n\nsams version\n", 1, "app:ChatGPT", SHARED);
    const res = await post("/projects/acme/edit/plan.md", { content: "# Plan\n\nmy unsaved words\n", baseVersion: "1", _csrf: token }, w.ownerCookie);
    expect(res.status).toBe(409);
    expect(words(res.text)).toContain("Sam via ChatGPT saved a newer version");
    expect(res.text).toContain("my unsaved words");
    expect(res.text).toContain('name="baseVersion" value="2"');
  });

  it("cleans the name of the person who saved first", async () => {
    const w = await world();
    await t.db.query("UPDATE users SET display_name = $2 WHERE id = $1", [w.member.id, "Sam\u202e<b>x</b>"]);
    await w.svc.shareProjects(w.owner.id, ["acme"], w.member.id);
    const token = await csrf("/projects/acme/edit/plan.md", w.ownerCookie);
    await w.svc.putPage(w.member.id, "acme", "plan.md", "# Plan\n\nsams version\n", 1, "app:ChatGPT", SHARED);
    const res = await post("/projects/acme/edit/plan.md", { content: "# Plan\n\nmine\n", baseVersion: "1", _csrf: token }, w.ownerCookie);
    expect(res.text).not.toContain("\u202e");
    expect(res.text).not.toContain("<b>x</b>");
  });

  it("with sharing off the editor conflict reads as it always did", async () => {
    const w = await world({});
    const token = await csrf("/projects/acme/edit/plan.md", w.ownerCookie);
    await w.svc.putPage(w.owner.id, "acme", "plan.md", "# Plan\n\nother\n", 1, "app:ChatGPT");
    const res = await post("/projects/acme/edit/plan.md", { content: "# Plan\n\nmine\n", baseVersion: "1", _csrf: token }, w.ownerCookie);
    expect(res.status).toBe(409);
    expect(words(res.text)).toContain("ChatGPT changed this page while you were editing (now version 2)");
    expect(res.text).toContain("mine");
  });
});
