import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installClaudeHook } from "../src/setup/hooks.js";
import { World } from "./harness.js";

/*
 * anywr sync --setup: which server, which agent locations, the start-up step, and the coding
 * agents' connections to Anywhere. Then the first sync.
 */

let w: World;
beforeEach(async () => {
  w = await new World().start();
  const l = await w.run(["login", w.url, "--token", w.server.token]);
  if (l.code !== 0) throw new Error(l.err);
  for (const d of [".claude", ".codex"]) mkdirSync(join(w.root, d), { recursive: true });
});
afterEach(async () => {
  await w.stop();
});

const md = (name: string, body = "Do it.") => `---\nname: ${name}\ndescription: Ships it\n---\n${body}\n`;
const state = () => JSON.parse(readFileSync(join(w.cfg, "sync.json"), "utf8"));
const settings = () => JSON.parse(readFileSync(join(w.root, ".claude/settings.json"), "utf8"));
function put(dir: string, name: string, body?: string): void {
  mkdirSync(join(w.root, dir, name), { recursive: true });
  writeFileSync(join(w.root, dir, name, "SKILL.md"), md(name, body));
}

describe("anywr sync --setup", () => {
  it("setup records the server and the chosen locations", async () => {
    w.answers.push("y", "n", "y", "y", "y"); // claude skills yes, agents skills no, CLAUDE.md, AGENTS.md, hook
    const r = await w.run(["sync", "--setup"]);
    expect(r.code).toBe(0);
    const s = state();
    expect(s.server).toBe(w.url);
    expect(s.setupAt).toBeTruthy();
    expect(s.locations).toMatchObject({ claude: true, agents: false });
  });

  it("--yes turns every location on and runs the first sync", async () => {
    put(".claude/skills", "deploy");
    const r = await w.run(["sync", "--setup", "--yes"]);
    expect(r.code).toBe(0);
    expect(w.server.skills.has("deploy")).toBe(true);
    expect(readFileSync(join(w.root, ".agents/skills/deploy/SKILL.md"), "utf8")).toBe(md("deploy"));
  });

  it("refuses without a login", async () => {
    await w.run(["logout"]);
    const r = await w.run(["sync", "--setup", "--yes"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("anywr login");
  });

  it("the Claude hook is added once and keeps other settings", async () => {
    writeFileSync(join(w.root, ".claude/settings.json"), JSON.stringify({ model: "x", hooks: { Stop: [{ hooks: [{ type: "command", command: "echo" }] }] } }));
    await w.run(["sync", "--setup", "--yes"]);
    await w.run(["sync", "--setup", "--yes"]);
    const s = settings();
    expect(s.model).toBe("x");
    expect(s.hooks.Stop).toHaveLength(1);
    expect(s.hooks.SessionStart).toEqual([{ hooks: [{ type: "command", command: "anywr sync --quiet", timeout: 10 }] }]);
  });

  it("installClaudeHook says when it is already there", async () => {
    const env = { HOME: w.root } as NodeJS.ProcessEnv;
    expect(await installClaudeHook(env)).toBe("added");
    expect(await installClaudeHook(env)).toBe("already");
  });

  it("setup offers to move ~/.codex/skills copies and backs them up on yes", async () => {
    put(".claude/skills", "deploy");
    put(".codex/skills", "deploy");
    put(".codex/skills", "codex-only");
    const r = await w.run(["sync", "--setup", "--yes"]);
    expect(r.code).toBe(0);
    expect(existsSync(join(w.root, ".codex/skills/deploy"))).toBe(false);
    expect(existsSync(join(w.root, ".codex/skills/codex-only"))).toBe(true);
    const stamp = readdirSync(join(w.cfg, "backup"))[0]!;
    expect(existsSync(join(w.cfg, "backup", stamp, "codex-skills", "deploy", "SKILL.md"))).toBe(true);
  });

  it("a connector URL without skills=files is fixed only on yes", async () => {
    const claudeJson = join(w.root, ".claude.json");
    writeFileSync(claudeJson, JSON.stringify({ mcpServers: { anywhere: { type: "http", url: "https://mcp.example.com/mcp" }, other: { type: "http", url: "https://x.example/mcp" } } }));
    writeFileSync(join(w.root, ".codex/config.toml"), '[mcp_servers.anywhere]\nurl = "https://mcp.example.com/mcp"\n');
    // Everything yes except the connector change.
    w.answers.push("y", "y", "y", "y", "y", "n");
    await w.run(["sync", "--setup"]);
    expect(JSON.parse(readFileSync(claudeJson, "utf8")).mcpServers.anywhere.url).toBe("https://mcp.example.com/mcp");
    await w.run(["sync", "--setup", "--yes"]);
    const fixed = JSON.parse(readFileSync(claudeJson, "utf8"));
    expect(fixed.mcpServers.anywhere.url).toBe("https://mcp.example.com/mcp?skills=files");
    expect(fixed.mcpServers.other.url).toBe("https://x.example/mcp");
    expect(readFileSync(join(w.root, ".codex/config.toml"), "utf8")).toContain('url = "https://mcp.example.com/mcp?skills=files"');
  });
});

describe("anywr sync --quiet", () => {
  async function setUpDone(): Promise<void> {
    await w.run(["sync", "--setup", "--yes"]);
  }

  it("sync --quiet against an unreachable server exits 0 and changes nothing", async () => {
    await setUpDone();
    const before = readFileSync(join(w.cfg, "sync.json"), "utf8");
    await w.server.stop();
    put(".claude/skills", "deploy");
    const r = await w.run(["sync", "--quiet"]);
    expect(r).toMatchObject({ code: 0, err: "" });
    expect(readFileSync(join(w.cfg, "sync.json"), "utf8")).toBe(before);
    await w.server.start(); // so afterEach can stop it
  });

  it("sync --quiet against a server that never answers returns within 6 seconds", async () => {
    await setUpDone();
    w.server.hang = true;
    const t0 = Date.now();
    const r = await w.run(["sync", "--quiet"]);
    expect(r.code).toBe(0);
    expect(Date.now() - t0).toBeLessThan(6000);
  }, 10000);

  it("a conflict reaches the agent on stdout", async () => {
    await setUpDone();
    w.server.setSkill("deploy", [{ path: "SKILL.md", content: md("deploy", "theirs") }]);
    put(".claude/skills", "deploy", "mine");
    const r = await w.run(["sync", "--quiet"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Conflict: deploy");
  });
});
