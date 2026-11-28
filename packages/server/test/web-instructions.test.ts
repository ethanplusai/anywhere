import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BASE, csrfFrom, makeTestApp, signIn, type TestApp } from "./helpers.js";

/*
 * Organising skills (Always or Library, tags), a project's skill tags, and the main agent file, in
 * the browser.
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

const md = (name: string, body = "Do it.") => `---\nname: ${name}\ndescription: Ships it\n---\n${body}\n`;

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
const csrf = async (path: string) => csrfFrom((await get(path)).text);

describe("organising skills", () => {
  beforeEach(async () => {
    await t.skills.save(t.user.id, "deploy", [{ path: "SKILL.md", content: md("deploy") }], { baseVersion: 0, actor: "web" });
  });

  it("switching a skill to library", async () => {
    const page = await get("/skills/deploy");
    expect(page.text).toContain("Always");
    const res = await post("/skills/deploy/mode", { _csrf: csrfFrom(page.text), mode: "library" });
    expect(res.location).toBe("/skills/deploy?done=library");
    expect((await t.skills.list(t.user.id))[0]!.mode).toBe("library");
    expect((await get("/skills/deploy?done=library")).text).toContain("Library");
  });

  it("saving tags and grouping by them", async () => {
    await t.skills.save(t.user.id, "plain", [{ path: "SKILL.md", content: md("plain") }], { baseVersion: 0, actor: "web" });
    const res = await post("/skills/deploy/tags", { _csrf: await csrf("/skills/deploy"), tags: "web-design, acme" });
    expect(res.location).toBe("/skills/deploy?done=tags");
    expect((await t.skills.list(t.user.id)).find((s) => s.name === "deploy")!.tags).toEqual(["acme", "web-design"]);
    const list = (await get("/skills")).text;
    const at = (s: string) => list.indexOf(s);
    expect(at(">acme<")).toBeGreaterThan(-1);
    expect(at(">web-design<")).toBeGreaterThan(at(">acme<"));
    expect(at(">No tag<")).toBeGreaterThan(at(">web-design<"));
    const bad = await post("/skills/deploy/tags", { _csrf: await csrf("/skills/deploy"), tags: "Not OK" });
    expect(bad.status).toBe(422);
  });

  it("refuses the mode and tags forms without CSRF", async () => {
    await post("/skills/deploy/mode", { mode: "library" });
    await post("/skills/deploy/tags", { tags: "acme" });
    expect((await t.skills.list(t.user.id))[0]).toMatchObject({ mode: "always", tags: [] });
  });

  it("saves a skill edit bigger than a small form", async () => {
    const big = "x".repeat(200_000);
    const res = await post("/skills/deploy/edit", { _csrf: await csrf("/skills/deploy/edit"), base: "1", "file.0.path": "SKILL.md", "file.0.content": md("deploy", big) });
    expect(res.status).toBe(302);
  });
});

describe("the main agent file", () => {
  it("shows an empty state, then saves a first version", async () => {
    expect((await get("/instructions")).text).toContain("No main agent file yet");
    const res = await post("/instructions/edit", { _csrf: await csrf("/instructions/edit"), base: "0", content: "# How I work\n" });
    expect(res.location).toBe("/instructions?done=saved");
    const page = await get("/instructions?done=saved");
    expect(page.text).toContain("How I work");
    expect(page.text).toContain("Version 1");
  });

  it("editing the instructions with a stale base shows the conflict", async () => {
    await t.instructions.save(t.user.id, "one", { baseVersion: 0, actor: "web" });
    await t.instructions.save(t.user.id, "two", { baseVersion: 1, actor: "cli" });
    const res = await post("/instructions/edit", { _csrf: await csrf("/instructions/edit"), base: "1", content: "mine" });
    expect(res.status).toBe(409);
    expect(res.text).toContain("changed since you opened it");
    expect(res.text).toContain("mine");
    expect((await t.instructions.get(t.user.id))!.content).toBe("two");
  });

  it("restoring an old version of the instructions", async () => {
    await t.instructions.save(t.user.id, "one", { baseVersion: 0, actor: "web" });
    await t.instructions.save(t.user.id, "two", { baseVersion: 1, actor: "web" });
    const versions = await get("/instructions/versions");
    expect(versions.text).toContain("Version 1");
    const res = await post("/instructions/restore/1", { _csrf: csrfFrom(versions.text) });
    expect(res.location).toBe("/instructions?done=restored");
    expect((await t.instructions.get(t.user.id))!).toMatchObject({ version: 3, content: "one" });
  });

  it("refuses the instruction forms without CSRF", async () => {
    await post("/instructions/edit", { base: "0", content: "x" });
    expect(await t.instructions.get(t.user.id)).toBeNull();
  });

  it("has an Instructions link in the nav", async () => {
    expect((await get("/skills")).text).toContain('href="/instructions"');
  });
});

describe("a project's skill tags", () => {
  it("setting a project's skill tags", async () => {
    await t.api("POST", "/projects", { name: "Site" });
    await t.skills.save(t.user.id, "hero", [{ path: "SKILL.md", content: md("hero") }], { baseVersion: 0, actor: "web" });
    await t.skills.setMode(t.user.id, "hero", "library");
    await t.skills.setTags(t.user.id, "hero", ["web-design"]);
    expect((await get("/projects/site")).text).toContain('href="/projects/site/skills"');
    const res = await post("/projects/site/skills", { _csrf: await csrf("/projects/site/skills"), tags: "web-design" });
    expect(res.location).toBe("/projects/site/skills?done=saved");
    const page = await get("/projects/site/skills?done=saved");
    expect(page.text).toContain("hero");
    const got = (await (await t.api("GET", "/projects/site")).json()) as { project: { skillTags: string[] } };
    expect(got.project.skillTags).toEqual(["web-design"]);
  });

  it("refuses the project form without CSRF", async () => {
    await t.api("POST", "/projects", { name: "Site" });
    await post("/projects/site/skills", { tags: "web-design" });
    const got = (await (await t.api("GET", "/projects/site")).json()) as { project: { skillTags: string[] } };
    expect(got.project.skillTags).toEqual([]);
  });
});
