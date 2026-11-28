-- Syncing a person's setup: each skill is Always (in every agent's skills folder and every chat)
-- or Library (loaded where a project names one of its tags, or on request), with tags.
ALTER TABLE skills
  ADD COLUMN mode text NOT NULL DEFAULT 'always' CHECK (mode IN ('always', 'library')),
  ADD COLUMN tags jsonb NOT NULL DEFAULT '[]'::jsonb;
