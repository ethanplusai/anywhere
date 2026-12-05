import type { Briefing, Change, SinceLastSeen } from "../service/projects.js";

/** The text under a `## heading` of a markdown page, up to the next heading of that level or above. */
export function section(markdown: string, heading: string): string | null {
  const lines = markdown.split("\n");
  const want = heading.toLowerCase();
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    // No lazy group followed by optional spaces here: on a long line of spaces that takes time that
    // grows with the square of its length, and a page is anyone's to write.
    const m = /^(#{1,3})\s+(.*)$/.exec(lines[i]!);
    if (!m) continue;
    if (start >= 0) {
      return lines.slice(start, i).join("\n").trim();
    }
    if (m[2]!.trim().toLowerCase() === want) start = i + 1;
  }
  return start >= 0 ? lines.slice(start).join("\n").trim() : null;
}

/** List items of a page (or of a section of it), in order, without the marker. */
export function items(markdown: string): string[] {
  return markdown
    .split("\n")
    .filter((l) => /^\s*(?:[-*]|\d+\.)\s+/.test(l) && !/^\s{2,}/.test(l))
    .map((l) => l.replace(/^\s*(?:[-*]|\d+\.)\s+/, "").trim())
    .filter(Boolean);
}

export function clip(s: string, max: number): string {
  const t = s.trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

/** Page text without the title line, the italic description of an untouched template, or imported-from notes. */
function body(markdown: string): string {
  return markdown
    .split("\n")
    .filter((l, i) => !(i === 0 && /^#\s/.test(l)))
    .filter((l) => !/^_[^_].*_$/.test(l.trim()))
    .join("\n")
    .trim();
}

export function actorLabel(actor: string | null): string {
  if (!actor) return "unknown";
  if (actor === "web") return "the person, in the browser";
  if (actor.startsWith("app:")) return actor.slice(4);
  if (actor.startsWith("token:")) return `token "${actor.slice(6)}"`;
  return actor;
}

/** Control, bidi and zero-width characters: never let a name another person chose carry them to an agent. */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

/**
 * A name someone else chose (a display name, an app's or a token's name), cleaned of control, bidi
 * and zero-width characters, with whitespace collapsed and at most 80 characters.
 */
export function cleanName(name: string): string {
  return name.replace(HIDDEN, "").replace(/\s+/g, " ").trim().slice(0, 80) || "someone";
}

/**
 * The one way a person's or agent's name reaches an agent: cleaned and in quotation marks, so it
 * reads as a name and never as the server speaking. `quote: false` is for panels people read.
 */
export function showName(name: string, quote = true): string {
  const clean = cleanName(name);
  return quote ? `"${clean.replace(/"/g, "'")}"` : clean;
}

/**
 * Who made a change, for shared projects: "Sam" via "ChatGPT", "Sam" in the browser, "Sam" via
 * token "x", or the person alone.
 */
export function byWho(person: string | null, actor: string | null, quote = true): string {
  const name = showName(person || "Someone", quote);
  if (!actor) return name;
  if (actor === "web") return `${name} in the browser`;
  if (actor.startsWith("app:")) return `${name} via ${showName(actor.slice(4) || "Unnamed app", quote)}`;
  if (actor.startsWith("token:")) return `${name} via token ${showName(actor.slice(6), quote)}`;
  return `${name} via ${showName(actor, quote)}`;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Tue 2 Dec", in UTC. */
export function shortDay(iso: string): string {
  const d = new Date(iso);
  return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

/** "a", "a and b", "a, b and c". */
function and(list: string[]): string {
  return list.length <= 1 ? (list[0] ?? "") : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}

const DONE: Record<Change["kind"], string> = {
  write: "changed",
  append: "added to",
  delete: "deleted",
  restore: "restored",
  moved_to_shared: "made a private note shared as",
  shared: "shared the project",
  unshared: "stopped sharing the project",
  left: "left the project",
};
const MAX_PATHS = 5;

/**
 * One sentence on what the other person changed since the viewer last looked, oldest first:
 * "Since Tue 2 Dec, Sam via ChatGPT changed plan.md and added to log.md." Null when nothing changed
 * or they never looked. Names pages only, never their contents.
 */
export function sinceSummary(s: SinceLastSeen | undefined): string | null {
  if (!s?.since || !s.changes.length) return null;
  const people = new Map<string, Map<string, string[]>>();
  for (const c of [...s.changes].reverse()) {
    const who = byWho(c.person, c.actor);
    const done = people.get(who) ?? new Map<string, string[]>();
    people.set(who, done);
    const paths = done.get(DONE[c.kind]) ?? [];
    done.set(DONE[c.kind], paths);
    if (c.path && !paths.includes(c.path)) paths.push(c.path);
  }
  const parts = [...people].map(([who, done]) => {
    const acts = [...done].map(([verb, paths]) => {
      if (!paths.length) return verb;
      const shown = paths.slice(0, MAX_PATHS);
      const more = paths.length - shown.length;
      return `${verb} ${and(more ? [...shown, `${more} more page${more === 1 ? "" : "s"}`] : shown)}`;
    });
    return `${who} ${and(acts)}`;
  });
  return `Since ${shortDay(s.since)}, ${parts.join("; ")}.`;
}

/**
 * The resume briefing: what an agent needs to carry on, kept to roughly 400 to 700 tokens. Page
 * excerpts go between the data markers by the caller; this returns the excerpt text and the
 * instructions that sit outside them.
 */
export function formatBriefing(b: Briefing, planTemplate: string, opts: { people?: boolean } = {}): { excerpt: string; guidance: string } {
  const { pages } = b;
  const parts: string[] = [];

  const overview = pages["overview.md"]?.content ?? "";
  const state = section(overview, "current state") ?? body(overview);
  parts.push(`CURRENT STATE (overview.md)\n${clip(state || "(empty)", 700)}`);

  const plan = pages["plan.md"]?.content ?? "";
  const planIsTemplate = !plan.trim() || plan.trim() === planTemplate.trim();
  if (planIsTemplate) {
    parts.push("PLAN (plan.md)\n(not filled in yet)");
  } else {
    const phases = section(plan, "phases") ?? "";
    const done = (phases.match(/^\s*[-*]\s+\[x\]/gim) ?? []).length;
    const total = (phases.match(/^\s*[-*]\s+\[[ x]\]/gim) ?? []).length;
    const nextPhase = phases.split("\n").find((l) => /^\s*[-*]\s+\[ \]/.test(l))?.replace(/^\s*[-*]\s+\[ \]\s*/, "");
    const lines = [`PLAN (plan.md, version ${pages["plan.md"]!.version})`];
    const goal = section(plan, "goal");
    if (goal) lines.push(`Goal: ${clip(goal, 200)}`);
    if (total) lines.push(`Phases: ${done} of ${total} done${nextPhase ? `; next: ${clip(nextPhase, 160)}` : ""}`);
    for (const name of ["Now", "Next", "Blocked"]) {
      const text = section(plan, name);
      if (text) lines.push(`${name}:\n${clip(text, 600)}`);
    }
    if (lines.length === 1) lines.push(clip(body(plan), 900));
    parts.push(lines.join("\n"));
  }

  const decisions = items(pages["decisions.md"]?.content ?? "").slice(0, 5);
  if (decisions.length) parts.push(`RECENT DECISIONS (decisions.md, newest first)\n${decisions.map((d) => `- ${clip(d, 220)}`).join("\n")}`);

  const questions = items(pages["open-questions.md"]?.content ?? "").slice(0, 5);
  if (questions.length) parts.push(`OPEN QUESTIONS (open-questions.md)\n${questions.map((q) => `- ${clip(q, 200)}`).join("\n")}`);

  const log = items(pages["log.md"]?.content ?? "").slice(-4);
  if (log.length) parts.push(`LATEST LOG ENTRIES (log.md, oldest first)\n${log.map((l) => `- ${clip(l, 220)}`).join("\n")}`);

  if (b.recent.length) {
    parts.push(
      `RECENT CHANGES\n${b.recent
        .map((r) => {
          // With sharing on, the person as well as the agent, and private notes marked.
          const by = opts.people ? byWho(r.person, r.actor) : actorLabel(r.actor);
          const path = opts.people && r.path.startsWith("me/") ? `${r.path} (only you)` : r.path;
          return `- ${path} version ${r.version}, ${r.deleted ? "deleted" : r.via === "append" ? "added to" : r.via === "restore" && opts.people ? "restored" : "written"} by ${by} at ${r.createdAt.slice(0, 16).replace("T", " ")} UTC`;
        })
        .join("\n")}`,
    );
  }

  if (b.stale.length) {
    parts.push(`NOT CHANGED IN 90 DAYS (may be out of date)\n${b.stale.map((s) => `- ${s.path} (last ${s.updatedAt.slice(0, 10)})`).join("\n")}`);
  }

  const guidance = planIsTemplate
    ? "plan.md is still empty. If work is under way, fill in its Goal, Phases, Now and Next before you start, so the next agent can pick it up."
    : "To continue: start from Next in plan.md. Rewrite Now and Next in plan.md as you go, especially before a long step, so a session cut off by a usage limit leaves the plan current. Read any page in full with read_page.";
  return { excerpt: parts.join("\n\n"), guidance };
}
