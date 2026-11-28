import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CliError } from "../errors.js";
import { claudeRoot } from "./locations.js";

/*
 * The start-up step: Claude Code runs `anywr sync --quiet` when a session starts, so the session
 * begins with the latest skills and main agent file. Added to ~/.claude/settings.json beside
 * whatever is there, once.
 */

export const HOOK_COMMAND = "anywr sync --quiet";

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + "\n");
  await rename(tmp, path);
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return {};
  }
  try {
    const v = JSON.parse(text) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    /* fall through */
  }
  throw new CliError(`${path} is not valid JSON, so anywr left it alone. Fix it, then run anywr sync --setup again.`);
}

type HookGroup = { matcher?: string; hooks?: { type?: string; command?: string; timeout?: number }[] };

export async function installClaudeHook(env: NodeJS.ProcessEnv): Promise<"added" | "already"> {
  const path = join(claudeRoot(env), "settings.json");
  const settings = await readJson(path);
  const hooks = (settings.hooks && typeof settings.hooks === "object" ? settings.hooks : {}) as Record<string, HookGroup[]>;
  const start = Array.isArray(hooks.SessionStart) ? hooks.SessionStart : [];
  if (start.some((g) => g.hooks?.some((h) => h.command === HOOK_COMMAND))) return "already";
  hooks.SessionStart = [...start, { hooks: [{ type: "command", command: HOOK_COMMAND, timeout: 10 }] }];
  settings.hooks = hooks;
  await writeJsonAtomic(path, settings);
  return "added";
}

/*
 * Coding agents' connections to Anywhere. With anywr sync putting the person's Always skills on
 * disk, a coding agent should connect with ?skills=files so it doesn't also load them from the
 * connector. Only connections named "anywhere" or "anywhere-..." (the names Anywhere's own setup
 * steps use) are considered, and only their url is changed.
 */

export type Connection = { file: string; name: string; url: string };

const isOurs = (name: string) => name === "anywhere" || name.startsWith("anywhere-");
const needsFlag = (url: unknown): url is string => typeof url === "string" && /\/mcp(?:$|\?)/.test(url) && !/[?&]skills=files(?:&|$)/.test(url);
export const withFlag = (url: string): string => `${url}${url.includes("?") ? "&" : "?"}skills=files`;

const claudeJsonPath = (env: NodeJS.ProcessEnv): string =>
  env["CLAUDE_CONFIG_DIR"] ? join(env["CLAUDE_CONFIG_DIR"], ".claude.json") : join(env["HOME"] ?? "", ".claude.json");
const codexTomlPath = (env: NodeJS.ProcessEnv): string => join(env["CODEX_HOME"] || join(env["HOME"] ?? "", ".codex"), "config.toml");

export async function findConnections(env: NodeJS.ProcessEnv): Promise<Connection[]> {
  const out: Connection[] = [];
  const cj = claudeJsonPath(env);
  const json = await readJson(cj).catch(() => ({}) as Record<string, unknown>);
  const scan = (servers: unknown) => {
    if (!servers || typeof servers !== "object") return;
    for (const [name, s] of Object.entries(servers as Record<string, { url?: unknown }>)) if (isOurs(name) && needsFlag(s?.url)) out.push({ file: cj, name, url: s.url });
  };
  scan(json.mcpServers);
  for (const p of Object.values((json.projects ?? {}) as Record<string, { mcpServers?: unknown }>)) scan(p?.mcpServers);
  const ct = codexTomlPath(env);
  const toml = await readFile(ct, "utf8").catch(() => "");
  let section: string | null = null;
  for (const line of toml.split("\n")) {
    const head = /^\s*\[mcp_servers\.([A-Za-z0-9_-]+)\]\s*$/.exec(line);
    if (head) section = head[1]!;
    else if (/^\s*\[/.test(line)) section = null;
    const u = /^\s*url\s*=\s*"([^"]+)"\s*$/.exec(line);
    if (section && isOurs(section) && u && needsFlag(u[1])) out.push({ file: ct, name: section, url: u[1]! });
  }
  return out;
}

/** Adds ?skills=files to exactly these connections' urls, and nothing else in either file. */
export async function flagConnections(env: NodeJS.ProcessEnv, list: Connection[]): Promise<void> {
  const cj = claudeJsonPath(env);
  if (list.some((c) => c.file === cj)) {
    const json = await readJson(cj);
    const fix = (servers: unknown) => {
      if (!servers || typeof servers !== "object") return;
      for (const [name, s] of Object.entries(servers as Record<string, { url?: unknown }>)) {
        if (isOurs(name) && needsFlag(s?.url) && list.some((c) => c.file === cj && c.name === name && c.url === s.url)) s.url = withFlag(s.url);
      }
    };
    fix(json.mcpServers);
    for (const p of Object.values((json.projects ?? {}) as Record<string, { mcpServers?: unknown }>)) fix(p?.mcpServers);
    await writeJsonAtomic(cj, json);
  }
  const ct = codexTomlPath(env);
  if (list.some((c) => c.file === ct)) {
    let section: string | null = null;
    const lines = (await readFile(ct, "utf8")).split("\n").map((line) => {
      const head = /^\s*\[mcp_servers\.([A-Za-z0-9_-]+)\]\s*$/.exec(line);
      if (head) section = head[1]!;
      else if (/^\s*\[/.test(line)) section = null;
      const u = /^(\s*url\s*=\s*")([^"]+)("\s*)$/.exec(line);
      if (section && u && list.some((c) => c.file === ct && c.name === section && c.url === u[2])) return `${u[1]}${withFlag(u[2]!)}${u[3]}`;
      return line;
    });
    const tmp = `${ct}.${process.pid}.tmp`;
    await writeFile(tmp, lines.join("\n"));
    await rename(tmp, ct);
  }
}
