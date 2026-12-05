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
-- Every membership a person has had, current or not: deleting a person and looking a slug up use it.
CREATE INDEX project_members_user ON project_members (user_id, slug);

-- From here on a page path under me/ is always someone's private note. Pages already there were
-- ordinary pages, so they move to me-notes/ first, keeping their history (revisions follow the page
-- id). A path already taken gets -2, -3 and so on before .md. Before 012 a path has at most two
-- segments, so a me/ page is me/<name>.md; trying one more number than the project has pages always
-- finds a free one. Numbered names cannot equal another renamed page's own name, which is excluded.
WITH moving AS (
  SELECT id, project_id, substr(path, 4, length(path) - 6) AS stem FROM pages WHERE path LIKE 'me/%'
), candidates AS (
  SELECT m.id, n.n,
         'me-notes/' || CASE WHEN n.n = 1 THEN m.stem ELSE left(m.stem, 63 - length('-' || n.n)) || '-' || n.n END || '.md' AS path
    FROM moving m
   CROSS JOIN LATERAL generate_series(1, (SELECT count(*) + 1 FROM pages p WHERE p.project_id = m.project_id)::int) AS n(n)
), free AS (
  SELECT DISTINCT ON (c.id) c.id, c.path
    FROM candidates c JOIN moving m ON m.id = c.id
   WHERE NOT EXISTS (SELECT 1 FROM pages p WHERE p.project_id = m.project_id AND p.path = c.path)
     AND NOT EXISTS (SELECT 1 FROM moving o WHERE o.project_id = m.project_id AND o.id <> m.id AND 'me-notes/' || o.stem || '.md' = c.path)
   ORDER BY c.id, c.n
)
UPDATE pages SET path = free.path FROM free WHERE pages.id = free.id;

-- A private page belongs to one person: only they can see it. Two people can each have the same
-- private path in one project, so the path is unique per owner, not per project.
ALTER TABLE pages ADD COLUMN private_to text REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE pages DROP CONSTRAINT pages_project_id_path_key;
CREATE UNIQUE INDEX pages_project_path_owner ON pages (project_id, path, COALESCE(private_to, ''));
-- A page under me/ is always someone's private note, and a private note is always under me/. Looking
-- a page up by path relies on this. Pages already under me/ were renamed above, so all rows pass.
ALTER TABLE pages ADD CONSTRAINT pages_private_path CHECK ((private_to IS NULL) = (path NOT LIKE 'me/%'));
-- So deleting a person does not scan every page.
CREATE INDEX pages_private_to ON pages (private_to) WHERE private_to IS NOT NULL;

-- Who made each revision, and their name when they made it, so a change by someone whose account
-- is later deleted is still theirs (shown as "<name> (account deleted)"), not the owner's. Revisions
-- from before people were recorded have neither and are the project owner's.
ALTER TABLE revisions ADD COLUMN user_id text REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE revisions ADD COLUMN person_name text;
-- So deleting a person does not scan every revision.
CREATE INDEX revisions_user ON revisions (user_id) WHERE user_id IS NOT NULL;

-- What happened to a project's sharing, for the notices people see.
CREATE TABLE project_events (
  id            bigserial PRIMARY KEY,
  project_id    text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind          text NOT NULL CHECK (kind IN ('shared', 'unshared', 'left', 'moved_to_shared')),
  user_id       text,
  other_user_id text,
  path          text,
  -- The name of who did it at the time, shown with "(account deleted)" once their account is gone.
  person_name   text,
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
