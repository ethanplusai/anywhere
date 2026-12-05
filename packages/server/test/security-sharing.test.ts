import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { strFromU8, unzipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import { createSession, csrfToken, sessionCookieName } from "../src/auth/sessions.js";
import { setDisplayName } from "../src/auth/users.js";
import { loadLayout } from "../src/content/layout.js";
import { createCollaboratorsService } from "../src/service/collaborators.js";
import { createService, type Service } from "../src/service/projects.js";
import { addUser, BASE, makeTestApp, type TestApp } from "./helpers.js";

/*
 * The sharing access audit. One project, "acme", owned by Ethan and shared with Sam. Lee had it
 * shared with him and lost access; Pat never had it. The project has shared pages holding SHARED
 * and Ethan's private note me/quokka-ledger.md holding SECRET.
 *
 * Every project route the server has (browser, REST API) and every MCP tool that takes a project is
 * called as each of the four, and the outcome is checked against the table below:
 *  - the owner can do everything;
 *  - the member can read and write shared pages, but owner-only actions are refused;
 *  - the stranger gets not found, the ex-member "no longer shared";
 *  - nobody but Ethan ever sees SECRET, or even the note's name, unless they named it themselves;
 *    the stranger and the ex-member never see SHARED or the project's name.
 *
 * The first test fails when a project route or tool exists that the table does not list, so a new
 * one cannot skip the audit.
 */

const SHARED = "Zephyrlantern";
const SECRET = "Quokkasapphire";
/*
 * Searches look for these, which sit next to SHARED and SECRET in every page, so a match shows the
 * other word in its snippet while the query echoed back ("No pages match …") never does.
 */
const SHARED_KEY = "Bramblecourt";
const SECRET_KEY = "Thistledown";
const SHARED_TEXT = `${SHARED} ${SHARED_KEY}`;
const SECRET_TEXT = `${SECRET} ${SECRET_KEY}`;
const NAME = "Orchid Plan";
const SLUG = "acme";
/** Its name is a word found nowhere else, so any reply that carries it gave the note away. */
const NOTE_NAME = "quokka-ledger";
const NOTE = `me/${NOTE_NAME}.md`;

type Viewer = "owner" | "member" | "stranger" | "ex";
const VIEWERS: Viewer[] = ["owner", "member", "stranger", "ex"];
/** ok, owner_only, not_found, not_shared, conflict, or another error code. */
type Outcome = string;

interface World {
  t: TestApp;
  svc: Service;
  id: Record<Viewer, string>;
  cookie: Record<Viewer, string>;
  csrf: Record<Viewer, string>;
  token: Record<Viewer, string>;
  /** Someone each viewer is a collaborator of, for share attempts. */
  collaborator: Record<Viewer, { id: string; email: string }>;
  clients: Client[];
}

interface Reply {
  outcome: string;
  text: string;
}

interface Ctx {
  w: World;
  viewer: Viewer;
  /** A page's current version, as the owner sees it. */
  version: (path: string) => Promise<number>;
  /** Set when the viewer's own request named the private note, so a reply may echo it. */
  named: boolean;
}

/** Notes whether a request the viewer sends names the owner's private note. */
function sends(x: Ctx, ...parts: unknown[]): void {
  if (JSON.stringify(parts).includes(NOTE_NAME)) x.named = true;
}

interface Probe {
  name: string;
  run: (x: Ctx) => Promise<Reply>;
  /** Overrides the defaults: owner ok, member ok, stranger not_found, ex not_shared. */
  expect?: Partial<Record<Viewer, Outcome>>;
  /** The owner's and the member's replies contain the shared content. */
  shows?: boolean;
  /** The owner's reply contains the private note's content. */
  ownerSeesNote?: boolean;
  /** Viewers for whom this probe changes the world (deletes, unshares, leaves): run it in a world of its own. */
  isolate?: Viewer[];
}

interface Entry {
  /** "METHOD /path" as Hono lists it, or "tool:<name>". */
  route: string;
  probes: Probe[];
}

const worlds: World[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) {
    for (const c of w.clients) await c.close();
    await w.t.close();
  }
});

async function befriend(t: TestApp, a: { id: string }, b: { id: string; email: string }): Promise<void> {
  const c = createCollaboratorsService(t.db);
  const { id } = await c.request(a.id, b.email);
  await c.accept(b.id, id);
}

async function makeWorld(): Promise<World> {
  const t = await makeTestApp({ ANYWHERE_SHARING: "on" });
  const svc = createService(t.db, loadLayout(), t.config.limits, { sharing: true });
  const sam = await addUser(t, "sam@example.com");
  const lee = await addUser(t, "lee@example.com");
  const pat = await addUser(t, "pat@example.com");
  const ownerCookie = `${sessionCookieName(true)}=${await createSession(t.db, t.user.id)}`;
  await setDisplayName(t.db, t.user.id, "Ethan");
  await setDisplayName(t.db, sam.user.id, "Sam");
  await setDisplayName(t.db, lee.user.id, "Lee");
  await setDisplayName(t.db, pat.user.id, "Pat");
  await befriend(t, t.user, sam.user);
  await befriend(t, t.user, lee.user);
  await befriend(t, lee.user, pat.user);

  const owner = t.user.id;
  await svc.createProject(owner, { name: NAME, slug: SLUG, description: "The plan for the orchid shop" });
  await svc.putPage(owner, SLUG, "overview.md", `# ${NAME}\n\n${SHARED_TEXT} is the shared plan.\n`, 1);
  await svc.putPage(owner, SLUG, "topics/notes.md", `# Notes\n\n${SHARED_TEXT} first.\n`, 0);
  await svc.putPage(owner, SLUG, "topics/notes.md", `# Notes\n\n${SHARED_TEXT} second.\n`, 1);
  for (const n of ["web", "api", "mcp"]) await svc.putPage(owner, SLUG, `topics/scratch-${n}.md`, `# Scratch\n\n${SHARED_TEXT}\n`, 0);
  await svc.putPage(owner, SLUG, NOTE, `${SECRET_TEXT} first.\n`, 0, null, { for: "me" });
  await svc.putPage(owner, SLUG, NOTE, `${SECRET_TEXT} second.\n`, 1, null, { for: "me" });
  // Lee had it and lost it; then Sam got it.
  await svc.shareProjects(owner, [SLUG], lee.user.id);
  await svc.unshare(owner, SLUG);
  await svc.shareProjects(owner, [SLUG], sam.user.id);

  const sid = (cookie: string) => cookie.split("=")[1]!;
  const cookie = { owner: ownerCookie, member: sam.cookie, stranger: pat.cookie, ex: lee.cookie };
  const w: World = {
    t,
    svc,
    id: { owner, member: sam.user.id, stranger: pat.user.id, ex: lee.user.id },
    cookie,
    csrf: {
      owner: csrfToken(sid(cookie.owner)),
      member: csrfToken(sid(cookie.member)),
      stranger: csrfToken(sid(cookie.stranger)),
      ex: csrfToken(sid(cookie.ex)),
    },
    token: { owner: t.token, member: sam.token, stranger: pat.token, ex: lee.token },
    collaborator: {
      owner: { id: lee.user.id, email: lee.user.email },
      member: { id: owner, email: t.user.email },
      stranger: { id: lee.user.id, email: lee.user.email },
      ex: { id: owner, email: t.user.email },
    },
    clients: [],
  };
  worlds.push(w);
  return w;
}

// ---------- calling the app as a viewer ----------

async function body(res: Response): Promise<string> {
  const type = res.headers.get("content-type") ?? "";
  if (/zip/.test(type)) {
    const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
    return Object.entries(files)
      .map(([path, data]) => `${path}\n${strFromU8(data)}`)
      .join("\n");
  }
  return res.text();
}

async function web(x: Ctx, method: "GET" | "POST", path: string, form: Record<string, string> = {}): Promise<Reply> {
  sends(x, path, form);
  const init: RequestInit = { method, headers: { cookie: x.w.cookie[x.viewer] }, redirect: "manual" };
  if (method === "POST") {
    init.headers = { ...init.headers, "content-type": "application/x-www-form-urlencoded", origin: BASE };
    init.body = new URLSearchParams({ _csrf: x.w.csrf[x.viewer], ...form }).toString();
  }
  const res = await x.w.t.fetch(path, init);
  const text = await body(res);
  const location = res.headers.get("location") ?? "";
  let outcome = `status ${res.status}`;
  if (res.status === 200 || res.status === 302 || res.status === 303) {
    outcome = /\/signin|\/account\/confirm/.test(location) ? `redirect ${location}` : "ok";
  } else if (res.status === 403 && /Only (Ethan|the owner)/.test(text)) outcome = "owner_only";
  else if (res.status === 404) outcome = text.includes("This project is no longer shared with you.") ? "not_shared" : "not_found";
  else if (res.status === 409) outcome = "conflict";
  return { outcome, text: `${location}\n${text}` };
}

async function api(x: Ctx, method: string, path: string, json?: unknown): Promise<Reply> {
  sends(x, path, json);
  const res = await x.w.t.api(method, path, json, x.w.token[x.viewer]);
  const text = await body(res);
  if (res.ok) return { outcome: "ok", text };
  let code = `status ${res.status}`;
  try {
    code = (JSON.parse(text) as { error: { code: string } }).error.code;
  } catch {
    // not JSON
  }
  return { outcome: code === "version_conflict" ? "conflict" : code, text };
}

async function client(x: Ctx): Promise<Client> {
  const key = `__client_${x.viewer}`;
  const cached = (x.w as unknown as Record<string, Client | undefined>)[key];
  if (cached) return cached;
  const c = new Client({ name: "audit", version: "1.0.0" });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
      fetch: (url, init) => x.w.t.fetch(String(url), init),
      requestInit: { headers: { authorization: `Bearer ${x.w.token[x.viewer]}` } },
    }),
  );
  x.w.clients.push(c);
  (x.w as unknown as Record<string, Client>)[key] = c;
  return c;
}

async function tool(x: Ctx, name: string, args: Record<string, unknown>): Promise<Reply> {
  sends(x, args);
  const res = (await (await client(x)).callTool({ name, arguments: args })) as { content: { text?: string }[]; isError?: boolean; structuredContent?: unknown };
  const text = `${res.content.map((c) => c.text ?? "").join("\n")}\n${JSON.stringify(res.structuredContent ?? null)}`;
  if (!res.isError) return { outcome: "ok", text };
  const m = /^(?:Error|Conflict) \((\w+)\)/.exec(text);
  const code = m?.[1] ?? "error";
  return { outcome: code === "version_conflict" ? "conflict" : code, text };
}

const page = (path: string) => `/projects/${SLUG}/pages/${path}`;

// ---------- the table ----------

/** Read and write probes on a page, for the shared overview and the owner's private note. */
const PRIVATE: Partial<Record<Viewer, Outcome>> = { member: "not_found" };

const WEB: Entry[] = [
  { route: "GET /projects", probes: [{ name: "list", run: (x) => web(x, "GET", "/projects"), expect: { stranger: "ok", ex: "ok" } }] },
  { route: "GET /projects/new", probes: [{ name: "form", run: (x) => web(x, "GET", "/projects/new"), expect: { stranger: "ok", ex: "ok" } }] },
  { route: "POST /projects", probes: [{ name: "create own", run: (x) => web(x, "POST", "/projects", { name: `Own ${x.viewer}` }), expect: { stranger: "ok", ex: "ok" } }] },
  {
    route: "POST /projects/regroup",
    probes: [{ name: "regroup", run: (x) => web(x, "POST", "/projects/regroup", { projects: SLUG, group: "Moved" }), expect: { member: "owner_only", ex: "not_found" } }],
  },
  { route: "GET /projects/:slug", probes: [{ name: "open", run: (x) => web(x, "GET", `/projects/${SLUG}`), shows: true }] },
  {
    route: "GET /projects/:slug/pages/*",
    probes: [
      { name: "shared page", run: (x) => web(x, "GET", page("overview.md")), shows: true },
      { name: "private note", run: (x) => web(x, "GET", page(NOTE)), expect: PRIVATE, ownerSeesNote: true },
    ],
  },
  {
    route: "GET /projects/:slug/pages/me/*",
    probes: [{ name: "make shared form", run: (x) => web(x, "GET", `${page(NOTE)}/make-shared`), expect: PRIVATE }],
  },
  {
    route: "POST /projects/:slug/pages/me/*",
    probes: [{ name: "make shared", run: (x) => web(x, "POST", `${page(NOTE)}/make-shared`), expect: PRIVATE, isolate: ["owner"] }],
  },
  { route: "GET /projects/:slug/export.zip", probes: [{ name: "export", run: (x) => web(x, "GET", `/projects/${SLUG}/export.zip`), shows: true }] },
  {
    route: "GET /projects/:slug/edit/*",
    probes: [
      { name: "shared page", run: (x) => web(x, "GET", `/projects/${SLUG}/edit/overview.md`), shows: true },
      { name: "private note", run: (x) => web(x, "GET", `/projects/${SLUG}/edit/${NOTE}`), expect: PRIVATE, ownerSeesNote: true },
    ],
  },
  {
    route: "POST /projects/:slug/edit/*",
    probes: [
      {
        name: "shared page",
        run: async (x) => web(x, "POST", `/projects/${SLUG}/edit/overview.md`, { content: `# ${NAME}\n\n${SHARED_TEXT} edited by ${x.viewer}.\n`, baseVersion: String(await x.version("overview.md")) }),
      },
      {
        name: "private note",
        run: async (x) => web(x, "POST", `/projects/${SLUG}/edit/${NOTE}`, { content: `${SECRET_TEXT} by ${x.viewer}.\n`, baseVersion: String(await x.version(NOTE)) }),
        // The member has no such note, so the save is refused and nothing is written. The browser
        // shows that conflict (a page that does not exist, with a base version) as a server error.
        expect: { member: "status 500" },
      },
    ],
  },
  { route: "GET /projects/:slug/new-page", probes: [{ name: "form", run: (x) => web(x, "GET", `/projects/${SLUG}/new-page`) }] },
  { route: "POST /projects/:slug/new-page", probes: [{ name: "create", run: (x) => web(x, "POST", `/projects/${SLUG}/new-page`, { name: `fresh-${x.viewer}`, content: "Hello" }) }] },
  {
    route: "GET /projects/:slug/delete-page/*",
    probes: [
      { name: "shared page", run: (x) => web(x, "GET", `/projects/${SLUG}/delete-page/topics/scratch-web.md`) },
      { name: "private note", run: (x) => web(x, "GET", `/projects/${SLUG}/delete-page/${NOTE}`), expect: PRIVATE },
    ],
  },
  {
    route: "POST /projects/:slug/delete-page/*",
    probes: [
      {
        name: "shared page",
        run: async (x) => web(x, "POST", `/projects/${SLUG}/delete-page/topics/scratch-web.md`, { baseVersion: String(await x.version("topics/scratch-web.md")) }),
      },
      {
        name: "private note",
        run: async (x) => web(x, "POST", `/projects/${SLUG}/delete-page/${NOTE}`, { baseVersion: String(await x.version(NOTE)) }),
        expect: PRIVATE,
        isolate: ["owner"],
      },
    ],
  },
  {
    route: "GET /projects/:slug/history/*",
    probes: [
      { name: "shared page", run: (x) => web(x, "GET", `/projects/${SLUG}/history/topics/notes.md`) },
      { name: "shared version", run: (x) => web(x, "GET", `/projects/${SLUG}/history/topics/notes.md?v=1&show=content`), shows: true },
      { name: "private note", run: (x) => web(x, "GET", `/projects/${SLUG}/history/${NOTE}`), expect: PRIVATE },
      { name: "private version", run: (x) => web(x, "GET", `/projects/${SLUG}/history/${NOTE}?v=1&show=content`), expect: PRIVATE, ownerSeesNote: true },
    ],
  },
  {
    route: "POST /projects/:slug/restore/:version/*",
    probes: [
      { name: "shared page", run: async (x) => web(x, "POST", `/projects/${SLUG}/restore/1/topics/notes.md`, { baseVersion: String(await x.version("topics/notes.md")) }) },
      { name: "private note", run: async (x) => web(x, "POST", `/projects/${SLUG}/restore/1/${NOTE}`, { baseVersion: String(await x.version(NOTE)) }), expect: PRIVATE },
    ],
  },
  { route: "GET /projects/:slug/changes", probes: [{ name: "timeline", run: (x) => web(x, "GET", `/projects/${SLUG}/changes`) }] },
  { route: "GET /projects/:slug/skills", probes: [{ name: "tags", run: (x) => web(x, "GET", `/projects/${SLUG}/skills`) }] },
  { route: "POST /projects/:slug/skills", probes: [{ name: "set tags", run: (x) => web(x, "POST", `/projects/${SLUG}/skills`, { tags: "web" }), expect: { member: "owner_only" } }] },
  { route: "GET /projects/:slug/unshare", probes: [{ name: "confirm", run: (x) => web(x, "GET", `/projects/${SLUG}/unshare`), expect: { member: "not_found" } }] },
  {
    route: "POST /projects/:slug/unshare",
    probes: [{ name: "unshare", run: (x) => web(x, "POST", `/projects/${SLUG}/unshare`), expect: { member: "not_found" }, isolate: ["owner"] }],
  },
  { route: "GET /projects/:slug/leave", probes: [{ name: "confirm", run: (x) => web(x, "GET", `/projects/${SLUG}/leave`), expect: { owner: "not_found" } }] },
  {
    route: "POST /projects/:slug/leave",
    probes: [{ name: "leave", run: (x) => web(x, "POST", `/projects/${SLUG}/leave`), expect: { owner: "not_found" }, isolate: ["member"] }],
  },
  {
    route: "GET /projects/:slug/delete",
    // The confirmation page opens for the member (the project page does not link to it); deleting is refused.
    probes: [{ name: "confirm", run: (x) => web(x, "GET", `/projects/${SLUG}/delete`), expect: { member: "ok" } }],
  },
  {
    route: "POST /projects/:slug/delete",
    probes: [{ name: "delete", run: (x) => web(x, "POST", `/projects/${SLUG}/delete`, { confirm: SLUG }), expect: { member: "owner_only" }, isolate: ["owner"] }],
  },
  // Not under /projects, but they take or list projects.
  {
    route: "GET /search",
    probes: [
      { name: "shared word", run: (x) => web(x, "GET", `/search?q=${SHARED_KEY}`), shows: true, expect: { stranger: "ok", ex: "ok" } },
      { name: "private word", run: (x) => web(x, "GET", `/search?q=${SECRET_KEY}`), ownerSeesNote: true, expect: { stranger: "ok", ex: "ok" } },
    ],
  },
  { route: "GET /share", probes: [{ name: "screen", run: (x) => web(x, "GET", `/share?projects=${SLUG}`), expect: { stranger: "ok", ex: "ok" } }] },
  {
    route: "POST /share",
    probes: [
      {
        name: "share",
        run: (x) => web(x, "POST", "/share", { with: x.w.collaborator[x.viewer].id, projects: SLUG }),
        // Already shared with Sam, and one person per project.
        expect: { owner: "conflict", member: "owner_only" },
      },
    ],
  },
  { route: "GET /account/export.zip", probes: [{ name: "everything", run: (x) => web(x, "GET", "/account/export.zip"), ownerSeesNote: true, expect: { stranger: "ok", ex: "ok" } }] },
];

const API: Entry[] = [
  { route: "GET /api/v1/projects", probes: [{ name: "list", run: (x) => api(x, "GET", "/projects"), expect: { stranger: "ok", ex: "ok" } }] },
  { route: "POST /api/v1/projects", probes: [{ name: "create own", run: (x) => api(x, "POST", "/projects", { name: `Api ${x.viewer}` }), expect: { stranger: "ok", ex: "ok" } }] },
  { route: "GET /api/v1/projects/:slug", probes: [{ name: "get", run: (x) => api(x, "GET", `/projects/${SLUG}`) }] },
  { route: "PATCH /api/v1/projects/:slug", probes: [{ name: "rename", run: (x) => api(x, "PATCH", `/projects/${SLUG}`, { description: "changed" }), expect: { member: "owner_only" } }] },
  {
    route: "DELETE /api/v1/projects/:slug",
    probes: [{ name: "delete", run: (x) => api(x, "DELETE", `/projects/${SLUG}?confirm=${SLUG}`), expect: { member: "owner_only" }, isolate: ["owner"] }],
  },
  { route: "GET /api/v1/projects/:slug/export", probes: [{ name: "export", run: (x) => api(x, "GET", `/projects/${SLUG}/export`), shows: true }] },
  {
    route: "GET /api/v1/projects/:slug/pages/*",
    probes: [
      { name: "shared page", run: (x) => api(x, "GET", `/projects/${SLUG}/pages/overview.md`), shows: true },
      { name: "private note", run: (x) => api(x, "GET", `/projects/${SLUG}/pages/${NOTE}`), expect: PRIVATE, ownerSeesNote: true },
    ],
  },
  {
    route: "PUT /api/v1/projects/:slug/pages/*",
    probes: [
      {
        name: "shared page",
        run: async (x) => api(x, "PUT", `/projects/${SLUG}/pages/overview.md`, { content: `${SHARED_TEXT} by ${x.viewer}\n`, baseVersion: await x.version("overview.md"), for: "shared" }),
      },
      {
        name: "private note",
        run: async (x) => api(x, "PUT", `/projects/${SLUG}/pages/${NOTE}`, { content: `${SECRET_TEXT} by ${x.viewer}\n`, baseVersion: await x.version(NOTE), for: "me" }),
        expect: { member: "conflict" },
      },
    ],
  },
  {
    route: "POST /api/v1/projects/:slug/pages/*",
    probes: [
      { name: "append shared", run: (x) => api(x, "POST", `/projects/${SLUG}/pages/log.md/append`, { content: `- ${x.viewer} was here`, for: "shared" }) },
      // As the member, the note path is the member's own note, which does not exist.
      { name: "append private", run: (x) => api(x, "POST", `/projects/${SLUG}/pages/${NOTE}/append`, { content: "- more", for: "me" }), expect: PRIVATE },
    ],
  },
  {
    route: "DELETE /api/v1/projects/:slug/pages/*",
    probes: [
      { name: "shared page", run: async (x) => api(x, "DELETE", `/projects/${SLUG}/pages/topics/scratch-api.md?baseVersion=${await x.version("topics/scratch-api.md")}&for=shared`) },
      {
        name: "private note",
        run: async (x) => api(x, "DELETE", `/projects/${SLUG}/pages/${NOTE}?baseVersion=${await x.version(NOTE)}&for=me`),
        expect: PRIVATE,
        isolate: ["owner"],
      },
    ],
  },
];

const TOOLS: Entry[] = [
  { route: "tool:get_project", probes: [{ name: "get", run: (x) => tool(x, "get_project", { project: SLUG }), shows: true }] },
  { route: "tool:resume", probes: [{ name: "resume", run: (x) => tool(x, "resume", { project: SLUG }) }] },
  { route: "tool:show_project", probes: [{ name: "card", run: (x) => tool(x, "show_project", { project: SLUG }) }] },
  {
    route: "tool:read_page",
    probes: [
      { name: "shared page", run: (x) => tool(x, "read_page", { project: SLUG, path: "overview.md" }), shows: true },
      { name: "private note", run: (x) => tool(x, "read_page", { project: SLUG, path: NOTE }), expect: PRIVATE, ownerSeesNote: true },
    ],
  },
  {
    route: "tool:show_page",
    probes: [
      { name: "shared page", run: (x) => tool(x, "show_page", { project: SLUG, path: "overview.md" }), shows: true },
      { name: "private note", run: (x) => tool(x, "show_page", { project: SLUG, path: NOTE }), expect: PRIVATE, ownerSeesNote: true },
    ],
  },
  {
    route: "tool:write_page",
    probes: [
      {
        name: "shared page",
        run: async (x) => tool(x, "write_page", { project: SLUG, path: "overview.md", content: `${SHARED_TEXT} via ${x.viewer}\n`, base_version: await x.version("overview.md"), for: "shared" }),
      },
      {
        name: "private note",
        run: async (x) => tool(x, "write_page", { project: SLUG, path: NOTE, content: `${SECRET_TEXT} via ${x.viewer}\n`, base_version: await x.version(NOTE), for: "me" }),
        expect: { member: "conflict" },
      },
    ],
  },
  {
    route: "tool:append_to_page",
    probes: [
      { name: "shared page", run: (x) => tool(x, "append_to_page", { project: SLUG, path: "log.md", content: `- ${x.viewer}`, for: "shared" }) },
      { name: "private note", run: (x) => tool(x, "append_to_page", { project: SLUG, path: NOTE, content: "- more", for: "me" }), expect: PRIVATE },
    ],
  },
  {
    route: "tool:delete_page",
    probes: [
      { name: "shared page", run: async (x) => tool(x, "delete_page", { project: SLUG, path: "topics/scratch-mcp.md", base_version: await x.version("topics/scratch-mcp.md"), for: "shared" }) },
      { name: "private note", run: async (x) => tool(x, "delete_page", { project: SLUG, path: NOTE, base_version: await x.version(NOTE), for: "me" }), expect: PRIVATE, isolate: ["owner"] },
    ],
  },
  {
    route: "tool:restore_page",
    probes: [
      { name: "shared page", run: (x) => tool(x, "restore_page", { project: SLUG, path: "topics/notes.md", version: 1, for: "shared" }) },
      { name: "private note", run: (x) => tool(x, "restore_page", { project: SLUG, path: NOTE, version: 1, for: "me" }), expect: PRIVATE },
    ],
  },
  {
    route: "tool:search",
    probes: [
      { name: "in the project", run: (x) => tool(x, "search", { query: SHARED_KEY, project: SLUG }), shows: true },
      { name: "private word in the project", run: (x) => tool(x, "search", { query: SECRET_KEY, project: SLUG }), ownerSeesNote: true },
      { name: "everywhere", run: (x) => tool(x, "search", { query: SHARED_KEY }), shows: true, expect: { stranger: "ok", ex: "ok" } },
      { name: "private word everywhere", run: (x) => tool(x, "search", { query: SECRET_KEY }), ownerSeesNote: true, expect: { stranger: "ok", ex: "ok" } },
    ],
  },
  { route: "tool:update_project", probes: [{ name: "describe", run: (x) => tool(x, "update_project", { project: SLUG, description: "changed" }), expect: { member: "owner_only" } }] },
  {
    route: "tool:propose_share",
    probes: [
      {
        name: "draft",
        run: (x) => tool(x, "propose_share", { projects: [SLUG], collaborator: x.w.collaborator[x.viewer].email }),
        // Drafts look only at the person's own projects: anyone but the owner gets "You do not own".
        // The owner's draft reaches the project and is refused because it is shared already.
        expect: { owner: "already_shared", member: "not_found", ex: "not_found" },
      },
    ],
  },
  // Tools that list projects without taking one.
  { route: "tool:list_projects", probes: [{ name: "list", run: (x) => tool(x, "list_projects", {}), expect: { stranger: "ok", ex: "ok" } }] },
  { route: "tool:show_projects", probes: [{ name: "board", run: (x) => tool(x, "show_projects", {}), expect: { stranger: "ok", ex: "ok" } }] },
  {
    route: "tool:choose_projects",
    probes: [{ name: "map", run: (x) => tool(x, "choose_projects", { candidates: [{ name: "Something" }] }), expect: { stranger: "ok", ex: "ok" } }],
  },
];

/** Tools that neither take nor list projects. A new tool must go in TOOLS or here. */
const NOT_PROJECT_TOOLS = ["create_project", "get_skill", "guide", "list_skills", "propose_skill"];

const TABLE = [...WEB, ...API, ...TOOLS];

// ---------- running it ----------

const DEFAULTS: Record<Viewer, Outcome> = { owner: "ok", member: "ok", stranger: "not_found", ex: "not_shared" };

async function runProbe(w: World, viewer: Viewer, entry: Entry, probe: Probe, problems: string[]): Promise<void> {
  const ctx: Ctx = { w, viewer, version: async (path) => (await w.svc.getPage(w.id.owner, SLUG, path)).version, named: false };
  const label = `${viewer} ${entry.route} (${probe.name})`;
  let reply: Reply;
  try {
    reply = await probe.run(ctx);
  } catch (err) {
    problems.push(`${label}: threw ${String(err)}`);
    return;
  }
  const want = probe.expect?.[viewer] ?? DEFAULTS[viewer];
  if (reply.outcome !== want) problems.push(`${label}: expected ${want}, got ${reply.outcome}: ${reply.text.replace(/\s+/g, " ").slice(0, 300)}`);
  if (viewer !== "owner" && reply.text.includes(SECRET)) problems.push(`${label}: LEAK of the owner's private note`);
  if (viewer !== "owner" && !ctx.named && reply.text.includes(NOTE_NAME)) problems.push(`${label}: LEAK of the owner's private note's name`);
  if ((viewer === "stranger" || viewer === "ex") && (reply.text.includes(SHARED) || reply.text.includes(NAME))) {
    problems.push(`${label}: LEAK of the shared project`);
  }
  if (probe.shows && (viewer === "owner" || viewer === "member") && !reply.text.includes(SHARED)) problems.push(`${label}: did not show the shared content`);
  if (probe.ownerSeesNote && viewer === "owner" && !reply.text.includes(SECRET)) problems.push(`${label}: the owner did not see their own note`);
}

describe("sharing access audit", () => {
  it("lists every project route and every tool", async () => {
    const w = await makeWorld();
    const listed = new Set(TABLE.map((e) => e.route));
    const routes = new Set(w.t.app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method} ${r.path}`));
    const scoped = [...routes].filter((r) => /^\w+ (\/api\/v1)?\/projects(\/|$)/.test(r));
    expect(scoped.filter((r) => !listed.has(r)), "project routes missing from the audit table").toEqual([]);
    expect(
      [...listed].filter((r) => !r.startsWith("tool:") && !routes.has(r)),
      "audit table routes the server no longer has",
    ).toEqual([]);

    const ctx: Ctx = { w, viewer: "owner", version: async () => 0, named: false };
    const { tools } = await (await client(ctx)).listTools();
    const names = tools.map((x) => x.name);
    const takesProject = tools.filter((x) => Object.keys((x.inputSchema.properties ?? {}) as object).some((k) => k === "project" || k === "projects")).map((x) => x.name);
    expect(takesProject.filter((n) => !listed.has(`tool:${n}`)), "tools taking a project missing from the audit table").toEqual([]);
    expect(names.filter((n) => !listed.has(`tool:${n}`) && !NOT_PROJECT_TOOLS.includes(n)), "tools not classified").toEqual([]);
    expect([...listed].filter((r) => r.startsWith("tool:") && !names.includes(r.slice(5))), "audit table tools the server no longer has").toEqual([]);
  });

  for (const viewer of VIEWERS) {
    it(`${viewer}: every route and tool answers as the table says, and nothing leaks`, async () => {
      const problems: string[] = [];
      const w = await makeWorld();
      const before = await w.svc.getPage(w.id.owner, SLUG, NOTE);
      for (const entry of TABLE) {
        for (const probe of entry.probes) {
          if (probe.isolate?.includes(viewer)) continue;
          await runProbe(w, viewer, entry, probe, problems);
        }
      }
      if (viewer !== "owner") {
        // The owner's private note is exactly as it was, and the project is still Ethan's and shared with Sam.
        const after = await w.svc.getPage(w.id.owner, SLUG, NOTE);
        if (after.version !== before.version || after.content !== before.content) problems.push(`${viewer}: the owner's private note was changed`);
        const project = await w.svc.viewProject(w.id.owner, SLUG);
        if (project.sharing?.otherUserId !== w.id.member) problems.push(`${viewer}: the project is no longer shared with the member`);
        if (project.name !== NAME) problems.push(`${viewer}: the project was renamed`);
      }
      // Probes that change the world for this viewer run each in a world of their own.
      for (const entry of TABLE) {
        for (const probe of entry.probes) {
          if (!probe.isolate?.includes(viewer)) continue;
          await runProbe(await makeWorld(), viewer, entry, probe, problems);
        }
      }
      expect(problems).toEqual([]);
    }, 300_000);
  }
});
