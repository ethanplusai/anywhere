# Sync API (v1)

The contract between the server and the `anywr` CLI. The MCP tools are a second door onto the same
operations; this file covers only the HTTP API. Both sides are built against this file. If it has to
change, change it here first and tell the other side.

Base path: `/api/v1`. JSON in and out, UTF-8. Every request carries
`Authorization: Bearer <personal access token>`.

## Shapes

```ts
type Project = {
  slug: string;          // unique per user, [a-z0-9-], 1-64 chars
  name: string;
  description: string;
  group: string;         // the business or group it belongs to, "" when none, at most 80 chars
  status: "active" | "paused" | "archived";
  repos: string[];       // its code repositories, each "host/owner/name" in lowercase
  skillTags: string[];   // skill tags it uses: Library skills with any of them load where it is open
  updatedAt: string;     // ISO 8601, latest change to the project, its details or any page
  // Only on a server with sharing on (see "Shared projects"); absent otherwise.
  sharing?: { role: "owner" | "member"; otherUserId: string; otherName: string } | null;
};

type PageMeta = {
  path: string;          // e.g. "overview.md", "topics/pricing.md"
  version: number;       // starts at 1, +1 on every change
  sha256: string;        // hex digest of the UTF-8 content
  size: number;          // bytes
  updatedAt: string;
  private?: boolean;     // only with sharing on: true for the caller's own private note (me/...)
};

type Page = PageMeta & { content: string };

type ApiError = { error: { code: string; message: string } };
```

Page paths: lowercase `[a-z0-9-]` segments, at most two segments, ending in `.md`.
Maximum page size 256 KiB.

## Endpoints

| Method and path | Body | 200 response | Errors |
|---|---|---|---|
| `GET /me` | | `{ user: { id, email } }` | 401 |
| `GET /projects?repo=<remote>` | | `{ projects: Project[] }`, only those listing that repository when `repo` is given | 401, 422 |
| `POST /projects` | `{ name, slug?, description?, group?, status?, repos? }` | `{ project: Project, pages: PageMeta[] }` (standard pages created) | 409 `slug_taken`, 422 |
| `PATCH /projects/:slug` | any of `{ name, description, group, status, repos, skillTags }` | `{ project: Project }` | 403 `owner_only`, 404, 422 |
| `GET /projects/:slug` | | `{ project: Project, pages: PageMeta[] }` | 404 |
| `GET /projects/:slug/pages/*path` | | `{ page: Page }` | 404 |
| `PUT /projects/:slug/pages/*path` | `{ content, baseVersion, for? }` | `{ page: PageMeta }` | 409 `version_conflict`, 422 |
| `POST /projects/:slug/pages/*path/append` | `{ content, for? }` | `{ page: PageMeta }` | 404, 422 |
| `DELETE /projects/:slug/pages/*path?baseVersion=N&for=` | | `{ deleted: true }` | 409 `version_conflict`, 422 `standard_page` |
| `GET /projects/:slug/export` | | `application/zip` of all pages | 404, 422 `too_large` |
| `DELETE /projects/:slug?confirm=<slug>` | | `{ deleted: true }` | 403 `owner_only`, 404, 422 `invalid_body` |

### Skills and the main agent file

What `anywr sync` uses to keep a person's skills and main agent file (CLAUDE.md, AGENTS.md,
GEMINI.md) in step with their agents' folders.

| Method and path | Body | 200 response | Errors |
|---|---|---|---|
| `GET /skills` | | `{ skills: { name, mode, tags, enabled, publishedVersion, digest, files: { path, size, sha256 }[] }[] }`, published skills only | 401 |
| `GET /skills/:name` | | `{ skill: { name, mode, tags, version, digest, files: { path, content }[] } }`, the published version | 404 |
| `PUT /skills/:name` | `{ files: { path, content }[], baseVersion }` | `{ skill }`, saved and published | 409 `version_conflict` with `current: { version, digest }`, 422 |
| `DELETE /skills/:name` | | `{ deleted: true }` | 404 |
| `GET /instructions` | | `{ instructions: { version, content, sha256, updatedAt } \| null }` | 401 |
| `PUT /instructions` | `{ content, baseVersion }` | `{ instructions: { version, sha256 } }` | 409 `version_conflict` with `current`, 422 `too_large`, `contains_secret` |

- `mode` is `always` (in every agent's skills folder and every chat) or `library` (where a project
  names one of its tags, or on request). `enabled: false` means the person turned it off.
- `baseVersion` is the version last synced: for a skill, its published version (a proposal still
  waiting for review does not count); 0 creates. A skill's body may be up to 6 MiB.
- `digest` is the sha256 hex of each file, sorted by path, written as `path NUL sha256 LF` and
  hashed again. The anywr command computes it the same way to tell what changed.
- The main agent file is at most 128 KiB; keys, tokens and passwords are refused.

### Writing

`PUT` with `baseVersion: 0` means "create; fail if it exists". Otherwise `baseVersion` must equal
the page's current version. On mismatch the server changes nothing and answers:

```json
{
  "error": { "code": "version_conflict", "message": "..." },
  "current": { "path": "...", "version": 7, "sha256": "...", "size": 123, "updatedAt": "...", "content": "...", "person": "Sam", "actor": "app:ChatGPT" }
}
```

`current` is `null` when the page was deleted on the server. `person` is who wrote the current
version (their display name, or their email) and `actor` the agent they wrote it with (`web`,
`app:<name>` or `token:<name>`, or `null`).

A `PUT` whose content is byte-identical to the current content succeeds without bumping the version.

`append` adds a newline if the page does not end with one, then the content, and bumps the version.
It never conflicts.

### Shared projects (optional)

Sharing is an optional feature for servers used by more than one person. It is off by default, and
turned on by starting the server with `ANYWHERE_SHARING=on`. Local mode (`ANYWHERE_LOCAL=1`) never
has it. With it off, nothing in this section exists: no `sharing` or `private` fields, no `for`, no
sharing error codes.

With it on, a person can share a project with one other person they have added as a collaborator in
the browser. Sharing, unsharing and leaving happen only in the browser; the API has no endpoint for
them.

- `GET /projects` lists the person's own projects and the projects shared with them. Each carries
  `sharing`: `null` when nobody else is on it, otherwise the caller's `role` and the other person's
  id and display name. A member sees the project under their own slug for it, which may differ
  from the owner's.
- The owner can do everything. A member can read, write, delete and restore shared pages, keep
  private notes, and export what they can see. Only the owner can change the project's details,
  delete it or share it: a member gets `403 owner_only` ("Only <owner's name> can do that.").
- A person who was removed from a project, or left it, gets `404 not_shared` ("This project is no
  longer shared with you.") on every request about it. Anyone else gets the usual `404 not_found`.
- Private notes are pages under `me/`. Each person's notes are their own: nobody else can read,
  list, search, export or change them, by any path or version number.

Each page write says who it is for with `for`: in the JSON body of `PUT` and `POST .../append`, and
as a query parameter on `DELETE` (`?baseVersion=3&for=shared`).

- `for: "shared"` writes the page everyone on the project sees. A path starting with `me/` is
  refused (`422 invalid_path`).
- `for: "me"` writes the caller's private note at `me/<path>`, which only they can see. The
  returned `PageMeta` has that path and `private: true`.
- On a shared project `for` is required. Without it nothing is written and the answer is
  `422 choose_audience`, whose message names the other person. On a project that is not shared it
  may be left out: a `me/` path is then a private note and any other path is shared.

On a server without sharing, `for` does not exist: a request that sends it is refused with
`422 invalid_body`.

On a shared project a `409 version_conflict` also says who wrote the current version:
`current.person` (their display name, or their email) and `current.actor` (the agent they used). See
Writing above.

The history of a project (who changed which page, and when sharing started or ended) is shown on the
project's Changes page in the browser, 50 entries at a time with an "Older changes" link
(`?before=<cursor>`). The API has no endpoint for it.

## Status codes

`401` missing or bad token. `403 owner_only`, with sharing on: only the project's owner can do
that. `404` unknown project or page (also used for another user's project); with sharing on,
`404 not_shared` for a project that is no longer shared with the caller.
`409` as above. `422` validation, with `code` one of `invalid_path`, `invalid_slug`, `too_large`,
`standard_page`, `invalid_body`, `quota_exceeded`, `contains_secret`, and with sharing on
`choose_audience`. `429` rate limited, with `Retry-After`; also sent
after repeated failed authentication from one address, and when a user has too many requests in
flight at once (`Retry-After: 1`).

`422 quota_exceeded`: the account is at a storage limit (projects per user, pages per project, or
total bytes of pages plus kept history). The message says which. Retrying does not help; the user
must delete something. It applies to `POST /projects`, `PUT` and `POST .../append`.

`422 contains_secret`: the page, or a project's name, description or group, contains something
shaped like a credential: an API key (Anthropic, OpenAI, Stripe, GitHub, AWS, Google, Slack and
others), a private key, a JSON web token, a bearer token, a password inside a URL, or a value
assigned to a name like `API_KEY` or `PASSWORD`. Nothing is saved. The message and
`secrets: [{ kind, line }]` say what was found and on which line, never the value. Remove it, or
write where the secret is kept instead, and send again.

## CLI link file

`.anywhere/.link.json`, written by `anywr link`, owned by the CLI:

```json
{
  "server": "https://example.com",
  "project": "acme-rebrand",
  "pages": { "overview.md": { "version": 3, "sha256": "..." } }
}
```

`pages` records the state last synced. A local file is "changed locally" when its hash differs from
the recorded hash; a page is "changed remotely" when the server version differs from the recorded
version.

## Details settled after review

These are binding for both sides.

### Paths, sizes, bytes

- A page path matches `^[a-z0-9][a-z0-9-]{0,62}(/[a-z0-9][a-z0-9-]{0,62})?\.md$`. So the final
  segment is a name plus `.md`, with no other dots. `overview.remote.md` is therefore not a valid
  page path, which keeps the CLI's conflict files out of sync.
- The standard pages are exactly `overview.md`, `plan.md`, `where.md`, `rules.md`, `decisions.md`,
  `open-questions.md`, `ideas.md` and `log.md`. They cannot be deleted. They can be emptied. A project made before a
  standard page existed gets it, from its template, the first time the project is opened.
- `*path` in URLs is the path with `/` left as-is and nothing else needing encoding.
- Content is stored and hashed as the exact UTF-8 bytes sent. Nothing is normalised: no line-ending
  conversion, no trimming, no BOM stripping. The CLI reads and writes files as raw bytes. `size` and
  the 256 KiB limit are in bytes. Request bodies over 1 MiB are refused with 422 `too_large`.
- `GET /projects` is not paginated.

### Versions and deletes

- A page's version never goes backwards and never restarts. Deleting a page keeps a tombstone; a
  page recreated at the same path continues from the tombstone's version plus one. A client holding
  an old version can therefore never match by accident.
- The server keeps the last 20 revisions of each page (configurable), and appends within ten minutes
  share one revision. Deleting a page removes its earlier revisions; a tombstone revision remains.
  v1 has no endpoint or tool that reads revisions.
- A `PUT` with identical bytes changes nothing: no version bump, no `updatedAt` change.
- Writes are serialised in the database (`UPDATE ... WHERE version = $base`, or a row lock). Two
  simultaneous writes on the same base: exactly one wins, the other gets `version_conflict`.
- `DELETE` conflicts use the same 409 body as `PUT`, including `current`.
- `append` on a page that does not exist is 404. It never creates a page.
- `PUT` with `baseVersion: 0` on a path that exists is a `version_conflict` carrying `current`.

### Projects

- `slug` is optional on create. Without it the server derives one from the name (lowercase, runs of
  other characters become `-`, trimmed to 64). If the result is taken, the answer is 409
  `slug_taken`; the server does not invent a suffix.
- `description` and `group` default to the empty string, `status` to `active`, `repos` to `[]`.
- A repository may be sent in any form a git remote takes (`git@github.com:Owner/Name.git`,
  `https://github.com/Owner/Name`, `github.com/owner/name`). It is stored as `host/owner/name` in
  lowercase, duplicates dropped, at most 20. `GET /projects?repo=` accepts the same forms, so an
  agent can pass a folder's remote as it is. `PATCH` replaces `repos` as a whole.
- Standard pages are created with a level-one heading and one line of italic guidance each, taken
  from `docs/layout.md`. They are ordinary pages at version 1.
- The export zip has pages at their paths under a single top-level folder named after the slug, and
  nothing else. A project larger than the export limit (64 MiB by default) answers `422 too_large`.
- Deleting a project deletes all its pages and their history. `confirm` must repeat the slug.

### Tokens and auth

- `/api/v1` accepts personal access tokens only. `/mcp` accepts personal access tokens and OAuth
  access tokens issued for the MCP resource.
- Personal access tokens look like `anywr_` followed by random characters, are stored hashed, have
  a user-given name, no scopes, may have an expiry chosen when created (an expired token is a 401
  like a revoked one), and can be revoked on the web page.
- `anywr login <server-url>` asks the user to paste a token created on the web page and verifies it
  with `GET /me`. There is no device flow in v1.
- A 401 from `/api/v1` uses the `ApiError` body with code `unauthorized`. A 401 from `/mcp` also
  carries the `WWW-Authenticate: Bearer resource_metadata="..."` header the MCP spec requires.
- Rate limiting: the CLI retries once after `Retry-After`, then fails with the server's message.

### CLI sync rules

The link file records, per page, `version` and `sha256` as last synced. Extend each entry with an
optional `mergeBase` number, used only while a conflict is open (below).

Local state of a page: **unchanged** (hash equals record), **changed** (hash differs), **new** (file
exists, no record), **deleted** (record exists, no file). Remote state: **unchanged** (version
equals record), **changed**, **new** (no record), **deleted** (record exists, server has no page).

Files the CLI ignores entirely: `.link.json`, anything ending `.remote.md`, anything that is not a
valid page path. A private note (`me/` and then a page path, such as `me/topics/x.md`) is a valid
page path.

On a project whose `sharing` is set, every write and delete `anywr push` sends says who it is for:
`for: "me"` for a `me/` path, `for: "shared"` for any other. When `sharing` is null or absent (a
server with sharing off), `for` is never sent.

`anywr pull`, per page:

| Local | Remote | Result |
|---|---|---|
| unchanged | changed | overwrite the file, update the record |
| unchanged | deleted | delete the file and the record |
| any | unchanged | leave alone (push deals with it) |
| none | new | write the file, add the record |
| changed or new | changed or new, same bytes | update the record, write nothing |
| changed or new | changed or new, different bytes | **conflict**: write the server copy to `<name>.remote.md`, set `mergeBase` to the server version, leave the file and the recorded hash alone |
| changed | deleted | keep the file, drop the record, report it; the next push recreates the page |
| deleted | changed | restore the server copy, update the record, report it |
| deleted | deleted | drop the record |

`anywr push`, per page:

- A page with a `<name>.remote.md` beside it is skipped and reported as an open conflict.
- **changed**: `PUT` with `baseVersion` = `mergeBase` if set, else the recorded version. On success
  update the record and clear `mergeBase`.
- **new**: `PUT` with `baseVersion: 0`.
- **deleted**: `DELETE` with the recorded version. A standard page is not deleted: it is restored
  from the server with a warning.
- A 409 with `current` set is handled exactly like the pull conflict row. For a deleted local file
  it restores the server copy instead.
- A 409 with `current: null` (deleted on the server): keep the file, drop the record, report it. The
  next push creates it again.
- Push runs every page it can and ends with a non-zero exit code if any conflict is open.

The merge routine the skill teaches: open `<name>.remote.md`, merge what matters into `<name>.md`,
delete the `.remote.md`, run `anywr push`.

`log.md` gets no special treatment in the CLI.

## MCP tool behaviour that mirrors this API

- `write_page` without `base_version` means create (the same as `baseVersion: 0`). Used on a page
  that exists, it returns a conflict; it never overwrites.
- A conflict is a tool result with `isError: true` whose text states plainly that the page changed,
  gives the current version and full current content, and says: merge your change into this content
  and call `write_page` again with `base_version` set to that version. With sharing on it also names
  who changed it and with which agent ("Sam via ChatGPT changed plan.md since you read it").
- With sharing on, `write_page`, `append_to_page`, `delete_page` and `restore_page` take `for`
  (`"shared"` or `"me"`), required on a shared project, and `propose_share` drafts a share that the
  person approves in the browser. With sharing off, these do not exist.
- `create_project` takes `name`, optional `slug`, optional `description`, and surfaces `slug_taken`.
- `get_project`, `read_page` and the write tools take a project slug. Agents resolve a name with
  `list_projects`.
- `get_project` computes each page's first non-empty line itself; that field is not in `PageMeta`.
- Page content in tool results is wrapped in `----- BEGIN PAGE CONTENT <id> (...) -----` and
  `----- END PAGE CONTENT <id> -----` markers. Clients must not rely on content starting at a fixed
  offset in the text.
- `/mcp` refuses JSON-RPC batches (array bodies) with 400 and error code -32600.
- `search` queries are at most 256 characters. `search` uses `websearch_to_tsquery('english', ...)` over current page content only, returns at
  most 20 results ranked by `ts_rank`, each with project slug, page path, version and a
  `ts_headline` snippet. It takes an optional project slug.
