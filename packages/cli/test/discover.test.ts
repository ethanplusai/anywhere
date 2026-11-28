import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bundleDigest } from "../src/setup/digest.js";
import { discover } from "../src/setup/discover.js";
import { mainFiles, skillDirs } from "../src/setup/locations.js";

/*
 * What on disk is a skill: the rules come from real skill folders (Claude's account-synced skills,
 * Codex's system skills, symlinked shared skills, marker files, images).
 */

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "anywr-discover-"));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const env = (extra: Record<string, string> = {}) => ({ HOME: home, ...extra }) as NodeJS.ProcessEnv;
const md = (name: string, body = "Do it.") => `---\nname: ${name}\ndescription: Ships it\n---\n${body}\n`;
function put(rel: string, content: string | Buffer): void {
  const p = join(home, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}
const dirs = () => [
  { key: "claude", dir: join(home, ".claude/skills") },
  { key: "agents", dir: join(home, ".agents/skills") },
];

describe("locations", () => {
  it("uses only the locations whose agent folder exists", () => {
    mkdirSync(join(home, ".claude"));
    expect(skillDirs(env())).toEqual([{ key: "claude", dir: join(home, ".claude/skills") }]);
    expect(mainFiles(env())).toEqual([{ key: "claude", path: join(home, ".claude/CLAUDE.md") }]);
    mkdirSync(join(home, ".codex"));
    mkdirSync(join(home, ".gemini"));
    expect(skillDirs(env()).map((d) => d.key)).toEqual(["claude", "agents"]);
    expect(mainFiles(env()).map((f) => f.key)).toEqual(["claude", "codex", "gemini"]);
  });

  it("CLAUDE_CONFIG_DIR and CODEX_HOME move the locations", () => {
    mkdirSync(join(home, "c"));
    mkdirSync(join(home, "x"));
    const e = env({ CLAUDE_CONFIG_DIR: join(home, "c"), CODEX_HOME: join(home, "x") });
    expect(skillDirs(e)).toEqual([
      { key: "claude", dir: join(home, "c/skills") },
      { key: "agents", dir: join(home, ".agents/skills") },
    ]);
    expect(mainFiles(e)).toEqual([
      { key: "claude", path: join(home, "c/CLAUDE.md") },
      { key: "codex", path: join(home, "x/AGENTS.md") },
    ]);
  });
});

describe("discover", () => {
  it("finds a skill in each folder and treats identical copies as one", async () => {
    put(".claude/skills/deploy/SKILL.md", md("deploy"));
    put(".agents/skills/deploy/SKILL.md", md("deploy"));
    put(".agents/skills/notes/SKILL.md", md("notes"));
    const r = await discover(dirs());
    expect(r.skills.map((s) => s.name)).toEqual(["deploy", "notes"]);
    expect(r.skills[0]!.realDirs).toHaveLength(2);
    expect(r.skills[0]!.digest).toBe(bundleDigest([{ path: "SKILL.md", content: md("deploy") }]));
  });

  it("a symlinked folder is one skill with one real dir", async () => {
    put(".agents/skills/conductor/SKILL.md", md("conductor"));
    mkdirSync(join(home, ".claude/skills"), { recursive: true });
    symlinkSync("../../.agents/skills/conductor", join(home, ".claude/skills/conductor"));
    const r = await discover(dirs());
    expect(r.skills).toHaveLength(1);
    expect(r.skills[0]!.realDirs).toHaveLength(1);
  });

  it("skips synced/, .trash, codex-router, anywhere and folders without SKILL.md", async () => {
    put(".claude/skills/synced/abc/SKILL.md", md("abc"));
    put(".claude/skills/.trash/old/SKILL.md", md("old"));
    put(".claude/skills/codex-router/SKILL.md", md("codex-router"));
    put(".claude/skills/anywhere/SKILL.md", md("anywhere"));
    put(".claude/skills/README.md", "hi");
    put(".claude/skills/real/SKILL.md", md("real"));
    const r = await discover(dirs());
    expect(r.skills.map((s) => s.name)).toEqual(["real"]);
    expect(r.cannot).toEqual([]);
  });

  it("ignores .SOURCE inside a skill", async () => {
    put(".claude/skills/deploy/SKILL.md", md("deploy"));
    put(".claude/skills/deploy/.SOURCE", "from somewhere");
    put(".claude/skills/deploy/references/a.md", "A");
    const r = await discover(dirs());
    expect(r.skills[0]!.files.map((f) => f.path)).toEqual(["SKILL.md", "references/a.md"]);
  });

  it("lists a png or NUL byte skill under cannot with the reason", async () => {
    put(".claude/skills/pics/SKILL.md", md("pics"));
    put(".claude/skills/pics/logo.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    put(".claude/skills/nul/SKILL.md", md("nul"));
    put(".claude/skills/nul/data.txt", Buffer.from("a\0b"));
    put(".claude/skills/ok/SKILL.md", md("ok"));
    const r = await discover(dirs());
    expect(r.skills.map((s) => s.name)).toEqual(["ok"]);
    const why = Object.fromEntries(r.cannot.map((c) => [c.name, c.reason]));
    expect(why.pics).toContain("logo.png");
    expect(why.nul).toContain("data.txt");
  });

  it("a file that isn't UTF-8 can't sync and is left untouched", async () => {
    put(".claude/skills/latin/SKILL.md", md("latin"));
    put(".claude/skills/latin/data.csv", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    const r = await discover(dirs());
    expect(r.skills).toEqual([]);
    expect(r.cannot[0]!.reason).toContain("UTF-8");
  });

  it("lists My_Skill under cannot", async () => {
    put(".claude/skills/My_Skill/SKILL.md", md("My_Skill"));
    const r = await discover(dirs());
    expect(r.skills).toEqual([]);
    expect(r.cannot[0]).toMatchObject({ name: "My_Skill" });
    expect(r.cannot[0]!.reason).toContain("lowercase");
  });

  it("lists a skill whose SKILL.md names another skill under cannot", async () => {
    put(".claude/skills/deploy/SKILL.md", md("ship"));
    const r = await discover(dirs());
    expect(r.cannot[0]).toMatchObject({ name: "deploy" });
  });

  it("two different copies go in disagree", async () => {
    put(".claude/skills/deploy/SKILL.md", md("deploy", "one"));
    put(".agents/skills/deploy/SKILL.md", md("deploy", "two"));
    const r = await discover(dirs());
    expect(r.skills).toEqual([]);
    expect(r.disagree).toHaveLength(1);
    expect(r.disagree[0]!.copies.map((c) => c.where).sort()).toEqual([join(home, ".agents/skills/deploy"), join(home, ".claude/skills/deploy")]);
  });

  it("a missing folder is simply empty", async () => {
    expect(await discover(dirs())).toEqual({ skills: [], cannot: [], disagree: [] });
  });
});

describe("bundleDigest", () => {
  it("digest matches the server fixture", () => {
    // Pinned in packages/server/test/skill-bundle.test.ts too.
    const files = [
      { path: "b.md", content: "B\n" },
      { path: "SKILL.md", content: "hi é\n" },
    ];
    expect(bundleDigest(files)).toBe("16f81d5616d820fc638d5f624c953c11ca524a196378e7deac4340bc94020c1b");
  });
});
