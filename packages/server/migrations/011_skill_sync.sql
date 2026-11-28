-- Syncing a person's setup: each skill is Always (in every agent's skills folder and every chat)
-- or Library (loaded where a project names one of its tags, or on request), with tags.
ALTER TABLE skills
  ADD COLUMN mode text NOT NULL DEFAULT 'always' CHECK (mode IN ('always', 'library')),
  ADD COLUMN tags jsonb NOT NULL DEFAULT '[]'::jsonb;

-- The person's main agent file (CLAUDE.md, AGENTS.md, GEMINI.md): one master copy per account,
-- with history. anywr sync writes it to every agent on the person's computers.
CREATE TABLE agent_files (
  user_id        text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  latest_version integer NOT NULL,
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE agent_file_versions (
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version    integer NOT NULL,
  content    text NOT NULL,
  size       integer NOT NULL,
  actor      text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, version)
);

-- The skill tags a project uses: Library skills with any of them load where the project is open.
ALTER TABLE projects ADD COLUMN skill_tags jsonb NOT NULL DEFAULT '[]'::jsonb;
