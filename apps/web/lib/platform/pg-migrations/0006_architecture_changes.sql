-- architecture_changes — proposed changes to a saved project. A row goes when
-- its project row goes. commands and before_payload are jsonb; before_payload
-- is the project as it was before an accept, kept for one day for undo.
CREATE TABLE architecture_changes (
  id             text PRIMARY KEY,
  owner_id       text NOT NULL,
  project_id     text NOT NULL,
  created_by     text NOT NULL,
  base_rev       integer NOT NULL,
  result_rev     integer,
  request        text NOT NULL,
  commands       jsonb NOT NULL,
  before_payload jsonb,
  status         text NOT NULL,
  created_at     timestamptz NOT NULL,
  expires_at     timestamptz NOT NULL,
  decided_at     timestamptz,
  FOREIGN KEY (owner_id, project_id)
    REFERENCES saved_projects (owner_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_architecture_changes_project
  ON architecture_changes (owner_id, project_id, created_by);
