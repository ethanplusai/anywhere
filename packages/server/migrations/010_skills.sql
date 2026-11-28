-- A person's own skills, served to every agent they connect. Each version holds the whole bundle
-- of files. published_version is what agents get (while enabled); pending_version is a change an
-- agent proposed, waiting for the person to publish or dismiss it in the browser.

CREATE TABLE skills (
  id                text PRIMARY KEY,
  user_id           text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name              text NOT NULL,
  latest_version    integer NOT NULL,
  published_version integer,
  pending_version   integer,
  enabled           boolean NOT NULL DEFAULT true,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, name)
);

CREATE TABLE skill_versions (
  skill_id      text NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  version       integer NOT NULL,
  files         jsonb NOT NULL,
  size          integer NOT NULL,
  contains_code boolean NOT NULL,
  proposed      boolean NOT NULL DEFAULT false,
  base_version  integer,
  actor         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (skill_id, version)
);
