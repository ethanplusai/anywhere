import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { World } from "./harness.js";

/*
 * A project's skills: the Library skills whose tags the project names are written into its linked
 * folder, as that project's own skills, and kept out of git.
 */

let w: World;
beforeEach(async () => {
  w = await new World().start();
  w.git("init", "-q");
  await w.linked("acme");
  mkdirSync(join(w.root, ".claude"), { recursive: true });
  mkdirSync(join(w.root, ".codex"), { recursive: true });
  writeFileSync(join(w.cfg, "sync.json"), JSON.stringify({ server: w.url, locations: {}, skills: {}, setupAt: "2026-11-28T00:00:00Z" }));
  w.server.projects.get("acme")!.skillTags = ["web-design"];
  w.server.setSkill("hero", [{ path: "SKILL.md", content: md("hero") }], { mode: "library", tags: ["web-design"] });
  w.server.setSkill("other", [{ path: "SKILL.md", content: md("other") }], { mode: "library", tags: ["acme"] });
});
afterEach(async () => {
  await w.stop();
});

function md(name: string, body = "Do it."): string {
  return `---\nname: ${name}\ndescription: Ships it\n---\n${body}\n`;
}
const repoSkill = (where: string, name: string) => join(w.work, where, "skills", name, "SKILL.md");

describe("project skills", () => {
  it("library skills with the project's tags are written into the repo", async () => {
    const r = await w.run(["sync", "--yes"]);
    expect(r.code).toBe(0);
    expect(readFileSync(repoSkill(".claude", "hero"), "utf8")).toBe(md("hero"));
    expect(readFileSync(repoSkill(".agents", "hero"), "utf8")).toBe(md("hero"));
    expect(existsSync(repoSkill(".claude", "other"))).toBe(false);
    // Not in the person's own folders: it is a Library skill.
    expect(existsSync(join(w.root, ".claude/skills/hero"))).toBe(false);
    expect(JSON.parse(readFileSync(join(w.anywhere, ".link.json"), "utf8")).skills.hero.version).toBe(1);
  });

  it("they are listed in .git/info/exclude and not in .gitignore", async () => {
    await w.run(["sync", "--yes"]);
    const exclude = readFileSync(join(w.work, ".git/info/exclude"), "utf8");
    expect(exclude).toContain("/.claude/skills/hero/");
    expect(exclude).toContain("/.agents/skills/hero/");
    expect(readFileSync(join(w.work, ".gitignore"), "utf8")).not.toContain("hero");
    await w.run(["sync", "--yes"]);
    expect(readFileSync(join(w.work, ".git/info/exclude"), "utf8").match(/\/\.claude\/skills\/hero\//g)).toHaveLength(1);
  });

  it("a repo's own committed skill is left alone", async () => {
    mkdirSync(join(w.work, ".claude/skills/house"), { recursive: true });
    writeFileSync(repoSkill(".claude", "house"), md("house"));
    await w.run(["sync", "--yes"]);
    expect(w.server.skills.has("house")).toBe(false);
    expect(readFileSync(repoSkill(".claude", "house"), "utf8")).toBe(md("house"));
  });

  it("removing the tag from the project moves the folder to backup", async () => {
    await w.run(["sync", "--yes"]);
    w.server.projects.get("acme")!.skillTags = [];
    await w.run(["sync", "--yes"]);
    expect(existsSync(repoSkill(".claude", "hero"))).toBe(false);
    expect(existsSync(join(w.cfg, "backup"))).toBe(true);
  });

  it("an edit to a project skill goes back to Anywhere", async () => {
    await w.run(["sync", "--yes"]);
    writeFileSync(repoSkill(".claude", "hero"), md("hero", "better"));
    await w.run(["sync", "--yes"]);
    expect(w.server.skills.get("hero")!.files[0]!.content).toContain("better");
    expect(readFileSync(repoSkill(".agents", "hero"), "utf8")).toContain("better");
  });

  it("pages still sync in the same run", async () => {
    w.server.setPage("acme", "decisions.md", "# Decisions\n\nShip it.\n");
    await w.run(["sync", "--yes"]);
    expect(readFileSync(join(w.anywhere, "decisions.md"), "utf8")).toContain("Ship it.");
  });
});
