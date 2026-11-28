import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createUser } from "../src/auth/users.js";
import { DEFAULT_LIMITS } from "../src/config.js";
import type { Db } from "../src/db/db.js";
import { AppError } from "../src/service/errors.js";
import { createInstructionsService, type InstructionsService } from "../src/service/instructions.js";
import { freshDb } from "./helpers.js";

/*
 * A person's main agent file (CLAUDE.md, AGENTS.md, GEMINI.md): one versioned document per
 * account, the master copy anywr sync writes to every agent.
 */

let db: Db;
let svc: InstructionsService;
let me: string;

beforeEach(async () => {
  db = await freshDb();
  svc = createInstructionsService(db, { ...DEFAULT_LIMITS, revisionsKept: 3 });
  me = (await createUser(db, "me@example.com", { verified: true })).id;
});
afterEach(async () => {
  await db.close();
});

async function errOf(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof AppError) return err;
    throw err;
  }
  throw new Error("no error");
}
const storage = async () => Number((await db.query<{ s: string }>("SELECT storage_bytes AS s FROM users WHERE id = $1", [me]))[0]!.s);

describe("instructions", () => {
  it("first save needs base 0 and returns version 1", async () => {
    expect(await svc.get(me)).toBeNull();
    expect((await errOf(svc.save(me, "# Rules\n", { baseVersion: 1, actor: "web" }))).code).toBe("version_conflict");
    const s = await svc.save(me, "# Rules\n", { baseVersion: 0, actor: "web" });
    expect(s.version).toBe(1);
    expect(await svc.get(me)).toMatchObject({ version: 1, content: "# Rules\n", actor: "web" });
  });

  it("a stale base is a version_conflict carrying the current version", async () => {
    await svc.save(me, "one", { baseVersion: 0, actor: "web" });
    await svc.save(me, "two", { baseVersion: 1, actor: "cli" });
    const e = await errOf(svc.save(me, "three", { baseVersion: 1, actor: "cli" }));
    expect(e.status).toBe(409);
    expect(e.extra.current).toMatchObject({ version: 2, content: "two" });
  });

  it("refuses a secret", async () => {
    const e = await errOf(svc.save(me, `token ghp_${"a1B2".repeat(9)}`, { baseVersion: 0, actor: "web" }));
    expect(e.code).toBe("contains_secret");
  });

  it("refuses over 131072 bytes", async () => {
    expect((await errOf(svc.save(me, "x".repeat(131073), { baseVersion: 0, actor: "web" }))).code).toBe("too_large");
    expect((await svc.save(me, "x".repeat(131072), { baseVersion: 0, actor: "web" })).version).toBe(1);
  });

  it("keeps revisionsKept versions and charges storage", async () => {
    for (let i = 0; i < 5; i++) await svc.save(me, `v${i}xx`, { baseVersion: i, actor: "web" });
    expect((await svc.versions(me)).map((v) => v.version)).toEqual([5, 4, 3]);
    expect(await storage()).toBe(3 * 4);
  });

  it("restore makes a new version with the old text", async () => {
    await svc.save(me, "one", { baseVersion: 0, actor: "web" });
    await svc.save(me, "two", { baseVersion: 1, actor: "web" });
    const r = await svc.restore(me, 1, "web");
    expect(r.version).toBe(3);
    expect((await svc.get(me))!.content).toBe("one");
    expect((await errOf(svc.restore(me, 9, "web"))).code).toBe("not_found");
  });
});
