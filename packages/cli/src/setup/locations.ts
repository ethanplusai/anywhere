import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/*
 * Where each agent looks for skills and for its main instruction file. One list, so a new agent is
 * one more entry. A location is used only when its agent is installed (its folder exists).
 *
 * Skills: one folder per agent, so no agent reads a skill twice. Claude Code reads
 * ~/.claude/skills; Codex, Gemini and other agents that follow the shared convention read
 * ~/.agents/skills.
 */

export type SkillDirKey = "claude" | "agents";
export type MainFileKey = "claude" | "codex" | "gemini";

const home = (env: NodeJS.ProcessEnv): string => env["HOME"] || homedir();
export const claudeRoot = (env: NodeJS.ProcessEnv): string => env["CLAUDE_CONFIG_DIR"] || join(home(env), ".claude");
export const codexRoot = (env: NodeJS.ProcessEnv): string => env["CODEX_HOME"] || join(home(env), ".codex");
const geminiRoot = (env: NodeJS.ProcessEnv): string => join(home(env), ".gemini");
const agentsRoot = (env: NodeJS.ProcessEnv): string => join(home(env), ".agents");

export function skillDirs(env: NodeJS.ProcessEnv): { key: SkillDirKey; dir: string }[] {
  const out: { key: SkillDirKey; dir: string }[] = [];
  if (existsSync(claudeRoot(env))) out.push({ key: "claude", dir: join(claudeRoot(env), "skills") });
  if ([agentsRoot(env), codexRoot(env), geminiRoot(env)].some((d) => existsSync(d))) out.push({ key: "agents", dir: join(agentsRoot(env), "skills") });
  return out;
}

export function mainFiles(env: NodeJS.ProcessEnv): { key: MainFileKey; path: string }[] {
  const out: { key: MainFileKey; path: string }[] = [];
  if (existsSync(claudeRoot(env))) out.push({ key: "claude", path: join(claudeRoot(env), "CLAUDE.md") });
  if (existsSync(codexRoot(env))) out.push({ key: "codex", path: join(codexRoot(env), "AGENTS.md") });
  if (existsSync(geminiRoot(env))) out.push({ key: "gemini", path: join(geminiRoot(env), "GEMINI.md") });
  return out;
}

/** Codex's own skills folder, which may hold copies of skills now synced into ~/.agents/skills. */
export const codexSkillsDir = (env: NodeJS.ProcessEnv): string => join(codexRoot(env), "skills");
