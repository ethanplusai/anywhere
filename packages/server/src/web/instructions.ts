import type { Context, Hono } from "hono";
import { html } from "hono/html";
import type { Deps } from "../deps.js";
import { AppError } from "../service/errors.js";
import type { ViewHelpers } from "./pages.js";
import { writeFailure } from "./limits.js";
import { ago, flash, icon, who, type Flash, type Html } from "./render.js";
import { csrfOk, type WebEnv } from "./session.js";

/*
 * The person's main agent file: the instructions every coding agent reads at the start of a
 * session (CLAUDE.md, AGENTS.md, GEMINI.md). Anywhere keeps the master copy; anywr sync writes it
 * to each agent on the person's computers and brings their edits back.
 */

type C = Context<WebEnv>;
type Status = 200 | 403 | 409 | 422;

const WEB = "web";

const FLASHES: Record<string, Flash> = {
  saved: { kind: "ok", text: "Saved. anywr sync writes it to each of your agents the next time it runs." },
  restored: { kind: "ok", text: "Restored. That version is the main agent file again." },
};

const str = (v: unknown): string => (typeof v === "string" ? v : "");

export function registerInstructionRoutes(app: Hono<WebEnv>, deps: Deps, h: ViewHelpers): void {
  const { instructions } = deps;

  app.get("/instructions", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const ins = await instructions.get(c.get("user")!.id);
    const done = FLASHES[c.req.query("done") ?? ""];
    return h.view(
      c,
      "Instructions",
      html`<div class="settings-body">
        ${flash(done)}
        <div class="head">
          <div>
            <h1>Instructions</h1>
            <p>Your main agent file: what Claude Code reads as CLAUDE.md, Codex as AGENTS.md and Gemini as GEMINI.md. Keep one copy here and <code>anywr sync</code> writes it to every agent on your computers.</p>
            ${ins ? html`<p class="small muted">Version ${ins.version} · ${who(ins.actor)} · ${ago(ins.updatedAt)}</p>` : ""}
          </div>
          <div class="actions">
            <a class="btn btn-sm" href="/instructions/edit">${icon("edit")} ${ins ? "Edit" : "Write it"}</a>
            ${ins ? html`<a class="btn btn-sm btn-quiet" href="/instructions/versions">${icon("history")} Versions</a>` : ""}
          </div>
        </div>
        ${ins
          ? html`<div class="card"><pre class="mono" style="white-space:pre-wrap">${ins.content}</pre></div>`
          : html`<div class="card"><p>No main agent file yet. Write one here, or run <code>anywr sync --setup</code> on your computer to bring in the one your agents already use.</p></div>`}
      </div>`,
    );
  });

  async function editPage(c: C, opts: { error?: string | Html; content?: string; base?: number } = {}, status: Status = 200) {
    const ins = await instructions.get(c.get("user")!.id);
    const content = opts.content ?? ins?.content ?? "";
    const base = opts.base ?? ins?.version ?? 0;
    return h.view(
      c,
      "Edit instructions",
      html`<div class="settings-body">
        <div class="crumbs"><a href="/instructions">Instructions</a> /</div>
        <div class="head"><div><h1>Edit instructions</h1><p>Never put keys, tokens or passwords here: every agent reads this file.</p></div></div>
        ${flash(opts.error ? { kind: "error", text: opts.error } : null)}
        <form method="post" action="/instructions/edit" class="card">
          ${h.csrfField(c)}
          <input type="hidden" name="base" value="${base}" />
          <div class="field">
            <label for="content" class="visually-hidden">Your main agent file</label>
            <textarea id="content" name="content" class="mono" spellcheck="false" style="min-height:60vh">${content}</textarea>
          </div>
          <div class="form-actions"><button type="submit">Save</button><a class="btn btn-ghost" href="/instructions">Cancel</a></div>
        </form>
      </div>`,
      status,
    );
  }

  app.get("/instructions/edit", async (c) => h.requireUser(c) ?? editPage(c));

  app.post("/instructions/edit", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const form = await c.req.parseBody();
    const content = str(form.content).replace(/\r\n/g, "\n");
    const base = Number(str(form.base));
    if (!csrfOk(c, form._csrf)) return editPage(c, { error: "This form expired. Try again.", content, base }, 403);
    try {
      await instructions.save(c.get("user")!.id, content, { baseVersion: Number.isSafeInteger(base) ? base : -1, actor: WEB });
    } catch (err) {
      if (err instanceof AppError && err.code === "version_conflict") {
        return editPage(c, { error: "Your main agent file changed since you opened it. Your edit was not saved; copy it, reload and apply it again.", content, base }, 409);
      }
      if (err instanceof AppError && err.status === 422) return editPage(c, { error: writeFailure(err), content, base }, 422);
      throw err;
    }
    return c.redirect("/instructions?done=saved", 302);
  });

  app.get("/instructions/versions", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const userId = c.get("user")!.id;
    const [ins, versions] = await Promise.all([instructions.get(userId), instructions.versions(userId)]);
    const rows = versions.map((v) => {
      const current = v.version === ins?.version;
      return html`<li class="card row-card">
        <div>
          <strong>Version ${v.version}</strong> ${current ? html`<span class="tag">Current</span>` : ""}
          <p class="small muted">${who(v.actor)} · ${ago(v.createdAt)} · ${v.size} bytes</p>
        </div>
        ${current ? "" : html`<form method="post" action="/instructions/restore/${v.version}">${h.csrfField(c)}<button type="submit" class="secondary btn-sm">Restore</button></form>`}
      </li>`;
    });
    return h.view(
      c,
      "Instruction versions",
      html`<div class="settings-body">
        <div class="crumbs"><a href="/instructions">Instructions</a> /</div>
        <div class="head"><div><h1>Versions</h1><p>Restoring saves an old version as the newest one.</p></div></div>
        <ul class="stack" style="list-style:none;padding:0;display:grid;gap:0.75rem">${rows}</ul>
      </div>`,
    );
  });

  app.post("/instructions/restore/:version", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const form = await c.req.parseBody();
    if (!csrfOk(c, form._csrf)) return c.redirect("/instructions/versions", 302);
    const version = Number(c.req.param("version"));
    if (!Number.isSafeInteger(version)) throw new AppError(404, "not_found", "No such version.");
    await instructions.restore(c.get("user")!.id, version, WEB);
    return c.redirect("/instructions?done=restored", 302);
  });
}
