import { CliError } from "./errors.js";

export type Project = {
  slug: string;
  name: string;
  description: string;
  updatedAt: string;
  skillTags?: string[];
  /** Only on a server with sharing on: who else is on the project, or null when nobody. */
  sharing?: { role: "owner" | "member"; otherName: string } | null;
};
/** Who a write on a shared project is for. Never sent otherwise: a server without sharing refuses it. */
export type Audience = "shared" | "me";
export type SkillFile = { path: string; content: string };
/** A published skill as GET /skills lists it. */
export type RemoteSkill = {
  name: string;
  mode: "always" | "library";
  tags: string[];
  enabled: boolean;
  publishedVersion: number;
  digest: string;
  files: { path: string; size: number; sha256: string }[];
};
export type Instructions = { version: number; content: string; sha256: string; updatedAt: string };
export type PageMeta = { path: string; version: number; sha256: string; size: number; updatedAt: string };
export type Page = PageMeta & { content: string };

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    /** Present on a 409: the server's current copy (a page, a skill's version and digest, ...), or null if it was deleted there. */
    public readonly current?: Page | null,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export type ApiOptions = { sleep?: (ms: number) => Promise<void> };

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class Api {
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(
    public readonly server: string,
    private readonly token: string,
    opts: ApiOptions = {},
  ) {
    this.sleep = opts.sleep ?? defaultSleep;
  }

  /** Set to abort every request, for example after a time limit. */
  signal: AbortSignal | undefined;

  private async once(method: string, path: string, body: unknown): Promise<Response> {
    const init: RequestInit = {
      ...(this.signal ? { signal: this.signal } : {}),
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    try {
      return await fetch(`${this.server}/api/v1${path}`, init);
    } catch (e) {
      const cause = e instanceof Error && e.cause instanceof Error ? e.cause.message : (e as Error).message;
      throw new CliError(`Cannot reach ${this.server}: ${cause}`);
    }
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res = await this.once(method, path, body);
    // Under a time limit (the start-up step), a 429 is not waited out: the next run tries again.
    if (res.status === 429 && !this.signal) {
      const wait = Math.min(Math.max(Number(res.headers.get("retry-after")) || 1, 0), 30);
      await res.arrayBuffer();
      await this.sleep(wait * 1000);
      res = await this.once(method, path, body);
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    if (res.ok) return json as T;
    const j = (json ?? {}) as { error?: { code?: string; message?: string }; current?: Page | null };
    const code = j.error?.code ?? (res.status === 429 ? "rate_limited" : "http_error");
    const message = j.error?.message ?? `The server answered ${res.status}.`;
    throw new ApiError(res.status, code, message, "current" in j ? (j.current ?? null) : undefined);
  }

  me = () => this.request<{ user: { id: string; email: string } }>("GET", "/me");
  projects = () => this.request<{ projects: Project[] }>("GET", "/projects");
  createProject = (b: { name: string; slug?: string; description?: string }) =>
    this.request<{ project: Project; pages: PageMeta[] }>("POST", "/projects", b);
  getProject = (slug: string) => this.request<{ project: Project; pages: PageMeta[] }>("GET", `/projects/${slug}`);
  getPage = (slug: string, path: string) =>
    this.request<{ page: Page }>("GET", `/projects/${slug}/pages/${path}`).then((r) => r.page);
  putPage = (slug: string, path: string, content: string, baseVersion: number, audience?: Audience) =>
    this.request<{ page: PageMeta }>("PUT", `/projects/${slug}/pages/${path}`, {
      content,
      baseVersion,
      ...(audience ? { for: audience } : {}),
    }).then((r) => r.page);
  listSkills = () => this.request<{ skills: RemoteSkill[] }>("GET", "/skills").then((r) => r.skills);
  getSkill = (name: string) =>
    this.request<{ skill: { name: string; mode: string; tags: string[]; version: number; digest: string; files: SkillFile[] } }>("GET", `/skills/${name}`).then((r) => r.skill);
  putSkill = (name: string, files: SkillFile[], baseVersion: number) =>
    this.request<{ skill: { name: string; publishedVersion: number; digest: string } }>("PUT", `/skills/${name}`, { files, baseVersion }).then((r) => r.skill);
  deleteSkill = (name: string) => this.request<{ deleted: true }>("DELETE", `/skills/${name}`);
  getInstructions = () => this.request<{ instructions: Instructions | null }>("GET", "/instructions").then((r) => r.instructions);
  putInstructions = (content: string, baseVersion: number) =>
    this.request<{ instructions: { version: number; sha256: string } }>("PUT", "/instructions", { content, baseVersion }).then((r) => r.instructions);
  deletePage = (slug: string, path: string, baseVersion: number, audience?: Audience) =>
    this.request<{ deleted: true }>(
      "DELETE",
      `/projects/${slug}/pages/${path}?baseVersion=${baseVersion}${audience ? `&for=${audience}` : ""}`,
    );
}
