import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { World } from "./harness.js";

/*
 * anywr sync and anywr skills remove, as a person runs them.
 */

let w: World;
beforeEach(async () => {
  w = await new World().start();
});
afterEach(async () => {
  await w.stop();
});

const md = (name: string, body = "Do it.") => `---\nname: ${name}\ndescription: Ships it\n---\n${body}\n`;
const claude = () => join(w.root, ".claude/skills");
function put(name: string, body?: string): void {
  mkdirSync(join(claude(), name), { recursive: true });
  writeFileSync(join(claude(), name, "SKILL.md"), md(name, body));
}
async function setUp(): Promise<void> {
  const l = await w.run(["login", w.url, "--token", w.server.token]);
  if (l.code !== 0) throw new Error(l.err);
  mkdirSync(join(w.root, ".claude"), { recursive: true });
  mkdirSync(w.cfg, { recursive: true });
  writeFileSync(join(w.cfg, "sync.json"), JSON.stringify({ server: w.url, locations: {}, skills: {}, setupAt: "2026-11-28T00:00:00Z" }));
}
const state = () => JSON.parse(readFileSync(join(w.cfg, "sync.json"), "utf8"));

describe("anywr sync", () => {
  it("before setup says to run setup", async () => {
    const r = await w.run(["sync"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Run anywr sync --setup first.");
  });

  it("--quiet before setup exits 0 and prints nothing", async () => {
    const r = await w.run(["sync", "--quiet"]);
    expect(r).toMatchObject({ code: 0, out: "", err: "" });
  });

  it("uploads, writes and records skills with the saved state", async () => {
    await setUp();
    put("deploy");
    w.server.setSkill("notes", [{ path: "SKILL.md", content: md("notes") }]);
    const r = await w.run(["sync", "--yes"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Uploaded: deploy");
    expect(r.out).toContain("Updated here: notes");
    expect(w.server.skills.has("deploy")).toBe(true);
    expect(readFileSync(join(claude(), "notes", "SKILL.md"), "utf8")).toBe(md("notes"));
    expect(Object.keys(state().skills).sort()).toEqual(["deploy", "notes"]);
  });

  it("a conflict makes sync exit 1 and says where Anywhere's copy is", async () => {
    await setUp();
    w.server.setSkill("deploy", [{ path: "SKILL.md", content: md("deploy", "theirs") }]);
    put("deploy", "mine");
    const r = await w.run(["sync", "--yes"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(join(w.cfg, "conflicts", "skills", "deploy"));
  });

  it("a skill turned off in a location is not synced there", async () => {
    await setUp();
    writeFileSync(join(w.cfg, "sync.json"), JSON.stringify({ ...state(), locations: { claude: false } }));
    w.server.setSkill("notes", [{ path: "SKILL.md", content: md("notes") }]);
    await w.run(["sync", "--yes"]);
    expect(existsSync(join(claude(), "notes"))).toBe(false);
  });
});

describe("a main agent file the server refuses", () => {
  it("is reported, and the skills still sync", async () => {
    await setUp();
    writeFileSync(join(w.root, ".claude/CLAUDE.md"), "token SECRET\n");
    put("deploy");
    const r = await w.run(["sync", "--yes"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Can't sync your main agent file");
    expect(w.server.skills.has("deploy")).toBe(true);
  });

  it("differing agent files with --yes are reported, not fatal", async () => {
    await setUp();
    mkdirSync(join(w.root, ".codex"), { recursive: true });
    writeFileSync(join(w.root, ".claude/CLAUDE.md"), "a\n");
    writeFileSync(join(w.root, ".codex/AGENTS.md"), "b\n");
    put("deploy");
    const r = await w.run(["sync", "--yes"]);
    expect(r.err).toContain("Your agent files differ");
    expect(w.server.skills.has("deploy")).toBe(true);
  });
});

describe("help", () => {
  it("lists sync and skills remove, and explains sync", async () => {
    const top = await w.run(["--help"]);
    expect(top.out).toContain("sync ");
    expect(top.out).toContain("skills remove <name>");
    expect((await w.run(["sync", "--help"])).out).toContain("Usage: anywr sync [--setup] [--yes] [--quiet]");
  });
});

describe("anywr skills remove", () => {
  it("deletes the skill everywhere and backs up the local copies", async () => {
    await setUp();
    put("deploy");
    await w.run(["sync", "--yes"]);
    const r = await w.run(["skills", "remove", "deploy", "--yes"]);
    expect(r.code).toBe(0);
    expect(w.server.skills.has("deploy")).toBe(false);
    expect(existsSync(join(claude(), "deploy"))).toBe(false);
    expect(readdirSync(join(w.cfg, "backup")).length).toBe(1);
    expect(state().skills.deploy).toBeUndefined();
  });

  it("asks first without --yes", async () => {
    await setUp();
    put("deploy");
    await w.run(["sync", "--yes"]);
    w.answers.push("n");
    const r = await w.run(["skills", "remove", "deploy"]);
    expect(r.code).toBe(1);
    expect(w.server.skills.has("deploy")).toBe(true);
  });
});
