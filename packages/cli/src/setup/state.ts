import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { configDir } from "../config.js";
import { CliError } from "../errors.js";

/*
 * What anywr sync remembers on this computer: which server holds the master copy, which agent
 * locations are synced, and for each synced skill and the main agent file the version and digest
 * last seen on both sides. A skill with a mergeBase has a conflict open (or just merged): its
 * server copy at that version is what the person merged against.
 */

/** `at`: the real folders the skill was last synced into; a copy found anywhere else is that folder's own. */
export type SkillRecord = Record<string, { version: number; digest: string; mergeBase?: number; at?: string[] }>;

export type SyncState = {
  server: string;
  /** Location key → synced. A key that is missing is synced. */
  locations: Record<string, boolean>;
  skills: SkillRecord;
  /** `at`: the files last synced; `mergeFrom`: the file a conflict's merge is expected in. */
  instructions?: { version: number; sha256: string; mergeBase?: number; at?: string[]; mergeFrom?: string };
  setupAt?: string;
};

const file = (env: NodeJS.ProcessEnv) => join(configDir(env), "sync.json");

export async function readState(env: NodeJS.ProcessEnv): Promise<SyncState | null> {
  let text: string;
  try {
    text = await readFile(file(env), "utf8");
  } catch {
    return null;
  }
  try {
    const s = JSON.parse(text) as SyncState;
    return { server: s.server, locations: s.locations ?? {}, skills: s.skills ?? {}, ...(s.instructions ? { instructions: s.instructions } : {}), ...(s.setupAt ? { setupAt: s.setupAt } : {}) };
  } catch {
    throw new CliError(`${file(env)} is not valid JSON. Fix it, or delete it and run anywr sync --setup again.`);
  }
}

export async function writeState(env: NodeJS.ProcessEnv, s: SyncState): Promise<void> {
  const path = file(env);
  await mkdir(configDir(env), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
}

/** <configDir>/conflicts and <configDir>/backup/<timestamp>: where nothing an agent loads lives. */
export const conflictsDir = (env: NodeJS.ProcessEnv): string => join(configDir(env), "conflicts");
export const backupDir = (env: NodeJS.ProcessEnv, now: Date): string => join(configDir(env), "backup", now.toISOString().replace(/[:.]/g, "-"));
