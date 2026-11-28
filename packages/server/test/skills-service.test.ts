import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createUser } from "../src/auth/users.js";
import { DEFAULT_LIMITS, type Limits } from "../src/config.js";
import type { Db } from "../src/db/db.js";
import { AppError } from "../src/service/errors.js";
import { createSkillService, type SkillService } from "../src/service/skills.js";
import { bundleDigest, type SkillFileInput } from "../src/skills/bundle.js";
import { freshDb } from "./helpers.js";

let db: Db;
let svc: SkillService;
let me: string;
let other: string;

beforeEach(async () => {
  db = await freshDb();
  svc = createSkillService(db, DEFAULT_LIMITS);
  me = (await createUser(db, "me@example.com", { verified: true })).id;
  other = (await createUser(db, "other@example.com", { verified: true })).id;
});
afterEach(async () => {
  await db.close();
});

const files = (body = "Run the deploy.", name = "deploy", description = "Ships it"): SkillFileInput[] => [
  { path: "SKILL.md", content: `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n` },
];

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof AppError) return err.code;
    throw err;
  }
  return "no error";
}

const storage = async (userId: string) => Number((await db.query<{ s: string }>("SELECT storage_bytes AS s FROM users WHERE id = $1", [userId]))[0]!.s);

describe("skills", () => {
  it("saves and publishes a new skill", async () => {
    const s = await svc.save(me, "deploy", files(), { baseVersion: 0, actor: "web" });
    expect(s).toMatchObject({ name: "deploy", description: "Ships it", state: "on", publishedVersion: 1, latestVersion: 1, pending: null, containsCode: false });
    expect((await svc.list(me)).map((x) => x.name)).toEqual(["deploy"]);
    const served = await svc.served(me);
    expect(served.map((b) => b.name)).toEqual(["deploy"]);
    expect(served[0]!.files[0]!.content).toContain("Run the deploy.");
  });

  it("refuses a save from an old version, and publishes from the current one", async () => {
    await svc.save(me, "deploy", files(), { baseVersion: 0, actor: "web" });
    expect(await codeOf(svc.save(me, "deploy", files("two"), { baseVersion: 0, actor: "web" }))).toBe("version_conflict");
    const s = await svc.save(me, "deploy", files("two"), { baseVersion: 1, actor: "web" });
    expect(s.publishedVersion).toBe(2);
    expect((await svc.served(me))[0]!.files[0]!.content).toContain("two");
  });

  it("turns a skill off and on", async () => {
    await svc.save(me, "deploy", files(), { baseVersion: 0, actor: "web" });
    await svc.setEnabled(me, "deploy", false);
    expect((await svc.list(me))[0]!.state).toBe("off");
    expect(await svc.served(me)).toEqual([]);
    await svc.setEnabled(me, "deploy", true);
    expect((await svc.served(me)).length).toBe(1);
  });

  it("keeps a proposed new skill away from agents until it is published", async () => {
    const p = await svc.propose(me, "deploy", files(), "app:Claude");
    expect(p).toEqual({ version: 1, created: true });
    const [s] = await svc.list(me);
    expect(s).toMatchObject({ state: "proposed", publishedVersion: null, pending: { version: 1, baseVersion: null, actor: "app:Claude" } });
    expect(await svc.served(me)).toEqual([]);
    expect((await svc.get(me, "deploy")).bundle.files[0]!.content).toContain("Run the deploy.");
    await svc.publishPending(me, "deploy", 1, "web");
    expect((await svc.served(me)).length).toBe(1);
    expect((await svc.list(me))[0]).toMatchObject({ state: "on", pending: null, publishedVersion: 1 });
  });

  it("serves the published version while a change is proposed, then the change once published", async () => {
    await svc.save(me, "deploy", files("one"), { baseVersion: 0, actor: "web" });
    const p = await svc.propose(me, "deploy", files("proposed"), "app:Claude", 1);
    expect(p).toEqual({ version: 2, created: false });
    expect((await svc.served(me))[0]!.files[0]!.content).toContain("one");
    expect((await svc.get(me, "deploy")).version).toBe(1);
    await svc.publishPending(me, "deploy", 2, "web");
    expect((await svc.served(me))[0]!.files[0]!.content).toContain("proposed");
    expect((await svc.list(me))[0]!.pending).toBeNull();
  });

  it("refuses to publish a proposal made before the person's latest edit", async () => {
    await svc.save(me, "deploy", files("one"), { baseVersion: 0, actor: "web" });
    await svc.propose(me, "deploy", files("proposed"), "app:Claude", 1); // version 2, base 1
    await svc.save(me, "deploy", files("edited"), { baseVersion: 2, actor: "web" }); // version 3
    expect(await codeOf(svc.publishPending(me, "deploy", 2, "web"))).toBe("version_conflict");
    expect((await svc.served(me))[0]!.files[0]!.content).toContain("edited");
  });

  it("keeps one proposal: a new one replaces the last", async () => {
    await svc.save(me, "deploy", files("one"), { baseVersion: 0, actor: "web" });
    await svc.propose(me, "deploy", files("first"), "app:Claude", 1);
    const second = await svc.propose(me, "deploy", files("second"), "app:Claude", 1);
    expect((await svc.list(me))[0]!.pending!.version).toBe(second.version);
    expect((await svc.versions(me, "deploy")).map((v) => v.version)).toEqual([second.version, 1]);
  });

  it("removes a never-published skill when its proposal is dismissed", async () => {
    await svc.propose(me, "deploy", files(), "app:Claude");
    await svc.dismissPending(me, "deploy", 1);
    expect(await svc.list(me)).toEqual([]);
  });

  it("dismisses a proposed change and keeps the published version", async () => {
    await svc.save(me, "deploy", files("one"), { baseVersion: 0, actor: "web" });
    await svc.propose(me, "deploy", files("two"), "app:Claude", 1);
    await svc.dismissPending(me, "deploy", 2);
    expect((await svc.list(me))[0]).toMatchObject({ state: "on", pending: null, publishedVersion: 1 });
  });

  it("never shows one person's skills to another", async () => {
    await svc.save(me, "deploy", files(), { baseVersion: 0, actor: "web" });
    expect(await svc.list(other)).toEqual([]);
    expect(await svc.served(other)).toEqual([]);
    expect(await codeOf(svc.get(other, "deploy"))).toBe("not_found");
    expect(await codeOf(svc.remove(other, "deploy"))).toBe("not_found");
    expect(await codeOf(svc.setEnabled(other, "deploy", false))).toBe("not_found");
    expect(await codeOf(svc.propose(other, "deploy", files(), "app:x").then(() => svc.served(me)))).toBe("no error");
    expect((await svc.served(me))[0]!.files[0]!.content).toContain("Run the deploy.");
  });

  it("counts versions in storage, refuses what does not fit, and gives the bytes back on delete", async () => {
    const before = await storage(me);
    const one = (await svc.save(me, "deploy", files(), { baseVersion: 0, actor: "web" })).size;
    expect(await storage(me)).toBe(before + one);
    const tight: Limits = { ...DEFAULT_LIMITS, maxBytesPerUser: before + one + 10 };
    const tightSvc = createSkillService(db, tight);
    expect(await codeOf(tightSvc.save(me, "deploy", files("x".repeat(50)), { baseVersion: 1, actor: "web" }))).toBe("quota_exceeded");
    expect((await svc.versions(me, "deploy")).length).toBe(1);
    await svc.remove(me, "deploy");
    expect(await storage(me)).toBe(before);
  });

  it("an account can hold 200 skills", async () => {
    for (let i = 0; i < 200; i++) await svc.save(me, `s${i}`, files("x", `s${i}`), { baseVersion: 0, actor: "web" });
    expect(await codeOf(svc.save(me, "s200", files("x", "s200"), { baseVersion: 0, actor: "web" }))).toBe("quota_exceeded");
    expect(await codeOf(svc.propose(me, "s200", files("x", "s200"), "app:x"))).toBe("quota_exceeded");
  });

  it("keeps the last versions but never trims the published or pending one", async () => {
    const few = createSkillService(db, { ...DEFAULT_LIMITS, revisionsKept: 3 });
    await few.save(me, "deploy", files("v1"), { baseVersion: 0, actor: "web" });
    await few.setEnabled(me, "deploy", true);
    await few.propose(me, "deploy", files("p"), "app:x", 1); // 2, pending
    for (let v = 3; v <= 6; v++) await few.save(me, "deploy", files(`v${v}`), { baseVersion: v - 1, actor: "web" });
    const kept = (await few.versions(me, "deploy")).map((v) => v.version);
    expect(kept).toContain(6);
    expect(kept).toContain(2);
    expect(kept.length).toBeLessThanOrEqual(4);
  });

  it("restores an old version as a new published one", async () => {
    await svc.save(me, "deploy", files("one"), { baseVersion: 0, actor: "web" });
    await svc.save(me, "deploy", files("two"), { baseVersion: 1, actor: "web" });
    const s = await svc.restore(me, "deploy", 1, "web");
    expect(s.publishedVersion).toBe(3);
    expect((await svc.served(me))[0]!.files[0]!.content).toContain("one");
  });

  it("refuses a change proposed from a version the person has since replaced", async () => {
    await svc.save(me, "deploy", files("one"), { baseVersion: 0, actor: "web" });
    await svc.save(me, "deploy", files("two"), { baseVersion: 1, actor: "web" }); // the agent read 1
    expect(await codeOf(svc.propose(me, "deploy", files("rewrite of one"), "app:Claude", 1))).toBe("version_conflict");
    expect(await codeOf(svc.propose(me, "deploy", files("no version"), "app:Claude"))).toBe("version_conflict");
    expect((await svc.list(me))[0]!.pending).toBeNull();
    expect((await svc.propose(me, "deploy", files("rewrite of two"), "app:Claude", 2)).version).toBe(3);
  });

  it("still serves, lists and deletes a stored skill that today's checks would refuse", async () => {
    await svc.save(me, "deploy", files(), { baseVersion: 0, actor: "web" });
    // As if the checks were tightened after it was saved: no description, and a reserved-looking file.
    await db.query("UPDATE skill_versions SET files = $1", [JSON.stringify([{ path: "SKILL.md", content: "---\nname: deploy\n---\nOld.\n" }, { path: "notes.exe", content: "x" }])]);
    const served = await svc.served(me);
    expect(served[0]!.files.map((f) => f.path)).toEqual(["SKILL.md", "notes.exe"]);
    expect((await svc.list(me))[0]!.name).toBe("deploy");
    expect((await svc.get(me, "deploy")).bundle.files[0]!.content).toContain("Old.");
    await svc.remove(me, "deploy");
    expect(await svc.list(me)).toEqual([]);
  });
});

describe("Always, Library and tags", () => {
  it("new skills are always, with no tags", async () => {
    const s = await svc.save(me, "deploy", files(), { baseVersion: 0, actor: "web" });
    expect(s).toMatchObject({ mode: "always", tags: [] });
    expect(s.digest).toBe(bundleDigest(files()));
  });

  it("setTags keeps at most 10 and refuses bad ones", async () => {
    await svc.save(me, "deploy", files(), { baseVersion: 0, actor: "web" });
    await svc.setTags(me, "deploy", ["web", "acme", "web"]);
    expect((await svc.list(me))[0]!.tags).toEqual(["acme", "web"]);
    const eleven = Array.from({ length: 11 }, (_, i) => `t${i}`);
    expect(await codeOf(svc.setTags(me, "deploy", eleven))).toBe("invalid_body");
    expect(await codeOf(svc.setTags(me, "deploy", ["Bad Tag"]))).toBe("invalid_body");
    expect(await codeOf(svc.setTags(other, "deploy", ["web"]))).toBe("not_found");
  });

  it("served filters by mode and tags", async () => {
    await svc.save(me, "deploy", files(), { baseVersion: 0, actor: "web" });
    await svc.save(me, "hero", files("x", "hero"), { baseVersion: 0, actor: "web" });
    await svc.setMode(me, "hero", "library");
    await svc.setTags(me, "hero", ["web-design"]);
    expect((await svc.served(me)).map((b) => b.name)).toEqual(["deploy", "hero"]);
    expect((await svc.served(me, { mode: "always" })).map((b) => b.name)).toEqual(["deploy"]);
    const lib = await svc.served(me, { mode: "library", tags: ["web-design"] });
    expect(lib.map((b) => [b.name, b.mode, b.tags])).toEqual([["hero", "library", ["web-design"]]]);
    expect(await svc.served(me, { mode: "library", tags: ["acme"] })).toEqual([]);
    expect(await codeOf(svc.setMode(me, "hero", "sometimes" as never))).toBe("invalid_body");
  });

  it("saveSynced bases on the published version, not a waiting proposal", async () => {
    await svc.save(me, "deploy", files(), { baseVersion: 0, actor: "web" });
    await svc.propose(me, "deploy", files("proposed"), "app:x", 1);
    const s = await svc.saveSynced(me, "deploy", files("from disk"), { baseVersion: 1, actor: "cli" });
    expect(s).toMatchObject({ publishedVersion: 3, pending: { version: 2, baseVersion: 1 } });
    expect((await svc.served(me))[0]!.files[0]!.content).toContain("from disk");
  });

  it("saveSynced refuses a stale base and creates with base 0", async () => {
    const c = await svc.saveSynced(me, "deploy", files(), { baseVersion: 0, actor: "cli" });
    expect(c).toMatchObject({ publishedVersion: 1, mode: "always" });
    await svc.save(me, "deploy", files("two"), { baseVersion: 1, actor: "web" });
    expect(await codeOf(svc.saveSynced(me, "deploy", files("three"), { baseVersion: 1, actor: "cli" }))).toBe("version_conflict");
    expect(await codeOf(svc.saveSynced(me, "deploy", files("three"), { baseVersion: 0, actor: "cli" }))).toBe("version_conflict");
  });
});
