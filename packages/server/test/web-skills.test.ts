import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BASE, csrfFrom, makeTestApp, signIn, type TestApp } from "./helpers.js";

/*
 * The person's own skills in the browser: only here can a skill be written, published, turned off
 * or deleted.
 */

let t: TestApp;
let cookie: string;
beforeEach(async () => {
  t = await makeTestApp();
  cookie = await signIn(t);
});
afterEach(async () => {
  await t.close();
});

const SKILL = (body = "Run the deploy.") => `---\nname: deploy\ndescription: Ships it\n---\n${body}\n`;

async function get(path: string): Promise<{ status: number; text: string; location: string | null }> {
  const res = await t.fetch(path, { headers: { cookie }, redirect: "manual" });
  return { status: res.status, text: await res.text(), location: res.headers.get("location") };
}
async function post(path: string, body: Record<string, string>): Promise<{ status: number; text: string; location: string | null }> {
  const res = await t.fetch(path, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: BASE, cookie },
    body: new URLSearchParams(body).toString(),
    redirect: "manual",
  });
  return { status: res.status, text: await res.text(), location: res.headers.get("location") };
}
const csrf = async (path = "/skills/new") => csrfFrom((await get(path)).text);
const published = () => t.mailer.sent.filter((m) => m.subject.startsWith("A skill was published"));
const stale = () => t.db.query("UPDATE web_sessions SET reauth_at = now() - interval '11 minutes'");

async function create(content = SKILL()) {
  return post("/skills/new", { _csrf: await csrf(), name: "deploy", skill: content });
}

describe("skills in the browser", () => {
  it("asks a signed-out visitor to sign in", async () => {
    const res = await t.fetch("/skills", { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/signin?next=%2Fskills");
  });

  it("shows the empty state and a Skills link in the nav", async () => {
    const page = await get("/skills");
    expect(page.status).toBe(200);
    expect(page.text).toContain("No skills yet.");
    expect(page.text).toContain('href="/skills"');
    expect(page.text).toContain('href="/skills/new"');
  });

  it("creates and publishes a skill, and says so by email", async () => {
    const res = await create();
    expect(res.status).toBe(302);
    expect(res.location).toBe("/skills/deploy?done=published");
    const page = await get("/skills/deploy?done=published");
    expect(page.text).toContain("Ships it");
    expect(page.text).toContain("Published. Every agent you connect gets this version the next time it looks.");
    expect(published()).toHaveLength(1);
    expect(published()[0]!.to).toBe("me@example.com");
    expect((await t.skills.served(t.user.id)).map((b) => b.name)).toEqual(["deploy"]);
    expect((await get("/skills")).text).toContain("deploy");
  });

  it("refuses a form without its CSRF token", async () => {
    const res = await post("/skills/new", { name: "deploy", skill: SKILL() });
    expect(res.status).toBe(403);
    expect(await t.skills.list(t.user.id)).toEqual([]);
  });

  it("shows why a skill was refused and keeps what was typed", async () => {
    const res = await post("/skills/new", { _csrf: await csrf(), name: "deploy", skill: "no frontmatter" });
    expect(res.status).toBe(422);
    expect(res.text).toContain("frontmatter");
    expect(res.text).toContain("no frontmatter");
  });

  it("asks to confirm it is you before publishing code", async () => {
    await create();
    const edit = await get("/skills/deploy/edit");
    const token = csrfFrom(edit.text);
    await stale();
    const res = await post("/skills/deploy/edit", {
      _csrf: token,
      base: "1",
      "file.0.path": "SKILL.md",
      "file.0.content": SKILL(),
      "file.1.path": "scripts/run.sh",
      "file.1.content": "echo hi\n",
    });
    expect(res.status).toBe(302);
    expect(res.location).toMatch(/^\/account\/confirm\?next=/);
    expect((await t.skills.served(t.user.id))[0]!.files.map((f) => f.path)).toEqual(["SKILL.md"]);
  });

  it("edits files, adds and removes one, and publishes", async () => {
    await create();
    const token = csrfFrom((await get("/skills/deploy/edit")).text);
    const res = await post("/skills/deploy/edit", {
      _csrf: token,
      base: "1",
      "file.0.path": "SKILL.md",
      "file.0.content": SKILL("Edited."),
      "file.1.path": "references/notes.md",
      "file.1.content": "Notes\n",
    });
    expect(res.location).toBe("/skills/deploy?done=published");
    let served = (await t.skills.served(t.user.id))[0]!;
    expect(served.files.map((f) => f.path)).toEqual(["SKILL.md", "references/notes.md"]);
    expect(served.files[0]!.content).toContain("Edited.");
    const again = csrfFrom((await get("/skills/deploy/edit")).text);
    await post("/skills/deploy/edit", {
      _csrf: again,
      base: "2",
      "file.0.path": "SKILL.md",
      "file.0.content": SKILL("Edited."),
      "file.1.path": "references/notes.md",
      "file.1.content": "Notes\n",
      "file.1.remove": "1",
    });
    served = (await t.skills.served(t.user.id))[0]!;
    expect(served.files.map((f) => f.path)).toEqual(["SKILL.md"]);
  });

  it("does not save over a newer version", async () => {
    await create();
    const token = csrfFrom((await get("/skills/deploy/edit")).text);
    await t.skills.save(t.user.id, "deploy", [{ path: "SKILL.md", content: SKILL("Newer.") }], { baseVersion: 1, actor: "web" });
    const res = await post("/skills/deploy/edit", { _csrf: token, base: "1", "file.0.path": "SKILL.md", "file.0.content": SKILL("Mine.") });
    expect(res.status).toBe(409);
    expect(res.text).toContain("This skill changed since you opened it.");
    expect((await t.skills.served(t.user.id))[0]!.files[0]!.content).toContain("Newer.");
  });

  it("turns a skill off and on", async () => {
    await create();
    const token = csrfFrom((await get("/skills/deploy")).text);
    await post("/skills/deploy/toggle", { _csrf: token, on: "0" });
    expect((await get("/skills/deploy")).text).toContain("Off");
    expect(await t.skills.served(t.user.id)).toEqual([]);
    await post("/skills/deploy/toggle", { _csrf: token, on: "1" });
    expect(await t.skills.served(t.user.id)).toHaveLength(1);
  });

  it("deletes a skill only when its name is typed", async () => {
    await create();
    const token = csrfFrom((await get("/skills/deploy/delete")).text);
    expect((await post("/skills/deploy/delete", { _csrf: token, confirm: "nope" })).status).toBe(422);
    const res = await post("/skills/deploy/delete", { _csrf: token, confirm: "deploy" });
    expect(res.location).toBe("/skills");
    expect(await t.skills.list(t.user.id)).toEqual([]);
  });

  it("lists versions and restores one", async () => {
    await create(SKILL("One."));
    await t.skills.save(t.user.id, "deploy", [{ path: "SKILL.md", content: SKILL("Two.") }], { baseVersion: 1, actor: "web" });
    const versions = await get("/skills/deploy/versions");
    expect(versions.text).toContain("Version 1");
    const res = await post("/skills/deploy/restore/1", { _csrf: csrfFrom(versions.text) });
    expect(res.location).toBe("/skills/deploy?done=restored");
    expect((await t.skills.served(t.user.id))[0]!.files[0]!.content).toContain("One.");
  });

  it("shows skill content as text, never as markup", async () => {
    await create(SKILL("<script>alert(1)</script>"));
    const page = await get("/skills/deploy");
    expect(page.text).not.toContain("<script>alert(1)</script>");
  });

  it("shows another person's skill as not found", async () => {
    const other = await signIn(t, "sam@example.com");
    await create();
    const res = await t.fetch("/skills/deploy", { headers: { cookie: other } });
    expect(res.status).toBe(404);
  });
});

describe("reviewing what an agent proposed", () => {
  const proposal = (body: string) => [{ path: "SKILL.md", content: SKILL(body) }];

  it("lists a proposal-only skill as waiting, and shows who proposed what", async () => {
    await t.skills.propose(t.user.id, "deploy", proposal("Proposed steps."), "app:Claude");
    expect((await get("/skills")).text).toContain("Waiting for review");
    const page = await get("/skills/deploy/review");
    expect(page.status).toBe(200);
    expect(page.text).toContain("Review Claude’s proposal");
    expect(page.text).toContain("Every agent you connect will follow this.");
    expect(page.text).toContain("Proposed steps.");
    expect(page.text).toContain("added");
  });

  it("publishes a proposal, and says so by email", async () => {
    await t.skills.propose(t.user.id, "deploy", proposal("Proposed steps."), "app:Claude");
    const token = csrfFrom((await get("/skills/deploy/review")).text);
    const res = await post("/skills/deploy/review", { _csrf: token, version: "1", action: "publish" });
    expect(res.location).toBe("/skills/deploy?done=published");
    expect((await t.skills.served(t.user.id)).map((b) => b.name)).toEqual(["deploy"]);
    expect(published()).toHaveLength(1);
  });

  it("dismissing a never-published proposal removes the skill", async () => {
    await t.skills.propose(t.user.id, "deploy", proposal("Proposed steps."), "app:Claude");
    const token = csrfFrom((await get("/skills/deploy/review")).text);
    const res = await post("/skills/deploy/review", { _csrf: token, version: "1", action: "dismiss" });
    expect(res.location).toBe("/skills");
    expect(await t.skills.list(t.user.id)).toEqual([]);
  });

  it("will not publish a proposal made before the person's latest edit", async () => {
    await create(SKILL("Mine."));
    await t.skills.propose(t.user.id, "deploy", proposal("Proposed."), "app:Claude", 1); // 2, base 1
    const token = csrfFrom((await get("/skills/deploy/review")).text);
    await t.skills.save(t.user.id, "deploy", proposal("Edited."), { baseVersion: 2, actor: "web" }); // 3
    const res = await post("/skills/deploy/review", { _csrf: token, version: "2", action: "publish" });
    expect(res.status).toBe(409);
    expect(res.text).toContain("This proposal was made before your latest edit, so publishing it would undo that edit.");
    expect((await t.skills.served(t.user.id))[0]!.files[0]!.content).toContain("Edited.");
  });

  it("shows proposed content as text, never as markup", async () => {
    await t.skills.propose(t.user.id, "deploy", proposal("<img src=x onerror=alert(1)>"), "app:Claude");
    const page = await get("/skills/deploy/review");
    expect(page.text).not.toContain("<img src=x onerror=alert(1)>");
  });

  it("sends the page of a skill with nothing waiting back to the skill", async () => {
    await create();
    const res = await get("/skills/deploy/review");
    expect(res.status).toBe(302);
    expect(res.location).toBe("/skills/deploy");
  });
});
