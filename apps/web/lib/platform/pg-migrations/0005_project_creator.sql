-- saved_projects.created_by — the user who created the project. Null when
-- unknown. A personal project (owner_id is not an organisation) takes its
-- owner; an organisation project stays null, since no row says who made it.
-- Safe to run twice: the column is added once and only null rows are filled.
ALTER TABLE saved_projects ADD COLUMN IF NOT EXISTS created_by text;

UPDATE saved_projects
   SET created_by = owner_id
 WHERE created_by IS NULL
   AND owner_id <> ''
   AND owner_id NOT IN (SELECT id FROM orgs);
