import type { Hono } from "hono";
import { html } from "hono/html";
import type { Deps } from "../deps.js";
import { changeItem, pageHref, shell, type ViewHelpers } from "./pages.js";
import { icon } from "./render.js";
import type { WebEnv } from "./session.js";

/*
 * The Changes page (registered only when the server has sharing on): a project's timeline, newest
 * first, with who did each thing and a link to compare a page change and restore it. The service
 * leaves out other people's private notes, so nothing here can show them.
 */

/** Entries on one screen; the service takes 1 to 50. */
const PAGE = 50;

export function registerChangeRoutes(app: Hono<WebEnv>, deps: Deps, h: ViewHelpers): void {
  const { service } = deps;

  app.get("/projects/:slug/changes", async (c) => {
    const gate = h.requireUser(c);
    if (gate) return gate;
    const slug = c.req.param("slug");
    const userId = c.get("user")!.id;
    const before = c.req.query("before");
    const [{ project, pages }, changes] = await Promise.all([
      service.getProjectPages(userId, slug),
      service.listChanges(userId, slug, { limit: PAGE, ...(before ? { before } : {}) }),
    ]);
    const last = changes[changes.length - 1];
    const body = html`<header class="doc-head">
        <div><h2>Changes</h2><p class="muted">Everything that happened in this project, newest first. Open a change to compare it and restore it.</p></div>
        <a class="btn btn-sm btn-quiet" href="${pageHref(slug, "overview.md")}">${icon("back")} Back to project</a>
      </header>
      ${changes.length
        ? html`<ol class="feed changes" style="max-width:60rem">${changes.map((ch) => changeItem(slug, ch))}</ol>`
        : html`<p class="muted">Nothing here yet.</p>`}
      ${changes.length === PAGE && last ? html`<p style="margin-block-start:1rem"><a class="btn btn-sm btn-quiet" href="/projects/${slug}/changes?before=${encodeURIComponent(last.cursor)}">Older changes</a></p>` : ""}`;
    return h.view(c, `Changes · ${project.name}`, shell(project, pages, "changes", body, true, h.csrfField(c)), 200, "flush");
  });
}
