-- Sharing a project with one other person. All of it is off unless the server turns sharing on.

ALTER TABLE users ADD COLUMN display_name text NOT NULL DEFAULT '';

-- A request to become collaborators, sent to an email address.
CREATE TABLE collaborator_requests (
  id         text PRIMARY KEY,
  from_user  text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_email   text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  status     text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined', 'withdrawn'))
);
CREATE INDEX collaborator_requests_from ON collaborator_requests (from_user);
CREATE INDEX collaborator_requests_to ON collaborator_requests (lower(to_email));

-- Two people who have agreed to share. One row per pair, the smaller id first.
CREATE TABLE collaborators (
  user_a     text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_b     text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_a, user_b),
  CHECK (user_a < user_b)
);
CREATE INDEX collaborators_b ON collaborators (user_b);

-- Who else can open a project, and the slug it has in their own list.
CREATE TABLE project_members (
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  slug       text NOT NULL,
  added_at   timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  PRIMARY KEY (project_id, user_id)
);
CREATE UNIQUE INDEX project_members_slug ON project_members (user_id, slug) WHERE removed_at IS NULL;

-- A private page belongs to one person: only they can see it. Two people can each have the same
-- private path in one project, so the path is unique per owner, not per project.
ALTER TABLE pages ADD COLUMN private_to text REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE pages DROP CONSTRAINT pages_project_id_path_key;
CREATE UNIQUE INDEX pages_project_path_owner ON pages (project_id, path, COALESCE(private_to, ''));

-- Who made each revision.
ALTER TABLE revisions ADD COLUMN user_id text REFERENCES users(id) ON DELETE SET NULL;

-- What happened to a project's sharing, for the notices people see.
CREATE TABLE project_events (
  id            bigserial PRIMARY KEY,
  project_id    text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('shared', 'unshared', 'left', 'moved_to_shared')),
  user_id       text,
  other_user_id text,
  path          text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX project_events_project ON project_events (project_id, id);

-- When a person last looked at a project.
CREATE TABLE project_views (
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  seen_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, project_id)
);

-- A share an agent proposed, waiting for the owner to approve it.
CREATE TABLE share_drafts (
  id              text PRIMARY KEY,
  owner_id        text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  collaborator_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_ids     jsonb NOT NULL,
  actor           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'dismissed'))
);
CREATE INDEX share_drafts_owner ON share_drafts (owner_id);
