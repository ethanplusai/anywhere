import { Hono, type Context } from "hono";
import { guardBearer } from "../auth/guard.js";
import { mcpUrl, type Deps, type Env } from "../deps.js";
import { exportResponse } from "../export/zip.js";
import { errorResponse, readJsonObject } from "../http.js";
import { AppError } from "../service/errors.js";
import { nameOrEmail } from "../auth/users.js";
import { tellMembersDeleted } from "../web/notify.js";
import type { WriteOptions } from "../service/projects.js";
import { SKILL_LIMITS, type SkillFileInput } from "../skills/bundle.js";

/** The page path after `/projects/:slug/pages/`, exactly as sent (no decoding, per docs/api.md). */
/**
 * Who a page write is for, passed straight to the service: on a server with sharing on it is
 * required on a shared project; on one without it, any value is refused there.
 */
function writeFor(value: unknown, given: boolean): WriteOptions | undefined {
  return given ? { for: value as NonNullable<WriteOptions["for"]> } : undefined;
}

function pagePath(c: Context, suffix = ""): string {
  const m = /\/projects\/[^/]+\/pages\/(.*)$/.exec(c.req.path);
  let path = m?.[1] ?? "";
  if (suffix && path.endsWith(suffix)) path = path.slice(0, -suffix.length);
  return path;
}

export function apiRoutes(deps: Deps): Hono<Env> {
  const { db, config, service } = deps;
  // docs/api.md: /api/v1 accepts personal access tokens only. OAuth access tokens are issued for the
  // MCP resource and are refused here (audit A10).
  const resources = [mcpUrl(config)];
  const api = new Hono<Env>();

  api.onError((err, c) => {
    if (err instanceof AppError) return errorResponse(c, err);
    console.error(err);
    return c.json({ error: { code: "internal", message: "Something went wrong on the server." } }, 500);
  });
  api.notFound((c) => errorResponse(c, new AppError(404, "not_found", "No such endpoint.")));

  api.use("*", async (c, next) => {
    const g = await guardBearer(deps, c, resources, { patOnly: true });
    if (!g.ok) {
      if (g.status === 401) throw new AppError(401, "unauthorized", g.message);
      throw new AppError(429, "rate_limited", g.message, { retryAfter: g.retryAfter });
    }
    try {
      c.set("userId", g.principal.userId);
      c.set("actor", g.principal.actor);
      await next();
      c.header("Cache-Control", "private, no-store"); // audit D9
    } finally {
      g.release();
    }
  });

  api.get("/me", async (c) => {
    const rows = await db.query<{ id: string; email: string }>("SELECT id, email FROM users WHERE id = $1", [
      c.get("userId"),
    ]);
    return c.json({ user: rows[0] });
  });

  api.get("/projects", async (c) => {
    const repo = c.req.query("repo");
    return c.json({ projects: await service.listProjects(c.get("userId"), repo === undefined ? {} : { repo }) });
  });

  api.post("/projects", async (c) => {
    const body = await readJsonObject(c);
    const input: Parameters<typeof service.createProject>[1] = { name: body.name };
    for (const key of ["slug", "description", "group", "status", "repos"] as const) {
      if (body[key] !== undefined) input[key] = body[key];
    }
    return c.json(await service.createProject(c.get("userId"), input, c.get("actor")));
  });

  api.patch("/projects/:slug", async (c) => {
    const body = await readJsonObject(c);
    const details: Record<string, unknown> = {};
    for (const key of ["name", "description", "group", "status", "repos", "skillTags"] as const) {
      if (body[key] !== undefined) details[key] = body[key];
    }
    return c.json({ project: await service.updateProject(c.get("userId"), c.req.param("slug"), details) });
  });

  // Proposed contract addition (audit D5): deleting a whole project needs ?confirm=<slug>, so a
  // misrouted request cannot do it.
  api.delete("/projects/:slug", async (c) => {
    const slug = c.req.param("slug");
    if (c.req.query("confirm") !== slug) {
      throw new AppError(422, "invalid_body", `To delete the project, repeat its slug: ?confirm=${slug}.`);
    }
    const members = await service.deleteProject(c.get("userId"), slug);
    // Members of a shared project are told, as from the browser.
    await tellMembersDeleted(deps, await nameOrEmail(deps.db, c.get("userId")), members, "project");
    return c.json({ deleted: true });
  });

  // ---- The person's skills and main agent file, for anywr sync ----

  api.get("/skills", async (c) => c.json({ skills: await deps.skills.syncList(c.get("userId")) }));

  api.get("/skills/:name", async (c) => {
    const d = await deps.skills.get(c.get("userId"), c.req.param("name"));
    if (d.publishedVersion === null) throw new AppError(404, "not_found", `No skill "${c.req.param("name").slice(0, 80)}".`);
    return c.json({ skill: { name: d.name, mode: d.mode, tags: d.tags, version: d.version, digest: d.digest, files: d.bundle.files.map((f) => ({ path: f.path, content: f.content })) } });
  });

  // A skill may be up to 4 MiB, more than the usual body cap; JSON escaping adds a little.
  const SKILL_BODY_BYTES = SKILL_LIMITS.maxBundleBytes + 2 * 1024 * 1024;

  api.put("/skills/:name", async (c) => {
    const body = await readJsonObject(c, SKILL_BODY_BYTES);
    if (!Array.isArray(body.files)) throw new AppError(422, "invalid_body", "files must be a list of { path, content }.");
    if (typeof body.baseVersion !== "number" || !Number.isInteger(body.baseVersion) || body.baseVersion < 0) {
      throw new AppError(422, "invalid_body", "baseVersion must be the version last synced, or 0 for a new skill.");
    }
    const skill = await deps.skills.saveSynced(c.get("userId"), c.req.param("name"), body.files as SkillFileInput[], { baseVersion: body.baseVersion, actor: c.get("actor") });
    return c.json({ skill });
  });

  api.delete("/skills/:name", async (c) => {
    await deps.skills.remove(c.get("userId"), c.req.param("name"));
    return c.json({ deleted: true });
  });

  api.get("/instructions", async (c) => {
    const ins = await deps.instructions.get(c.get("userId"));
    return c.json({ instructions: ins ? { version: ins.version, content: ins.content, sha256: ins.sha256, updatedAt: ins.updatedAt } : null });
  });

  api.put("/instructions", async (c) => {
    const body = await readJsonObject(c);
    if (typeof body.baseVersion !== "number" || !Number.isInteger(body.baseVersion) || body.baseVersion < 0) {
      throw new AppError(422, "invalid_body", "baseVersion must be the version last synced, or 0 for the first save.");
    }
    const ins = await deps.instructions.save(c.get("userId"), body.content as string, { baseVersion: body.baseVersion, actor: c.get("actor") });
    return c.json({ instructions: { version: ins.version, sha256: ins.sha256 } });
  });

  api.get("/projects/:slug", async (c) => c.json(await service.getProject(c.get("userId"), c.req.param("slug"))));

  api.get("/projects/:slug/export", async (c) => {
    return exportResponse(c, service, c.get("userId"), c.req.param("slug"), config.limits.maxExportBytes);
  });

  api.get("/projects/:slug/pages/*", async (c) => {
    return c.json({ page: await service.getPage(c.get("userId"), c.req.param("slug"), pagePath(c)) });
  });

  api.put("/projects/:slug/pages/*", async (c) => {
    const body = await readJsonObject(c);
    if (typeof body.content !== "string") throw new AppError(422, "invalid_body", "content must be a string.");
    if (body.baseVersion === undefined) throw new AppError(422, "invalid_body", "baseVersion is required (0 to create).");
    const page = await service.putPage(c.get("userId"), c.req.param("slug"), pagePath(c), body.content, body.baseVersion, c.get("actor"), writeFor(body.for, "for" in body));
    return c.json({ page });
  });

  api.post("/projects/:slug/pages/*", async (c) => {
    if (!c.req.path.endsWith("/append")) throw new AppError(404, "not_found", "No such endpoint.");
    const body = await readJsonObject(c);
    if (typeof body.content !== "string") throw new AppError(422, "invalid_body", "content must be a string.");
    const page = await service.appendPage(c.get("userId"), c.req.param("slug"), pagePath(c, "/append"), body.content, c.get("actor"), writeFor(body.for, "for" in body));
    return c.json({ page });
  });

  api.delete("/projects/:slug/pages/*", async (c) => {
    const raw = c.req.query("baseVersion");
    if (raw === undefined || !/^\d+$/.test(raw)) {
      throw new AppError(422, "invalid_body", "baseVersion is required as a query parameter, e.g. ?baseVersion=3.");
    }
    const audience = c.req.query("for");
    await service.deletePage(c.get("userId"), c.req.param("slug"), pagePath(c), Number(raw), c.get("actor"), writeFor(audience, audience !== undefined));
    return c.json({ deleted: true });
  });

  return api;
}
