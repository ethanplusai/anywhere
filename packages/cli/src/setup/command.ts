import { Api, type RemoteSkill } from "../api.js";
import { tokenFor } from "../config.js";
import { CliError } from "../errors.js";
import { syncInstructions, type InstructionsResult } from "./instructions-sync.js";
import { skillDirs } from "./locations.js";
import { renderProject, syncProject } from "./project-sync.js";
import { runSetup } from "./setup.js";
import { syncSkills, type SkillSyncResult } from "./skills-sync.js";
import { readState, writeState, type SyncState } from "./state.js";

/*
 * anywr sync: your skills and main agent file, kept in step with every agent on this computer.
 * Run by hand, or by an agent's session-start hook as `anywr sync --quiet`, which never fails the
 * session: it gives up after a few seconds and always exits 0.
 */

export type SyncEnv = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  ask?: (question: string) => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
};
export type SyncOpts = { yes?: boolean | undefined; quiet?: boolean | undefined; json?: boolean | undefined; setup?: boolean | undefined; server?: string | undefined };

export const QUIET_TIME_LIMIT_MS = 5000;

/** Always skills that are on go in every agent's own skills folder. */
export const wantedHere = (s: RemoteSkill): boolean => s.mode === "always" && s.enabled;

export async function apiFor(e: SyncEnv, state: SyncState): Promise<Api> {
  return new Api(state.server, await tokenFor(e.env, state.server), e.sleep ? { sleep: e.sleep } : {});
}

export const userDirs = (env: NodeJS.ProcessEnv, state: SyncState) => skillDirs(env).filter((d) => state.locations[d.key] !== false);

function report(r: SkillSyncResult, e: SyncEnv, quiet: boolean): void {
  const lines: string[] = [];
  const list = (label: string, names: string[]) => names.length && lines.push(`${label}: ${names.join(", ")}`);
  if (!quiet) {
    list("Uploaded", r.uploaded);
    list("Updated here", r.written);
    list("Removed here (a copy is in the backup folder)", r.removed);
    for (const n of r.restored) lines.push(`Restored ${n}: it was removed here. To delete it everywhere, run: anywr skills remove ${n}`);
  }
  if (r.needsConfirm.length) lines.push(`Found ${r.needsConfirm.length} skill${r.needsConfirm.length === 1 ? "" : "s"} not in Anywhere yet (${r.needsConfirm.join(", ")}). Run anywr sync to choose whether to upload them.`);
  if (!quiet && !lines.length && !r.conflicts.length && !r.cannot.length) lines.push("Skills: everything is in step.");
  if (lines.length) e.stdout(lines.join("\n") + "\n");
  const problems: string[] = [];
  for (const c of r.conflicts) problems.push(`Conflict: ${c.name} changed here and in Anywhere. Anywhere's copy is in ${c.path}. Merge what you want into your skill folder, delete that copy, then run anywr sync.`);
  if (!quiet) for (const c of r.cannot) problems.push(`Can't sync ${c.name}: ${c.reason}`);
  // In a session-start hook, stdout reaches the agent: a conflict is worth its attention.
  if (problems.length) (quiet ? e.stdout : e.stderr)(problems.join("\n") + "\n");
}

function reportInstructions(r: InstructionsResult, e: SyncEnv, quiet: boolean): void {
  if (r.action === "conflict") {
    (quiet ? e.stdout : e.stderr)(
      `Conflict: your main agent file changed here and in Anywhere. Anywhere's copy is in ${r.conflictPath}. Merge what you want into your agent file, delete that copy, then run anywr sync.\n`,
    );
    return;
  }
  if (quiet) return;
  const text = { none: "Main agent file: in step.", uploaded: "Main agent file: uploaded, and copied to every agent here.", chose: "Main agent file: uploaded the one you chose; the others are in the backup folder.", written: "Main agent file: updated here from Anywhere." }[r.action];
  e.stdout(text + "\n");
}

export async function syncCommand(o: SyncOpts, e: SyncEnv): Promise<number> {
  const quiet = o.quiet === true;
  if (o.setup) {
    if (quiet) throw new CliError("--setup asks questions, so it can't be --quiet.", 2);
    await runSetup({ yes: o.yes === true, server: o.server }, { env: e.env, stdout: e.stdout, ...(e.ask ? { ask: e.ask } : {}), ...(e.sleep ? { sleep: e.sleep } : {}), now: e.now ?? (() => new Date()) });
    return syncCommand({ ...o, setup: false }, e);
  }
  try {
    const state = await readState(e.env);
    if (!state?.setupAt) {
      if (quiet) return 0;
      throw new CliError("Run anywr sync --setup first.");
    }
    const api = await apiFor(e, state);
    if (quiet) api.signal = AbortSignal.timeout(QUIET_TIME_LIMIT_MS);
    const now = e.now ?? (() => new Date());
    const r = await syncSkills({
      api,
      env: e.env,
      dirs: userDirs(e.env, state),
      record: state.skills,
      wanted: wantedHere,
      ...(e.ask && !quiet ? { ask: e.ask } : {}),
      yes: o.yes === true,
      now,
    });
    await writeState(e.env, state);
    report(r, e, quiet);
    const ins = await syncInstructions({ api, env: e.env, state, ...(e.ask && !quiet ? { ask: e.ask } : {}), yes: o.yes === true, now });
    await writeState(e.env, state);
    reportInstructions(ins, e, quiet);
    const proj = await syncProject({ cwd: e.cwd, env: e.env, state, ...(api.signal ? { signal: api.signal } : {}), ...(e.sleep ? { sleep: e.sleep } : {}), now });
    let projectProblems = 0;
    if (proj) {
      const out = renderProject(proj);
      if (!quiet) e.stdout(out.out);
      if (out.err) (quiet ? e.stdout : e.stderr)(out.err);
      projectProblems = proj.skills.conflicts.length + proj.pages.reduce((n, p) => n + p.conflicts.length + p.errors.length, 0);
    }
    return quiet ? 0 : r.conflicts.length || ins.action === "conflict" || projectProblems ? 1 : 0;
  } catch (err) {
    if (quiet) return 0; // offline, slow or signed out: the agent uses what is on disk
    throw err;
  }
}

export async function skillsCommand(pos: string[], o: SyncOpts, e: SyncEnv): Promise<number> {
  const [sub, name] = pos;
  if (sub !== "remove" || !name) throw new CliError("Usage: anywr skills remove <name> [--yes]", 2);
  const state = await readState(e.env);
  if (!state?.setupAt) throw new CliError("Run anywr sync --setup first.");
  if (!o.yes) {
    const answer = e.ask ? await e.ask(`Delete ${name} from Anywhere and from every agent on this computer? Local copies go to the backup folder. [y/N] `) : "";
    if (!/^y(es)?$/i.test(answer.trim())) {
      e.stderr("Nothing deleted.\n");
      return 1;
    }
  }
  const api = await apiFor(e, state);
  await api.deleteSkill(name);
  // The next sync sees it gone from Anywhere and moves the local folders to the backup.
  const r = await syncSkills({ api, env: e.env, dirs: userDirs(e.env, state), record: state.skills, wanted: wantedHere, yes: true, now: e.now ?? (() => new Date()) });
  await writeState(e.env, state);
  e.stdout(`Deleted ${name} from Anywhere.${r.removed.includes(name) ? " The copies on this computer are in the backup folder." : ""}\n`);
  return 0;
}
