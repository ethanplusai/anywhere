import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isPagePath } from "../src/sync.js";
import { World } from "./harness.js";

/*
 * Pushing to a project on a server with sharing. On a shared project every write says who it is
 * for, by the browser's rule: a me/ path is "me", anything else "shared". A server with sharing off
 * refuses `for`, so it is only sent when the project says it has a `sharing` field set.
 */

let w: World;
beforeEach(async () => {
  w = await new World().start();
  await w.linked();
});
afterEach(async () => {
  await w.stop();
});

const write = (rel: string, s: string) => {
  mkdirSync(dirname(join(w.anywhere, rel)), { recursive: true });
  writeFileSync(join(w.anywhere, rel), s);
};
const read = (rel: string) => readFileSync(join(w.anywhere, rel), "utf8");
const writes = () => w.server.log.filter((l) => l.method === "PUT" || l.method === "DELETE");

describe("push to a shared project", () => {
  it("sends for: shared for a shared page and for: me for a private note, and deletes with for", async () => {
    w.server.projects.get("acme")!.sharing = { role: "owner", otherName: "Sam" };
    w.server.setPage("acme", "topics/gone.md", "bye\n");
    await w.run(["pull"]);
    write("overview.md", "# Acme\n\nedited\n");
    write("me/todo.md", "mine\n");
    rmSync(join(w.anywhere, "topics/gone.md"));
    const r = await w.run(["push"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(w.server.page("acme", "overview.md")?.content).toBe("# Acme\n\nedited\n");
    expect(w.server.page("acme", "me/todo.md")?.content).toBe("mine\n");
    expect(w.server.page("acme", "topics/gone.md")).toBeUndefined();
    const sent = writes().map((l) => ({ method: l.method, path: l.path, for: (l.body as { for?: string } | undefined)?.for }));
    expect(sent).toContainEqual({ method: "PUT", path: "/api/v1/projects/acme/pages/overview.md", for: "shared" });
    expect(sent).toContainEqual({ method: "PUT", path: "/api/v1/projects/acme/pages/me/todo.md", for: "me" });
    expect(sent.find((s) => s.method === "DELETE")?.path).toBe("/api/v1/projects/acme/pages/topics/gone.md?baseVersion=1&for=shared");
  });

  it("never sends for to a server with sharing off, or on a project nobody shares", async () => {
    write("overview.md", "# Acme\n\none\n");
    expect((await w.run(["push"])).code).toBe(0);
    w.server.projects.get("acme")!.sharing = null;
    write("overview.md", "# Acme\n\ntwo\n");
    expect((await w.run(["push"])).code).toBe(0);
    expect(w.server.page("acme", "overview.md")?.content).toBe("# Acme\n\ntwo\n");
    for (const l of writes()) expect(l.body as object).not.toHaveProperty("for");
  });
});

describe("private notes in a folder", () => {
  it("accepts me/ followed by a page path, and nothing deeper", () => {
    expect(isPagePath("me/todo.md")).toBe(true);
    expect(isPagePath("me/topics/x.md")).toBe(true);
    expect(isPagePath("me/me/x.md")).toBe(false);
    expect(isPagePath("me/a/b/c.md")).toBe(false);
    expect(isPagePath("topics/a/b.md")).toBe(false);
  });

  it("pulls and pushes me/topics/x.md without a warning", async () => {
    w.server.projects.get("acme")!.sharing = { role: "member", otherName: "Ann" };
    w.server.setPage("acme", "me/topics/x.md", "one\n");
    const p = await w.run(["pull"]);
    expect(p.code).toBe(0);
    expect(p.err).toBe("");
    expect(p.out).not.toContain("not a page path");
    expect(read("me/topics/x.md")).toBe("one\n");
    write("me/topics/x.md", "two\n");
    const r = await w.run(["push"]);
    expect(r.code).toBe(0);
    expect(r.out + r.err).not.toContain("not a page path");
    expect(w.server.page("acme", "me/topics/x.md")?.content).toBe("two\n");
    expect(existsSync(join(w.anywhere, "me/topics/x.md"))).toBe(true);
  });
});
