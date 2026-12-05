# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Optional sharing, for servers used by more than one person, turned on with
  `ANYWHERE_SHARING=on` (off by default, never in local mode). People add each other as
  collaborators and share a project with one collaborator, in the browser and after a recent
  sign-in. Agents can only draft a share (`propose_share`) for the person to approve.
- On a shared project, the owner can do everything; the other person can read, write, delete and
  restore shared pages and export what they see. Renaming, regrouping, deleting, sharing and
  unsharing are the owner's: others get `403 owner_only`. Someone who left or was removed gets
  `404 not_shared` ("This project is no longer shared with you.").
- Private notes: pages under `me/` that only their author sees, everywhere (pages, history,
  Changes, search, export, briefings and panels).
- Every page write on a shared project names its audience with `for: "shared"` or `for: "me"`
  (`?for=` on `DELETE`); without it nothing is written and the answer is `422 choose_audience`.
- Every revision records the person as well as the agent, and a `409 version_conflict` names them
  in `current.person` and `current.actor`. Each project has a Changes timeline, and the project page
  shows what the other person changed since you last looked.
- The projects list groups projects, with "Shared with me" as its own section, and the owner can
  move several projects to a group at once.
- A test calls every project route and tool as the owner, a member, a former member and a stranger,
  and fails if a new project route is not in its table.
- `anywr push` says who each write is for on a shared project (`me/` paths for the person, the rest
  shared) and never sends `for` otherwise, and private notes in a folder (`me/topics/x.md`) sync.
- The MCP endpoint also speaks MCP revision 2026-07-28 (`server/discover`, the protocol version in
  each request's `_meta`, `resultType` and cache hints on results), beside the older revisions,
  which are unchanged.
- Skills over MCP: the server offers the Anywhere skill through the Skills extension
  (`io.modelcontextprotocol/skills`): `skills/list`, `skills/get`, and each file as
  `skill://anywhere/...` with its size and SHA-256. Agents that support it, such as Claude and
  Claude Code, get the skill when they connect, with nothing to install.
- Your own skills: write or paste skills under Skills in the web app, and every agent you connect
  gets them, over the Skills extension as `skill://personal/<name>/...` or through the new
  `list_skills` and `get_skill` tools. Agents can only propose a skill (`propose_skill`); you review
  what it changes and publish or dismiss it in the browser. Skills keep their versions, can be
  turned off, count toward your storage, are emailed to you when published, and come with
  "Download everything".

- Always and Library skills, with tags. Always skills go to every agent; Library skills load where
  a project names one of their tags (`get_project` and `resume` list them), or on request. Projects
  gain `skillTags`, set on their "Skills for this project" page or with `update_project`. Accounts
  hold up to 200 skills, each up to 100 files and 4 MB, with more text file types.
- Your main agent file (CLAUDE.md, AGENTS.md, GEMINI.md), kept in Anywhere with history and edited
  under Instructions.
- `anywr sync` and `anywr sync --setup`: keep your skills and main agent file in step between
  Anywhere and every coding agent's own folders, two-way, with conflicts and backups. Setup adds a
  start-up step to Claude Code. `anywr skills remove <name>` deletes a skill everywhere.
- HTTP API: `GET/PUT/DELETE /skills`, `GET/PUT /instructions`, and `skillTags` on projects.
- Coding agents connected with `?skills=files` get no personal skills from the connector, since
  they read them from disk.

### Changed

- Migration 012 renames every existing page under `me/` to `me-notes/` (adding `-2`, `-3` and so
  on when that path is taken), on every server, whether sharing is on or off. From then on a `me/`
  path is always a private note. The pages keep their history.
- The Skills extension (`skills/list`) carries Always skills only; `list_skills` and `get_skill`
  reach Library skills too.
- Browser forms that save a skill take skills larger than 64 KB.

### Fixed

- In the browser, an action only the owner of a shared project can take answers "Only the owner
  can do that" (403) instead of a server error.
- The server reports version 0.2.0, plus the release a build names in `ANYWHERE_RELEASE` (for
  example its commit), so apps that keep a server's tool list see a new version with every release
  and fetch the tools again. The Docker image takes it as a build argument.
- The Anywhere skill's `plan.md` and `where.md` templates use the same heading levels as `guide`
  (`## Goal`, not `### Goal`), and the skill now explains `propose_skill`.
- Buttons in the in-chat panels (such as Confirm on the map of your work) post their message into the
  chat again, in the shape MCP Apps requires (a list of content blocks). Where an app will not post
  messages, the panel gives the choices to the agent as context and asks you to send "go", and only
  shows text to copy when neither works. The panel also ignores messages from anything but the app
  that frames it.

### Changed

- Accounts have no passwords. People sign in with a six-digit code (and a one-time link) sent to
  their email, with GitHub, or with a passkey. Existing accounts sign in by email from now on;
  their password hashes are deleted by migration 009. Every account created now has a verified
  email.
- Deleting a project or the account, changing the email and adding or removing a way to sign in
  need a confirmation in the last ten minutes (a passkey or an emailed code) instead of a password.
- A server with accounts needs a way to send email: `RESEND_API_KEY` or `ANYWHERE_SMTP_URL`, and
  `ANYWHERE_MAIL_FROM`. In production it refuses to start without one.
- `ANYWHERE_SIGNIN_EMAIL_LIMIT` now limits codes sent to one address per hour (default 5).
- HSTS includes subdomains; the web pages' CSP allows same-origin `fetch` for passkeys.

### Added

- The web pages have an icon (`/assets/mark.svg`, `/assets/mark.png`), and every email shows the
  mark beside the product name, with links to the website, account security and support in the
  footer. The mark is loaded from the server's own `/assets/mark.png`, the same address for every
  message. `assets/brand/logo-512.png` is a square logo for OAuth consent screens.
- Sign in with GitHub through the server's own GitHub OAuth app (`GITHUB_CLIENT_ID`,
  `GITHUB_CLIENT_SECRET`), with `state` and PKCE.
- Passkeys: add them on the security page, sign in with one, and use one to confirm changes.
- A security page: ways to sign in, passkeys, every signed-in browser (sign out any one of them),
  and recent account activity with the browser and network each came from.
- Security emails for new GitHub sign-ins, connected apps, new tokens, passkey and GitHub changes,
  email changes (sent to the old address) and account deletion. Branded templates with plain-text
  parts and no remote images. `ANYWHERE_MAIL_ALLOWLIST` keeps staging mail to test addresses.
- Change the account's email, confirmed by a code sent to the new address.
- Download every project at once from the security page.

- Setting up maps the work a person already has. The skill's new `scripts/map-work.mjs` replaces
  `find-projects.mjs`: it merges every checkout, copy and worktree of a repository, groups
  repositories by owner and product, reads session titles to say what each was about, notes where
  each is hosted, and sets aside temporary folders, test runs, generated sites, other people's
  projects and folders that no longer exist. `choose_projects` now shows that map grouped by
  business, with bring in, one line or skip for each and a box for corrections.
- Projects have a `group` (the business they belong to), a `status` (`active`, `paused` or
  `archived`) and `repos` (their code repositories). `create_project` takes them, the new
  `update_project` tool and `PATCH /api/v1/projects/:slug` change them, and `list_projects` (and
  `GET /projects?repo=`) finds the project for a folder from its git remote. The projects board
  lists projects under their group and tucks archived ones away.
- Two new standard pages: `where.md` (repositories, hosting, services and how the parts connect)
  and `rules.md` (how to work on the project).
- The setting-up map reads every Claude Code config folder (`CLAUDE_CONFIG_DIR` and any
  `~/.claude*` folder with sessions), not only `~/.claude`, and lists each project's saved agent
  memory so setting up can fill `rules.md` and `decisions.md` from it.
- Anywhere refuses to store secrets. A page, append or project detail that contains an API key,
  private key, JSON web token, bearer token, password in a URL or a value assigned to a secret name
  is refused with `422 contains_secret`, naming the kind and line but never the value.

## [0.1.0] - Unreleased

The first public release.

### Added

- MCP server over Streamable HTTP with fourteen tools: `guide`, `list_projects`, `create_project`, `get_project`, `resume`, `read_page`, `write_page`, `append_to_page`, `delete_page`, `search`, and `show_projects`, `show_project`, `show_page` and `choose_projects`, which draw Anywhere in the conversation.
- A standard page layout per project (`overview`, `decisions`, `open-questions`, `ideas`, `log` and `topics/`), described once in `docs/layout.md`.
- Versioned writes with conflict detection, the last 20 versions of every page kept, and a record of which app, token or person made each version.
- OAuth 2.1 authorization server with PKCE, dynamic client registration, client ID metadata documents, refresh-token rotation and revocation, and a consent page that warns about unverified apps.
- Web app: projects with recent changes, a page sidebar, editing with conflict handling, history with line diffs and restore, search, topic pages, zip export, connect guides per agent, connected apps, personal access tokens and account settings.
- Sync API and the `anywr` command, which mirrors a project into a git-ignored `.anywhere/` folder.
- The Anywhere skill for Claude Code and Codex.
- Sign-up modes (`open`, `approved`, `closed`), and an optional separate host for the MCP endpoint.
- Docker Compose setup with Postgres, and a demo data seed for local review.
- Local mode (`pnpm local`, or `ANYWHERE_LOCAL=1`): Anywhere for one person on their own computer. It listens on loopback only, refuses requests naming another host (DNS rebinding) or sent from another website, and has no accounts: a one-time link unlocks the browser and agents send a token from an owner-only file in `~/.anywhere`.
- The onboarding walkthrough at `/welcome`, with its own drawings, and the skill as a download at `/skill/anywhere.tar.gz`.
- `plan.md`, a standard page for where the work stands (goal, phases, Now, Next, Blocked), so work survives a change of agent, account or provider. Projects made earlier get it the first time they are opened.
- The `resume` tool: a short briefing to carry on with a project.
- "Set up Anywhere" in the skill, with `scripts/find-projects.mjs`, which lists a person's projects from Claude Code sessions, Codex sessions and git folders without reading any content.
- Local mode has no storage quotas: projects, pages per project, total storage and export size are unlimited unless a limit is set.
- One-click connect in local mode: the start page has a Connect button for Claude Code and for Codex that adds this Anywhere to the agent and installs the skill, in place of the four-step walkthrough of commands.
- Anywhere's interface in the conversation, for apps that support MCP Apps: `show_projects`, `show_project`, `show_page` and `choose_projects` draw the projects board, a project, a page and the set-up checklist in the chat, in the web app's design, and move between them in place. Apps that cannot draw panels get the same content as text.
- `docs/install-for-agents.md` and a "Getting connected" section in the skill, so an agent asked to set up Anywhere can install and connect it without the person running commands.
- Security hardening from a full audit: rate limits, per-account quotas, hashed tokens, content security policy, sanitised rendering and content markers for agents. See `docs/security`.
- A second security review before release: the `anywr` command no longer trusts a server or a link file to name files or to receive `ANYWR_TOKEN`, markdown formatting has a time limit, client registration is limited per address, the local unlock token is single-use, and Docker Compose passes every `.env` setting to the server. See `docs/security/2026-11-25-review.md`.
