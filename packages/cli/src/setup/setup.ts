import { existsSync } from "node:fs";
import { cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { Api } from "../api.js";
import { normalizeServer, readCredentials, tokenFor } from "../config.js";
import { CliError } from "../errors.js";
import { discover, managedElsewhere } from "./discover.js";
import { findConnections, flagConnections, installClaudeHook } from "./hooks.js";
import { claudeRoot, codexSkillsDir, mainFiles, skillDirs } from "./locations.js";
import { backupDir, readState, writeState, type SyncState } from "./state.js";

/*
 * anywr sync --setup, once per computer: which server holds the master copy, which agent locations
 * to keep in step, Codex's old copies of skills now in ~/.agents/skills, the start-up step, and
 * the coding agents' connections. Each change to the person's files is asked first, unless --yes.
 */

export type SetupEnv = {
  env: NodeJS.ProcessEnv;
  stdout: (s: string) => void;
  ask?: (question: string) => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
  now: () => Date;
};

export async function runSetup(o: { yes: boolean; server?: string | undefined }, e: SetupEnv): Promise<SyncState> {
  const creds = await readCredentials(e.env);
  const server = o.server ? normalizeServer(o.server) : e.env["ANYWR_SERVER"] ? normalizeServer(e.env["ANYWR_SERVER"]) : creds.default;
  if (!server || !creds.servers[server]) throw new CliError("Sign in first: anywr login <server-url>");

  /** A yes/no question whose answer is yes unless the person says no. */
  const yes = async (q: string): Promise<boolean> => {
    if (o.yes || !e.ask) return o.yes;
    return !/^n(o)?$/i.test((await e.ask(`${q} [Y/n] `)).trim());
  };

  const old = await readState(e.env);
  const state: SyncState = old && old.server === server ? old : { server, locations: {}, skills: {} };
  e.stdout(`Syncing with ${server}.\n`);

  for (const d of skillDirs(e.env)) state.locations[d.key] = await yes(`Keep skills in ${d.dir} in step?`);
  for (const f of mainFiles(e.env)) state.locations[basename(f.path)] = await yes(`Keep ${f.path} in step?`);

  // Codex reads ~/.agents/skills too, so its own copies of synced skills would show twice.
  const codex = codexSkillsDir(e.env);
  if (state.locations.agents !== false && existsSync(codex)) {
    const api = new Api(server, await tokenFor(e.env, server), e.sleep ? { sleep: e.sleep } : {});
    const synced = new Set([
      ...(await discover(skillDirs(e.env).filter((d) => state.locations[d.key] !== false))).skills.map((s) => s.name),
      ...(await api.listSkills()).filter((s) => s.mode === "always" && s.enabled).map((s) => s.name),
    ]);
    const copies: string[] = [];
    for (const name of (await readdir(codex)).sort()) {
      if (managedElsewhere(name) || !synced.has(name)) continue;
      if (await stat(join(codex, name, "SKILL.md")).then(() => true, () => false)) copies.push(name);
    }
    if (copies.length && (await yes(`${copies.length} skill${copies.length === 1 ? "" : "s"} in ${codex} will also be in ~/.agents/skills, so Codex would load ${copies.length === 1 ? "it" : "them"} twice (${copies.join(", ")}). Move ${copies.length === 1 ? "it" : "them"} to the backup folder?`))) {
      const to = join(backupDir(e.env, e.now()), "codex-skills");
      await mkdir(to, { recursive: true });
      for (const name of copies) {
        await cp(join(codex, name), join(to, name), { recursive: true });
        await rm(join(codex, name), { recursive: true, force: true });
      }
      e.stdout(`Moved ${copies.join(", ")} to ${to}.\n`);
    }
  }

  if (existsSync(claudeRoot(e.env)) && (await yes("Add a start-up step to Claude Code so every session syncs first (anywr sync --quiet)?"))) {
    const r = await installClaudeHook(e.env);
    e.stdout(r === "added" ? "Added the start-up step to Claude Code.\n" : "Claude Code already has the start-up step.\n");
  }
  e.stdout("For Codex and Gemini, run anywr sync when you want their copies updated, or ask the agent to.\n");

  const connections = await findConnections(e.env);
  if (connections.length) {
    const list = connections.map((c) => `  ${c.name} in ${c.file}: ${c.url}`).join("\n");
    if (await yes(`These coding-agent connections to Anywhere would load your skills a second time:\n${list}\nAdd ?skills=files to them, so they read your skills from disk only?`)) {
      await flagConnections(e.env, connections);
      e.stdout("Updated the connections. Restart those agents to use them.\n");
    }
  }

  state.setupAt = e.now().toISOString();
  await writeState(e.env, state);
  return state;
}
