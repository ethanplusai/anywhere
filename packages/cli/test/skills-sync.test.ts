import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Api } from "../src/api.js";
import { bundleDigest } from "../src/setup/digest.js";
import { syncSkills, type SkillRecord, type SkillSyncCtx } from "../src/setup/skills-sync.js";
import { FakeServer } from "./fake-server.js";

/*
 * Two-way skill sync: Anywhere holds the master copy, each agent's skills folder holds the files it
 * reads. Nothing a person changed is ever overwritten; what sync removes goes to a backup first.
 */

let server: FakeServer;
let home: string;
let api: Api;
let record: SkillRecord;
beforeEach(async () => {
  server = new FakeServer();
  const url = await server.start();
  home = mkdtempSync(join(tmpdir(), "anywr-skills-"));
  api = new Api(url, server.token, { sleep: async () => {} });
  record = {};
});
afterEach(async () => {
  await server.stop();
  rmSync(home, { recursive: true, force: true });
});

const md = (name: string, body = "Do it.") => `---\nname: ${name}\ndescription: Ships it\n---\n${body}\n`;
const files = (name: string, body?: string) => [{ path: "SKILL.md", content: md(name, body) }];
const claude = () => join(home, ".claude/skills");
const agents = () => join(home, ".agents/skills");
const cfg = () => join(home, "config");
function put(dir: string, name: string, body?: string): void {
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), md(name, body));
}
const read = (dir: string, name: string) => readFileSync(join(dir, name, "SKILL.md"), "utf8");
const always = (s: { mode: string; enabled: boolean }) => s.mode === "always" && s.enabled;

function ctx(over: Partial<SkillSyncCtx> = {}): SkillSyncCtx {
  return {
    api,
    env: { HOME: home, ANYWR_CONFIG_DIR: cfg() } as NodeJS.ProcessEnv,
    dirs: [
      { key: "claude", dir: claude() },
      { key: "agents", dir: agents() },
    ],
    record,
    wanted: always,
    yes: true,
    now: () => new Date("2026-11-28T12:00:00Z"),
    ...over,
  };
}
/** Brings one skill to a synced state on both sides. */
async function synced(name = "deploy", body?: string): Promise<void> {
  server.setSkill(name, files(name, body));
  await syncSkills(ctx());
}

describe("first sync", () => {
  it("uploads a local-only skill and records it", async () => {
    put(claude(), "deploy");
    const r = await syncSkills(ctx());
    expect(r.uploaded).toEqual(["deploy"]);
    expect(server.skills.get("deploy")!.version).toBe(1);
    expect(record.deploy).toMatchObject({ version: 1, digest: bundleDigest(files("deploy")) });
    expect(read(agents(), "deploy")).toBe(md("deploy")); // copied to the other agent's folder
  });

  it("first sync asks before uploading and --yes skips the question", async () => {
    put(claude(), "deploy");
    const asked: string[] = [];
    const no = await syncSkills(ctx({ yes: false, ask: async (q) => (asked.push(q), "n") }));
    expect(asked[0]).toContain("deploy");
    expect(no.uploaded).toEqual([]);
    expect(server.skills.size).toBe(0);
    const yes = await syncSkills(ctx({ yes: false, ask: async () => "y" }));
    expect(yes.uploaded).toEqual(["deploy"]);
  });

  it("without a way to ask and without --yes, uploads nothing", async () => {
    put(claude(), "deploy");
    const r = await syncSkills(ctx({ yes: false }));
    expect(r.uploaded).toEqual([]);
    expect(r.needsConfirm).toEqual(["deploy"]);
  });

  it("writes a remote-only skill that is wanted, and leaves a library one alone", async () => {
    server.setSkill("deploy", files("deploy"));
    server.setSkill("hero", files("hero"), { mode: "library" });
    const r = await syncSkills(ctx());
    expect(r.written).toEqual(["deploy"]);
    expect(read(claude(), "deploy")).toBe(md("deploy"));
    expect(existsSync(join(claude(), "hero"))).toBe(false);
  });

  it("records a skill already the same on both sides", async () => {
    server.setSkill("deploy", files("deploy"));
    put(claude(), "deploy");
    const r = await syncSkills(ctx());
    expect(r.uploaded).toEqual([]);
    expect(record.deploy!.version).toBe(1);
  });

  it("second computer with a different copy gets a conflict", async () => {
    server.setSkill("deploy", files("deploy", "from anywhere"));
    put(claude(), "deploy", "mine");
    const r = await syncSkills(ctx());
    expect(r.conflicts.map((c) => c.name)).toEqual(["deploy"]);
    expect(read(claude(), "deploy")).toContain("mine");
    expect(readFileSync(join(r.conflicts[0]!.path, "SKILL.md"), "utf8")).toContain("from anywhere");
    expect(r.conflicts[0]!.path.startsWith(join(cfg(), "conflicts", "skills"))).toBe(true);
  });

  it("two different local copies are reported, not uploaded", async () => {
    put(claude(), "deploy", "one");
    put(agents(), "deploy", "two");
    const r = await syncSkills(ctx());
    expect(r.disagree.map((c) => c.name)).toEqual(["deploy"]);
    expect(server.skills.size).toBe(0);
  });
});

describe("after the first sync", () => {
  it("nothing changed: nothing happens", async () => {
    await synced();
    const before = server.log.length;
    const r = await syncSkills(ctx());
    expect(r).toMatchObject({ uploaded: [], written: [], removed: [], conflicts: [] });
    expect(server.log.slice(before).every((l) => l.method === "GET")).toBe(true);
  });

  it("changed only on disk: uploaded from the version last synced", async () => {
    await synced();
    put(claude(), "deploy", "edited");
    put(agents(), "deploy", "edited");
    const r = await syncSkills(ctx());
    expect(r.uploaded).toEqual(["deploy"]);
    const putReq = server.log.find((l) => l.method === "PUT")!;
    expect((putReq.body as { baseVersion: number }).baseVersion).toBe(1);
    expect(server.skills.get("deploy")!.files[0]!.content).toContain("edited");
  });

  it("an edit in one of two folders is uploaded and copied to the other", async () => {
    await synced();
    put(agents(), "deploy", "edited in codex");
    const r = await syncSkills(ctx());
    expect(r.uploaded).toEqual(["deploy"]);
    expect(r.conflicts).toEqual([]);
    expect(read(claude(), "deploy")).toContain("edited in codex");
  });

  it("changed only in Anywhere: written to disk", async () => {
    await synced();
    server.setSkill("deploy", files("deploy", "from the browser"));
    const r = await syncSkills(ctx());
    expect(r.written).toEqual(["deploy"]);
    expect(read(claude(), "deploy")).toContain("from the browser");
    expect(read(agents(), "deploy")).toContain("from the browser");
    expect(record.deploy!.version).toBe(2);
  });

  it("a file removed in Anywhere is removed on disk, and marker files stay", async () => {
    server.setSkill("deploy", [...files("deploy"), { path: "notes.md", content: "N" }]);
    await syncSkills(ctx());
    writeFileSync(join(claude(), "deploy", ".SOURCE"), "marker");
    server.setSkill("deploy", files("deploy"));
    await syncSkills(ctx());
    expect(readdirSync(join(claude(), "deploy")).sort()).toEqual([".SOURCE", "SKILL.md"]);
  });

  it("conflict exits 1 and leaves the local folder untouched", async () => {
    await synced();
    server.setSkill("deploy", files("deploy", "theirs"));
    put(claude(), "deploy", "mine");
    const r = await syncSkills(ctx());
    expect(r.conflicts.map((c) => c.name)).toEqual(["deploy"]);
    expect(read(claude(), "deploy")).toContain("mine");
    // Still open while the conflict copy is there.
    expect((await syncSkills(ctx())).conflicts.map((c) => c.name)).toEqual(["deploy"]);
    // Merged and the copy deleted: the merge is uploaded from the version it was merged against.
    rmSync(r.conflicts[0]!.path, { recursive: true });
    put(claude(), "deploy", "merged");
    put(agents(), "deploy", "merged");
    const done = await syncSkills(ctx());
    expect(done.uploaded).toEqual(["deploy"]);
    expect(server.skills.get("deploy")!.files[0]!.content).toContain("merged");
  });

  it("the same change on both sides is no conflict", async () => {
    await synced();
    server.setSkill("deploy", files("deploy", "same"));
    put(claude(), "deploy", "same");
    put(agents(), "deploy", "same");
    const r = await syncSkills(ctx());
    expect(r.conflicts).toEqual([]);
    expect(record.deploy!.version).toBe(2);
  });

  it("changed in two folders differently is reported as differing", async () => {
    await synced();
    put(claude(), "deploy", "one");
    put(agents(), "deploy", "two");
    expect((await syncSkills(ctx())).disagree.map((c) => c.name)).toEqual(["deploy"]);
    expect(server.skills.get("deploy")!.version).toBe(1);
  });

  it("removed here in every folder: written back, with a way to delete it everywhere", async () => {
    await synced();
    rmSync(join(claude(), "deploy"), { recursive: true });
    rmSync(join(agents(), "deploy"), { recursive: true });
    const r = await syncSkills(ctx());
    expect(r.restored).toEqual(["deploy"]);
    expect(read(claude(), "deploy")).toBe(md("deploy"));
    expect(server.skills.has("deploy")).toBe(true);
  });

  it("removed in one folder only: put back quietly", async () => {
    await synced();
    rmSync(join(agents(), "deploy"), { recursive: true });
    const r = await syncSkills(ctx());
    expect(r.uploaded).toEqual([]);
    expect(read(agents(), "deploy")).toBe(md("deploy"));
  });

  for (const [what, change] of [
    ["deleted", () => server.skills.delete("deploy")],
    ["turned off", () => (server.skills.get("deploy")!.enabled = false)],
    ["moved to the library", () => (server.skills.get("deploy")!.mode = "library")],
  ] as const) {
    it(`${what} in Anywhere: the folders move to backup`, async () => {
      await synced();
      change();
      const r = await syncSkills(ctx());
      expect(r.removed).toEqual(["deploy"]);
      expect(existsSync(join(claude(), "deploy"))).toBe(false);
      expect(existsSync(join(agents(), "deploy"))).toBe(false);
      expect(record.deploy).toBeUndefined();
      const backups = join(cfg(), "backup");
      const stamp = readdirSync(backups)[0]!;
      expect(readdirSync(join(backups, stamp, "skills")).length).toBeGreaterThan(0);
    });
  }

  it("never touches a skill folder it did not write and Anywhere does not have", async () => {
    await synced();
    // Library skill in Anywhere with the same name as a local folder: left alone, reported.
    server.setSkill("hero", files("hero"), { mode: "library" });
    put(claude(), "hero", "my own");
    const r = await syncSkills(ctx());
    expect(read(claude(), "hero")).toContain("my own");
    expect(r.cannot.map((c) => c.name)).toEqual(["hero"]);
  });
});

describe("symlinks", () => {
  it("a symlinked skill is written through its target and stays a symlink", async () => {
    put(agents(), "conductor");
    mkdirSync(claude(), { recursive: true });
    symlinkSync("../../.agents/skills/conductor", join(claude(), "conductor"));
    await syncSkills(ctx());
    server.setSkill("conductor", files("conductor", "new"));
    await syncSkills(ctx());
    expect(lstatSync(join(claude(), "conductor")).isSymbolicLink()).toBe(true);
    expect(read(agents(), "conductor")).toContain("new");
    expect(read(claude(), "conductor")).toContain("new");
  });
});

describe("what can't sync", () => {
  it("one skill that can't sync does not stop the others", async () => {
    mkdirSync(join(claude(), "pics"), { recursive: true });
    writeFileSync(join(claude(), "pics", "SKILL.md"), md("pics"));
    writeFileSync(join(claude(), "pics", "logo.png"), Buffer.from([0x89, 0x50]));
    put(claude(), "deploy");
    const r = await syncSkills(ctx());
    expect(r.uploaded).toEqual(["deploy"]);
    expect(r.cannot.map((c) => c.name)).toEqual(["pics"]);
    expect(existsSync(join(agents(), "pics"))).toBe(false);
  });

  it("an upload the server refuses is reported, not thrown", async () => {
    put(claude(), "deploy");
    server.rateLimit = 0;
    const realPut = api.putSkill.bind(api);
    api.putSkill = async () => {
      throw Object.assign(new Error("deploy looks like it contains a secret"), { status: 422, code: "contains_secret" });
    };
    const r = await syncSkills(ctx());
    api.putSkill = realPut;
    expect(r.cannot).toEqual([{ name: "deploy", reason: "deploy looks like it contains a secret" }]);
  });
});


describe("never touches what it doesn't own (review)", () => {
  it("a folder with the same name but no SKILL.md is left alone", async () => {
    server.setSkill("review", files("review"));
    mkdirSync(join(claude(), "review"), { recursive: true });
    writeFileSync(join(claude(), "review", "notes.md"), "work in progress");
    const r = await syncSkills(ctx());
    expect(readFileSync(join(claude(), "review", "notes.md"), "utf8")).toBe("work in progress");
    expect(existsSync(join(claude(), "review", "SKILL.md"))).toBe(false);
    expect(r.cannot.map((c) => c.name)).toContain("review");
  });

  it("a link to a folder outside the skills folders is not synced", async () => {
    const outside = join(home, "Projects", "x");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "SKILL.md"), md("x"));
    mkdirSync(claude(), { recursive: true });
    symlinkSync(outside, join(claude(), "x"));
    const r = await syncSkills(ctx());
    expect(server.skills.has("x")).toBe(false);
    expect(r.cannot.map((c) => c.name)).toContain("x");
  });

  it("a link to a folder outside the skills folders is never removed", async () => {
    const outside = join(home, "Projects", "x");
    mkdirSync(join(outside, ".git"), { recursive: true });
    writeFileSync(join(outside, "SKILL.md"), md("x"));
    mkdirSync(claude(), { recursive: true });
    symlinkSync(outside, join(claude(), "x"));
    record.x = { version: 1, digest: bundleDigest(files("x")) }; // as a cloned link file could claim
    await syncSkills(ctx());
    expect(existsSync(join(outside, ".git"))).toBe(true);
    expect(existsSync(join(outside, "SKILL.md"))).toBe(true);
  });

  it("two different local copies are reported as differing, not as Anywhere's copy", async () => {
    put(claude(), "deploy", "one");
    put(agents(), "deploy", "two");
    const r = await syncSkills(ctx());
    expect(r.conflicts).toEqual([]);
    expect(r.disagree.map((d) => d.name)).toEqual(["deploy"]);
    expect(r.disagree[0]!.paths.sort()).toEqual([join(agents(), "deploy"), join(claude(), "deploy")]);
  });

  it("asked which differing copy is right, it keeps that one and backs up the other", async () => {
    put(claude(), "deploy", "one");
    put(agents(), "deploy", "two");
    const r = await syncSkills(ctx({ yes: false, ask: async (q) => (q.includes("Which copy") ? "2" : "y") }));
    expect(r.disagree).toEqual([]);
    expect(server.skills.get("deploy")!.files[0]!.content).toContain("two");
    expect(read(claude(), "deploy")).toContain("two");
    const stamp = readdirSync(join(cfg(), "backup"))[0]!;
    expect(readdirSync(join(cfg(), "backup", stamp, "skills")).length).toBe(1);
  });

  it("a broken link inside a skill does not stop the others", async () => {
    put(claude(), "broken");
    symlinkSync("/does/not/exist.md", join(claude(), "broken", "x.md"));
    put(claude(), "deploy");
    const r = await syncSkills(ctx());
    expect(r.uploaded).toEqual(["deploy"]);
    expect(r.cannot.map((c) => c.name)).toContain("broken");
  });

  it("a local skill named like a proposal waiting for review is reported, not thrown", async () => {
    server.proposals.add("foo");
    put(claude(), "foo");
    put(claude(), "deploy");
    const r = await syncSkills(ctx());
    expect(r.uploaded).toEqual(["deploy"]);
    expect(r.cannot.map((c) => c.name)).toContain("foo");
  });

  it("a copy found in a folder synced for the first time is not taken as an edit", async () => {
    server.setSkill("deploy", files("deploy"));
    await syncSkills(ctx({ dirs: [{ key: "claude", dir: claude() }] }));
    put(agents(), "deploy", "agents had its own");
    const r = await syncSkills(ctx());
    expect(r.uploaded).toEqual([]);
    expect(server.skills.get("deploy")!.version).toBe(1);
    expect(r.disagree.map((d) => d.name)).toEqual(["deploy"]);
    expect(read(agents(), "deploy")).toContain("agents had its own");
  });
});

describe("time limit", () => {
  it("with a time limit set, a 429 is not waited out", async () => {
    const slept: number[] = [];
    const a = new Api(server.url, server.token, { sleep: async (ms) => void slept.push(ms) });
    a.signal = AbortSignal.timeout(5000);
    server.rateLimit = 1;
    server.retryAfter = "30";
    await expect(a.listSkills()).rejects.toThrow();
    expect(slept).toEqual([]);
  });
});
