import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Api } from "../src/api.js";
import { syncInstructions, type InstructionsCtx } from "../src/setup/instructions-sync.js";
import type { SyncState } from "../src/setup/state.js";
import { FakeServer } from "./fake-server.js";

/*
 * One main agent file for every agent: CLAUDE.md, AGENTS.md and GEMINI.md all hold Anywhere's
 * master copy, and an edit to any of them goes back to it.
 */

let server: FakeServer;
let home: string;
let api: Api;
let state: SyncState;
beforeEach(async () => {
  server = new FakeServer();
  const url = await server.start();
  home = mkdtempSync(join(tmpdir(), "anywr-ins-"));
  api = new Api(url, server.token, { sleep: async () => {} });
  state = { server: url, locations: {}, skills: {}, setupAt: "x" };
  for (const d of [".claude", ".codex", ".gemini"]) mkdirSync(join(home, d));
});
afterEach(async () => {
  await server.stop();
  rmSync(home, { recursive: true, force: true });
});

const cfg = () => join(home, "config");
const path = { claude: () => join(home, ".claude/CLAUDE.md"), codex: () => join(home, ".codex/AGENTS.md"), gemini: () => join(home, ".gemini/GEMINI.md") };
const read = (p: string) => readFileSync(p, "utf8");
function ctx(over: Partial<InstructionsCtx> = {}): InstructionsCtx {
  return { api, env: { HOME: home, ANYWR_CONFIG_DIR: cfg() } as NodeJS.ProcessEnv, state, yes: true, now: () => new Date("2026-11-28T12:00:00Z"), ...over };
}

describe("first sync", () => {
  it("one local file becomes the master", async () => {
    writeFileSync(path.claude(), "# Mine\n");
    const r = await syncInstructions(ctx());
    expect(r.action).toBe("uploaded");
    expect(server.instructions).toEqual({ version: 1, content: "# Mine\n" });
    expect(read(path.codex())).toBe("# Mine\n");
    expect(read(path.gemini())).toBe("# Mine\n");
    expect(state.instructions!.version).toBe(1);
  });

  it("all the same is one master too", async () => {
    for (const p of Object.values(path)) writeFileSync(p(), "same\n");
    expect((await syncInstructions(ctx())).action).toBe("uploaded");
  });

  it("different files ask which to keep and back up the others", async () => {
    writeFileSync(path.claude(), "claude rules\n");
    writeFileSync(path.codex(), "codex rules\n");
    const asked: string[] = [];
    const r = await syncInstructions(ctx({ yes: false, ask: async (q) => (asked.push(q), "codex") }));
    expect(asked[0]).toContain(path.claude());
    expect(asked[0]).toContain(path.codex());
    expect(r.action).toBe("chose");
    expect(server.instructions!.content).toBe("codex rules\n");
    expect(read(path.claude())).toBe("codex rules\n");
    const stamp = readdirSync(join(cfg(), "backup"))[0]!;
    expect(read(join(cfg(), "backup", stamp, "claude-CLAUDE.md"))).toBe("claude rules\n");
  });

  it("--yes refuses when files differ", async () => {
    writeFileSync(path.claude(), "a\n");
    writeFileSync(path.codex(), "b\n");
    await expect(syncInstructions(ctx({ yes: true }))).rejects.toThrow("Your agent files differ. Run anywr sync without --yes to choose one.");
    expect(server.instructions).toBeNull();
  });

  it("Anywhere's copy is written where there is none", async () => {
    server.setInstructions("# Master\n");
    const r = await syncInstructions(ctx());
    expect(r.action).toBe("written");
    expect(read(path.codex())).toBe("# Master\n");
  });

  it("a local file that differs from Anywhere's is a conflict", async () => {
    server.setInstructions("# Master\n");
    writeFileSync(path.claude(), "# Local\n");
    const r = await syncInstructions(ctx());
    expect(r.action).toBe("conflict");
    expect(read(r.conflictPath!)).toBe("# Master\n");
    expect(read(path.claude())).toBe("# Local\n");
  });
});

describe("after the first sync", () => {
  beforeEach(async () => {
    writeFileSync(path.claude(), "v1\n");
    await syncInstructions(ctx());
  });

  it("an edit in AGENTS.md uploads and rewrites CLAUDE.md and GEMINI.md", async () => {
    writeFileSync(path.codex(), "v2 from codex\n");
    const r = await syncInstructions(ctx());
    expect(r.action).toBe("uploaded");
    expect(server.instructions).toEqual({ version: 2, content: "v2 from codex\n" });
    expect(read(path.claude())).toBe("v2 from codex\n");
    expect(read(path.gemini())).toBe("v2 from codex\n");
  });

  it("a change in Anywhere is written everywhere", async () => {
    server.setInstructions("from the browser\n");
    expect((await syncInstructions(ctx())).action).toBe("written");
    expect(read(path.gemini())).toBe("from the browser\n");
  });

  it("changed on both sides leaves a conflict copy and keeps it open until it is deleted", async () => {
    server.setInstructions("theirs\n");
    writeFileSync(path.claude(), "mine\n");
    const r = await syncInstructions(ctx());
    expect(r.action).toBe("conflict");
    expect(r.conflictPath).toBe(join(cfg(), "conflicts", "claude-CLAUDE.md"));
    expect(read(path.claude())).toBe("mine\n");
    expect((await syncInstructions(ctx())).action).toBe("conflict");
    rmSync(r.conflictPath!);
    writeFileSync(path.claude(), "merged\n");
    expect((await syncInstructions(ctx())).action).toBe("uploaded");
    expect(server.instructions!.content).toBe("merged\n");
  });

  it("two files changed differently are reported as differing", async () => {
    writeFileSync(path.claude(), "a\n");
    writeFileSync(path.codex(), "b\n");
    expect((await syncInstructions(ctx())).action).toBe("differ");
    expect(server.instructions!.version).toBe(1);
  });

  it("nothing changed: nothing happens, and a missing file is put back", async () => {
    rmSync(path.gemini());
    expect((await syncInstructions(ctx())).action).toBe("none");
    expect(read(path.gemini())).toBe("v1\n");
  });
});

describe("locations", () => {
  it("a location whose agent folder is missing is not created", async () => {
    rmSync(join(home, ".gemini"), { recursive: true });
    writeFileSync(path.claude(), "x\n");
    await syncInstructions(ctx());
    expect(existsSync(join(home, ".gemini"))).toBe(false);
  });

  it("a location turned off is left alone", async () => {
    state.locations["AGENTS.md"] = false;
    writeFileSync(path.claude(), "x\n");
    await syncInstructions(ctx());
    expect(existsSync(path.codex())).toBe(false);
  });
});

describe("review fixes", () => {
  it("a file in a newly synced location is backed up and replaced, not uploaded", async () => {
    state.locations["GEMINI.md"] = false;
    writeFileSync(path.claude(), "master\n");
    await syncInstructions(ctx());
    writeFileSync(path.gemini(), "gemini's own\n");
    state.locations["GEMINI.md"] = true;
    const r = await syncInstructions(ctx());
    expect(r.action).not.toBe("uploaded");
    expect(server.instructions).toEqual({ version: 1, content: "master\n" });
    expect(read(path.gemini())).toBe("master\n");
    const stamp = readdirSync(join(cfg(), "backup"))[0]!;
    expect(read(join(cfg(), "backup", stamp, "gemini-GEMINI.md"))).toBe("gemini's own\n");
  });

  it("a conflict with differing local files resolves once merged into the named file", async () => {
    server.setInstructions("C\n");
    writeFileSync(path.claude(), "A\n");
    writeFileSync(path.codex(), "B\n");
    const r = await syncInstructions(ctx());
    expect(r.action).toBe("conflict");
    rmSync(r.conflictPath!);
    const named = r.conflictPath!.includes("claude-") ? path.claude() : path.codex();
    writeFileSync(named, "merged\n");
    const done = await syncInstructions(ctx());
    expect(done.action).toBe("uploaded");
    expect(server.instructions!.content).toBe("merged\n");
    expect(read(path.claude())).toBe("merged\n");
    expect(read(path.codex())).toBe("merged\n");
  });

  it("two files edited differently with no change in Anywhere are reported as differing", async () => {
    writeFileSync(path.claude(), "v1\n");
    await syncInstructions(ctx());
    writeFileSync(path.claude(), "a\n");
    writeFileSync(path.codex(), "b\n");
    const r = await syncInstructions(ctx());
    expect(r.action).toBe("differ");
    expect(server.instructions!.version).toBe(1);
  });

  it("a file that isn't UTF-8 is not synced", async () => {
    writeFileSync(path.claude(), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
    const r = await syncInstructions(ctx());
    expect(r.action).toBe("cannot");
    expect(server.instructions).toBeNull();
  });
});
