CREATE TABLE repository_imports (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source_key TEXT NOT NULL,
  source_path TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  manual_json TEXT,
  assets_json TEXT NOT NULL,
  PRIMARY KEY (project_id, source_key, source_path)
) STRICT;
