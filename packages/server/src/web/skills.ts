import type { Context, Hono } from "hono";
import { html, raw } from "hono/html";
import type { Deps } from "../deps.js";
import { AppError } from "../service/errors.js";
import type { SkillDetail, SkillMode, SkillState, SkillSummary } from "../service/skills.js";
import { checkBundle, type SkillFileInput } from "../skills/bundle.js";
import { requireRecent } from "./account.js";
import { notify } from "./notify.js";
import type { ViewHelpers } from "./pages.js";
import { writeFailure } from "./limits.js";
import { actorName, ago, flash, icon, lineDiff, renderDiff, renderMarkdown, who, type Flash, type Html } from "./render.js";
import { csrfOk, type WebEnv } from "./session.js";

/*
 * A person's own skills. This is the only place a skill is written, published, turned on or off,
 * restored or deleted: agents can only propose one (see the review pages below), and every publish
 * is recorded and emailed like other changes to what the account can do.
 */

type C = Context<WebEnv>;
type Status = 200 | 400 | 403 | 404 | 409 | 422 | 429;

const WEB = "web";
const STARTER = "---\nname: \ndescription: \n---\n\n";

const FLASHES: Record<string, Flash> = {
  published: { kind: "ok", text: "Published. Every agent you connect gets this version the next time it looks." },
  restored: { kind: "ok", text: "Restored. That version is published again." },
  off: { kind: "ok", text: "Turned off. Agents no longer get this skill." },
  on: { kind: "ok", text: "Turned on. Agents get this skill again." },
  dismissed: { kind: "ok", text: "Dismissed. Nothing changed for your agents." },
  always: { kind: "ok", text: "Always on. Every agent gets this skill, and anywr sync puts it in each agent's skills folder." },
  library: { kind: "ok", text: "In your library. Agents load it where a project names one of its tags, or when you ask for it." },
  tags: { kind: "ok", text: "Tags saved." },
  saved: { kind: "ok", text: "Saved." },
};

/** Tags typed into a form: comma or space separated. */
function tagsFromForm(v: unknown): string[] {
  return str(v)
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

function modeTag(mode: SkillMode): Html {
  return html`<span class="tag">${mode === "always" ? "Always" : "Library"}</span>`;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function stateTag(state: SkillState): Html {
  const label = state === "on" ? "On" : state === "off" ? "Off" : "Waiting for review";
  return html`<span class="tag">${label}</span>`;
}

function codeTag(containsCode: boolean): Html | "" {
  return containsCode ? html`<span class="tag">Contains code</span>` : "";
}

/** The files of the edit form: file.<n>.path, file.<n>.content and file.<n>.remove, in order. */
function filesFromForm(form: Record<string, unknown>): SkillFileInput[] {
  const indexes = Object.keys(form)
    .map((k) => /^file\.(\d+)\.path$/.exec(k)?.[1])
    .filter((n): n is string => n !== undefined)
    .map(Number)
    .sort((a, b) => a - b);
  const files: SkillFileInput[] = [];
  for (const i of indexes) {
    const path = str(form[`file.${i}.path`]).trim();
    const content = str(form[`file.${i}.content`]).replace(/\r\n/g, "\n");
    if (form[`file.${i}.remove`]) continue;
    if (!path && !content.trim()) continue; // the empty "add a file" row
    files.push({ path, content });
  }
  return files;
}

/** Throws the bundle's own error when it is invalid; true when it holds code. */
function holdsCode(name: string, files: SkillFileInput[]): boolean {
  return checkBundle(name, files).containsCode;
}

export function registerSkillRoutes(app: Hono<WebEnv>, deps: Deps, h: ViewHelpers): void {
  const { skills } = deps;

  async function published(c: C, name: string): Promise<void> {
    await notify(deps, c, c.get("user")!, "skill_published", name);
  }

  // ---------- the list ----------

  app.get("/skills", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const list = await skills.list(c.get("user")!.id);
    const card = (s: SkillSummary) => html`<li class="card row-card">
        <div>
          <a href="/skills/${s.name}"><strong class="mono">${s.name}</strong></a>
          <p class="muted">${s.description}</p>
          <p class="small muted">${modeTag(s.mode)} ${stateTag(s.state)} ${codeTag(s.containsCode)} ${s.pending ? html`<a href="/skills/${s.name}/review">${who(s.pending.actor)} proposed a change</a>` : ""} · ${ago(s.updatedAt)}</p>
        </div>
      </li>`;
    // A skill with several tags shows under each of them; untagged skills come last.
    const tags = [...new Set(list.flatMap((s) => s.tags))].sort();
    const groups: [string, SkillSummary[]][] = tags.map((t) => [t, list.filter((s) => s.tags.includes(t))]);
    const untagged = list.filter((s) => !s.tags.length);
    if (tags.length && untagged.length) groups.push(["No tag", untagged]);
    const ul = (items: SkillSummary[]) => html`<ul class="stack" style="list-style:none;padding:0;display:grid;gap:0.75rem">${items.map(card)}</ul>`;
    const rows = tags.length ? groups.map(([t, items]) => html`<section style="margin-block-end:1.5rem"><h2 class="small muted">${t}</h2>${ul(items)}</section>`) : ul(list);
    return h.view(
      c,
      "Skills",
      html`<div class="settings-body">
        <div class="head">
          <div><h1>Skills</h1><p>Instructions every agent you connect can use. Claude and Claude Code load them as skills; other agents read them with list_skills and get_skill. Agents can propose a skill, but only you publish one.</p></div>
          <div class="actions"><a class="btn" href="/skills/new">${icon("plus")} New skill</a></div>
        </div>
        ${list.length
          ? rows
          : html`<div class="card"><p>No skills yet. A skill is a set of instructions every agent you connect can use, such as how you deploy or how you write a release note.</p></div>`}
      </div>`,
    );
  });

  // ---------- new skill ----------

  function newSkillPage(c: C, opts: { error?: string | Html; name?: string; skill?: string } = {}, status: Status = 200) {
    return h.view(
      c,
      "New skill",
      html`<div class="settings-body">
        <div class="crumbs"><a href="/skills">Skills</a> /</div>
        <div class="head"><div><h1>New skill</h1><p>Paste a SKILL.md, or write one. Its name must match the skill's name, and its description tells agents when to use it. You can add more files after it's saved.</p></div></div>
        ${flash(opts.error ? { kind: "error", text: opts.error } : null)}
        <form method="post" action="/skills/new" class="card">
          ${h.csrfField(c)}
          <div class="field">
            <label for="name">Name</label>
            <input id="name" type="text" name="name" maxlength="64" required autofocus value="${opts.name ?? ""}" placeholder="deploy-prod" autocomplete="off" />
            <p class="hint">Lowercase letters, numbers and dashes.</p>
          </div>
          <div class="field">
            <label for="skill">SKILL.md</label>
            <textarea id="skill" name="skill" class="mono" style="min-height:40vh" spellcheck="false">${opts.skill ?? STARTER}</textarea>
          </div>
          <div class="form-actions"><button type="submit">Publish skill</button><a class="btn btn-ghost" href="/skills">Cancel</a></div>
        </form>
      </div>`,
      status,
    );
  }

  app.get("/skills/new", (c) => h.requireUser(c) ?? newSkillPage(c));

  app.post("/skills/new", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const form = await c.req.parseBody();
    const name = str(form.name).trim();
    const skill = str(form.skill).replace(/\r\n/g, "\n");
    if (!csrfOk(c, form._csrf)) return newSkillPage(c, { error: "This form expired. Try again.", name, skill }, 403);
    try {
      await skills.save(c.get("user")!.id, name, [{ path: "SKILL.md", content: skill }], { baseVersion: 0, actor: WEB });
    } catch (err) {
      if (err instanceof AppError && err.status !== 404) return newSkillPage(c, { error: writeFailure(err), name, skill }, err.status === 409 ? 409 : 422);
      throw err;
    }
    await published(c, name);
    return c.redirect(`/skills/${name}?done=published`, 302);
  });

  // ---------- one skill ----------

  function filesView(detail: SkillDetail): Html {
    const [skillMd, ...rest] = detail.bundle.files;
    return html`<article class="prose">${raw(renderMarkdown(skillMd!.content.replace(/^---\n[\s\S]*?\n---\n/, "")))}</article>
      ${rest.map((f) => html`<h2 class="mono" style="font-size:0.9rem;margin-block:1.5rem 0.5rem">${f.path} <span class="muted small">${f.size} bytes</span></h2><pre class="mono" style="white-space:pre-wrap;overflow-wrap:anywhere">${f.content}</pre>`)}`;
  }

  app.get("/skills/:name", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const name = c.req.param("name");
    const detail = await skills.get(c.get("user")!.id, name);
    const done = FLASHES[c.req.query("done") ?? ""];
    const on = detail.state !== "off";
    return h.view(
      c,
      name,
      html`<div class="settings-body">
        <div class="crumbs"><a href="/skills">Skills</a> /</div>
        ${flash(done)}
        ${detail.pending ? html`<div class="flash" role="status">${who(detail.pending.actor)} proposed ${detail.state === "proposed" ? "this skill" : "a change"}. <a href="/skills/${name}/review">Review it</a></div>` : ""}
        <div class="head">
          <div>
            <h1>${name}</h1>
            <p>${detail.description}</p>
            <p class="small muted">${modeTag(detail.mode)} ${stateTag(detail.state)} ${codeTag(detail.containsCode)} Version ${detail.version} · ${ago(detail.updatedAt)}</p>
          </div>
          <div class="actions">
            ${detail.state === "proposed" ? "" : html`<a class="btn btn-sm" href="/skills/${name}/edit">${icon("edit")} Edit</a>`}
            <a class="btn btn-sm btn-quiet" href="/skills/${name}/versions">${icon("history")} Versions</a>
          </div>
        </div>
        ${detail.state === "proposed" ? "" : organiseCard(c, detail)}
        <div class="card">${filesView(detail)}</div>
        ${detail.state === "proposed"
          ? ""
          : html`<div class="form-actions" style="margin-block-start:1rem">
              <form method="post" action="/skills/${name}/toggle">${h.csrfField(c)}<input type="hidden" name="on" value="${on ? "0" : "1"}" /><button type="submit" class="secondary btn-sm">${on ? "Turn off" : "Turn on"}</button></form>
              <a class="btn btn-sm btn-ghost" href="/skills/${name}/delete">Delete</a>
            </div>`}
      </div>`,
    );
  });

  // ---------- edit ----------

  async function editPage(c: C, name: string, opts: { error?: string | Html; files?: SkillFileInput[]; base?: number } = {}, status: Status = 200) {
    const detail = await skills.get(c.get("user")!.id, name);
    const files = opts.files ?? detail.bundle.files.map((f) => ({ path: f.path, content: f.content }));
    const base = opts.base ?? detail.latestVersion;
    const rows = [...files, { path: "", content: "" }].map(
      (f, i) => html`<fieldset class="card" style="margin-block-end:0.75rem">
        <div class="field">
          <label for="p${i}">${i === files.length ? "Add a file" : "Path"}</label>
          <input id="p${i}" type="text" name="file.${i}.path" value="${f.path}" class="mono" placeholder="${i === files.length ? "references/notes.md or scripts/run.py" : ""}" ${f.path === "SKILL.md" ? "readonly" : ""} autocomplete="off" />
        </div>
        <div class="field">
          <label for="c${i}" class="visually-hidden">Content of ${f.path || "the new file"}</label>
          <textarea id="c${i}" name="file.${i}.content" class="mono" spellcheck="false" style="min-height:${f.path === "SKILL.md" ? "40vh" : "12rem"}">${f.content}</textarea>
        </div>
        ${i < files.length && f.path !== "SKILL.md" ? html`<label class="small"><input type="checkbox" name="file.${i}.remove" value="1" /> Remove this file</label>` : ""}
      </fieldset>`,
    );
    return h.view(
      c,
      `Edit ${name}`,
      html`<div class="settings-body">
        <div class="crumbs"><a href="/skills">Skills</a> / <a href="/skills/${name}" class="mono">${name}</a> /</div>
        <div class="head"><div><h1>Edit ${name}</h1><p>Saving publishes a new version to every agent you connect. Files that run code (.py, .sh, .js, .mjs, .ts) mark the skill as containing code, and need you to confirm it's you.</p></div></div>
        ${flash(opts.error ? { kind: "error", text: opts.error } : null)}
        <form method="post" action="/skills/${name}/edit">
          ${h.csrfField(c)}
          <input type="hidden" name="base" value="${base}" />
          ${rows}
          <div class="form-actions"><button type="submit">Save and publish</button><a class="btn btn-ghost" href="/skills/${name}">Cancel</a></div>
        </form>
      </div>`,
      status,
    );
  }

  app.get("/skills/:name/edit", async (c) => h.requireUser(c) ?? editPage(c, c.req.param("name")));

  app.post("/skills/:name/edit", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const name = c.req.param("name");
    const form = await c.req.parseBody({ all: false });
    const files = filesFromForm(form);
    const base = Number(str(form.base));
    if (!csrfOk(c, form._csrf)) return editPage(c, name, { error: "This form expired. Try again.", files, base }, 403);
    const userId = c.get("user")!.id;
    try {
      if (holdsCode(name, files)) {
        const stale = requireRecent(c, deps, `/skills/${name}/edit`);
        if (stale) return stale;
      }
      await skills.save(userId, name, files, { baseVersion: Number.isSafeInteger(base) ? base : -1, actor: WEB });
    } catch (err) {
      if (err instanceof AppError && err.code === "version_conflict") {
        return editPage(c, name, { error: "This skill changed since you opened it. Your edit was not saved; copy it, reload and apply it again.", files, base }, 409);
      }
      if (err instanceof AppError && err.status === 422) return editPage(c, name, { error: writeFailure(err), files, base }, 422);
      throw err;
    }
    await published(c, name);
    return c.redirect(`/skills/${name}?done=published`, 302);
  });

  // ---------- Always or Library, and tags ----------

  function organiseCard(c: C, d: SkillDetail, error?: string, typed?: string) {
    const other: SkillMode = d.mode === "always" ? "library" : "always";
    return html`<div class="card" style="margin-block-end:1rem">
      ${flash(error ? { kind: "error", text: error } : null)}
      <p>${d.mode === "always"
        ? "Always: every agent gets this skill, in every chat and in each agent's skills folder."
        : "Library: agents load it where a project names one of its tags, or when you ask for it."}</p>
      <form method="post" action="/skills/${d.name}/mode" class="form-actions">${h.csrfField(c)}<input type="hidden" name="mode" value="${other}" /><button type="submit" class="secondary btn-sm">${other === "library" ? "Move to library" : "Make it always on"}</button></form>
      <form method="post" action="/skills/${d.name}/tags" style="margin-block-start:1rem">
        ${h.csrfField(c)}
        <div class="field">
          <label for="tags">Tags</label>
          <input id="tags" type="text" name="tags" value="${typed ?? d.tags.join(", ")}" placeholder="web-design, acme" autocomplete="off" />
          <p class="hint">Lowercase words with dashes, separated by commas. A project that names one of these tags gets this skill when it is in your library.</p>
        </div>
        <div class="form-actions"><button type="submit" class="secondary btn-sm">Save tags</button></div>
      </form>
    </div>`;
  }

  app.post("/skills/:name/mode", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const name = c.req.param("name");
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf)) return c.redirect(`/skills/${name}`, 302);
    const mode = str(form.mode) === "library" ? "library" : "always";
    await skills.setMode(c.get("user")!.id, name, mode);
    return c.redirect(`/skills/${name}?done=${mode}`, 302);
  });

  app.post("/skills/:name/tags", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const name = c.req.param("name");
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf)) return c.redirect(`/skills/${name}`, 302);
    const userId = c.get("user")!.id;
    try {
      await skills.setTags(userId, name, tagsFromForm(form.tags));
    } catch (err) {
      if (err instanceof AppError && err.status === 422) {
        const detail = await skills.get(userId, name);
        return h.view(c, name, html`<div class="settings-body"><div class="crumbs"><a href="/skills">Skills</a> / <a href="/skills/${name}" class="mono">${name}</a> /</div>${organiseCard(c, detail, err.message, str(form.tags))}</div>`, 422);
      }
      throw err;
    }
    return c.redirect(`/skills/${name}?done=tags`, 302);
  });

  // ---------- a project's skill tags ----------

  async function projectSkillsPage(c: C, slug: string, opts: { error?: string; typed?: string } = {}, status: Status = 200) {
    const userId = c.get("user")!.id;
    const { project } = await deps.service.getProject(userId, slug);
    const found = project.skillTags.length ? await skills.served(userId, { mode: "library", tags: project.skillTags }) : [];
    const done = FLASHES[c.req.query("done") ?? ""];
    return h.view(
      c,
      `Skills · ${project.name}`,
      html`<div class="settings-body">
        <div class="crumbs"><a href="/projects/${slug}">${project.name}</a> /</div>
        ${flash(opts.error ? { kind: "error", text: opts.error } : done)}
        <div class="head"><div><h1>Skills for this project</h1><p>Name the tags this project uses. Library skills with any of them load when an agent opens the project, and anywr sync puts them in the project's folder.</p></div></div>
        <form method="post" action="/projects/${slug}/skills" class="card">
          ${h.csrfField(c)}
          <div class="field">
            <label for="tags">Skill tags</label>
            <input id="tags" type="text" name="tags" value="${opts.typed ?? project.skillTags.join(", ")}" placeholder="web-design" autocomplete="off" />
          </div>
          <div class="form-actions"><button type="submit">Save</button></div>
        </form>
        <div class="card" style="margin-block-start:1rem">
          ${found.length
            ? html`<ul>${found.map((b) => html`<li><a href="/skills/${b.name}" class="mono">${b.name}</a> <span class="muted">${b.frontmatter.description}</span></li>`)}</ul>`
            : html`<p class="muted">No library skills have these tags yet. Move a skill to your library and give it one of them on <a href="/skills">Skills</a>.</p>`}
        </div>
      </div>`,
      status,
    );
  }

  app.get("/projects/:slug/skills", async (c) => h.requireUser(c) ?? projectSkillsPage(c, c.req.param("slug")));

  app.post("/projects/:slug/skills", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const slug = c.req.param("slug");
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf)) return projectSkillsPage(c, slug, { error: "This form expired. Try again.", typed: str(form.tags) }, 403);
    try {
      await deps.service.updateProject(c.get("user")!.id, slug, { skillTags: tagsFromForm(form.tags) });
    } catch (err) {
      if (err instanceof AppError && err.status === 422) return projectSkillsPage(c, slug, { error: err.message, typed: str(form.tags) }, 422);
      throw err;
    }
    return c.redirect(`/projects/${slug}/skills?done=saved`, 302);
  });

  // ---------- on, off ----------

  app.post("/skills/:name/toggle", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const name = c.req.param("name");
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf)) return c.redirect(`/skills/${name}`, 302);
    const on = str(form.on) === "1";
    await skills.setEnabled(c.get("user")!.id, name, on);
    return c.redirect(`/skills/${name}?done=${on ? "on" : "off"}`, 302);
  });

  // ---------- delete ----------

  function deletePage(c: C, name: string, error?: string, status: Status = 200) {
    return h.view(
      c,
      `Delete ${name}`,
      html`<div class="settings-body">
        <div class="crumbs"><a href="/skills">Skills</a> / <a href="/skills/${name}" class="mono">${name}</a> /</div>
        <div class="head"><div><h1>Delete ${name}?</h1><p>Every version is removed, and no agent gets this skill again. This cannot be undone.</p></div></div>
        ${flash(error ? { kind: "error", text: error } : null)}
        <form method="post" action="/skills/${name}/delete" class="card danger-zone">
          ${h.csrfField(c)}
          <div class="field"><label for="confirm">Type <span class="mono">${name}</span> to confirm</label><input id="confirm" type="text" name="confirm" autocomplete="off" required /></div>
          <div class="form-actions"><button type="submit" class="btn-solid-danger">Delete skill</button><a class="btn btn-ghost" href="/skills/${name}">Cancel</a></div>
        </form>
      </div>`,
      status,
    );
  }

  app.get("/skills/:name/delete", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const name = c.req.param("name");
    await skills.get(c.get("user")!.id, name); // 404 for a skill that is not theirs
    return deletePage(c, name);
  });

  app.post("/skills/:name/delete", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const name = c.req.param("name");
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf)) return deletePage(c, name, "This form expired. Try again.", 403);
    if (str(form.confirm).trim() !== name) return deletePage(c, name, "Type the name exactly to delete the skill.", 422);
    await skills.remove(c.get("user")!.id, name);
    return c.redirect("/skills", 302);
  });

  // ---------- versions ----------

  app.get("/skills/:name/versions", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const name = c.req.param("name");
    const userId = c.get("user")!.id;
    const [detail, versions] = await Promise.all([skills.get(userId, name), skills.versions(userId, name)]);
    const rows = versions.map((v) => {
      const current = v.version === detail.publishedVersion;
      const pending = v.version === detail.pending?.version;
      return html`<li class="card row-card">
        <div>
          <strong>Version ${v.version}</strong> ${current ? html`<span class="tag">Published</span>` : ""} ${pending ? html`<span class="tag">Waiting for review</span>` : ""}
          <p class="small muted">${who(v.actor)} ${v.proposed ? "proposed" : "saved"} · ${ago(v.createdAt)} · ${v.size} bytes</p>
        </div>
        ${current || pending ? "" : html`<form method="post" action="/skills/${name}/restore/${v.version}">${h.csrfField(c)}<button type="submit" class="secondary btn-sm">Restore</button></form>`}
      </li>`;
    });
    return h.view(
      c,
      `Versions of ${name}`,
      html`<div class="settings-body">
        <div class="crumbs"><a href="/skills">Skills</a> / <a href="/skills/${name}" class="mono">${name}</a> /</div>
        <div class="head"><div><h1>Versions of ${name}</h1><p>Restoring publishes an old version again as the newest one.</p></div></div>
        <ul style="list-style:none;padding:0;display:grid;gap:0.75rem">${rows}</ul>
      </div>`,
    );
  });

  app.post("/skills/:name/restore/:version", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const name = c.req.param("name");
    const version = Number(c.req.param("version"));
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf) || !Number.isSafeInteger(version)) return c.redirect(`/skills/${name}/versions`, 302);
    const userId = c.get("user")!.id;
    const old = await skills.get(userId, name, version);
    if (old.bundle.containsCode) {
      const stale = requireRecent(c, deps, `/skills/${name}/versions`);
      if (stale) return stale;
    }
    await skills.restore(userId, name, version, WEB);
    await published(c, name);
    return c.redirect(`/skills/${name}?done=restored`, 302);
  });

  // ---------- reviewing what an agent proposed ----------

  const BEHIND =
    "This proposal was made before your latest edit, so publishing it would undo that edit. Dismiss it and ask the agent to propose again from the current version.";

  async function reviewPage(c: C, name: string, error?: string, status: Status = 200) {
    const userId = c.get("user")!.id;
    const summary = await skills.get(userId, name);
    if (!summary.pending) return c.redirect(`/skills/${name}`, 302);
    const proposal = await skills.get(userId, name, summary.pending.version);
    const current = summary.publishedVersion === null ? null : await skills.get(userId, name, summary.publishedVersion);
    const before = new Map((current?.bundle.files ?? []).map((f) => [f.path, f.content]));
    const after = new Map(proposal.bundle.files.map((f) => [f.path, f.content]));
    const paths = [...new Set([...before.keys(), ...after.keys()])].sort((a, b) => (a === "SKILL.md" ? -1 : b === "SKILL.md" ? 1 : a < b ? -1 : a > b ? 1 : 0));
    const changes = paths
      .filter((p) => before.get(p) !== after.get(p))
      .map((p) => {
        const label = !before.has(p) ? "added" : !after.has(p) ? "removed" : "changed";
        const ops = lineDiff(before.get(p) ?? "", after.get(p) ?? "");
        return html`<section class="card" style="margin-block-end:0.75rem">
          <h2 class="mono" style="font-size:0.9rem;margin-block-end:0.5rem">${p} <span class="tag">${label}</span></h2>
          ${ops ? renderDiff(ops) : html`<p class="muted">Too long to compare here.</p>`}
        </section>`;
      });
    return h.view(
      c,
      `Review ${name}`,
      html`<div class="settings-body">
        <div class="crumbs"><a href="/skills">Skills</a> / <a href="/skills/${name}">${name}</a> /</div>
        <div class="head"><div>
          <h1>Review ${actorName(summary.pending.actor)}’s proposal</h1>
          <p>${summary.publishedVersion === null ? html`A new skill, <span class="mono">${name}</span>.` : html`A change to <span class="mono">${name}</span>.`} Every agent you connect will follow this.${proposal.bundle.containsCode ? " It contains code: scripts an agent may run when the skill tells it to." : ""}</p>
        </div></div>
        ${flash(error ? { kind: "error", text: error } : null)}
        ${changes.length ? changes : html`<p class="muted">It is the same as the published version.</p>`}
        <form method="post" action="/skills/${name}/review" class="form-actions">
          ${h.csrfField(c)}
          <input type="hidden" name="version" value="${summary.pending.version}" />
          <button type="submit" name="action" value="publish">Publish</button>
          <button type="submit" name="action" value="dismiss" class="secondary">Dismiss</button>
        </form>
      </div>`,
      status,
    );
  }

  app.get("/skills/:name/review", async (c) => h.requireUser(c) ?? reviewPage(c, c.req.param("name")));

  app.post("/skills/:name/review", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const name = c.req.param("name");
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf)) return reviewPage(c, name, "This form expired. Try again.", 403);
    const version = Number(str(form.version));
    const userId = c.get("user")!.id;
    try {
      if (str(form.action) === "dismiss") {
        await skills.dismissPending(userId, name, version);
        const left = (await skills.list(userId)).some((s) => s.name === name);
        return c.redirect(left ? `/skills/${name}?done=dismissed` : "/skills", 302);
      }
      const proposal = await skills.get(userId, name, version);
      if (proposal.bundle.containsCode) {
        const stale = requireRecent(c, deps, `/skills/${name}/review`);
        if (stale) return stale;
      }
      await skills.publishPending(userId, name, version, WEB);
    } catch (err) {
      if (err instanceof AppError && err.code === "version_conflict") return reviewPage(c, name, BEHIND, 409);
      throw err;
    }
    await published(c, name);
    return c.redirect(`/skills/${name}?done=published`, 302);
  });
}
