-- 프로젝트·폴더 맵 PostgreSQL 정규화 (SQLite 플랜 범위外)
-- 적용: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/002_dataset_projects_normalize.postgres.sql

BEGIN;

CREATE TABLE IF NOT EXISTS dataset_projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  workflow_source_type TEXT NOT NULL DEFAULT 'native-yolo',
  target_total BIGINT NOT NULL DEFAULT 0,
  visible_to_workers BOOLEAN NOT NULL DEFAULT TRUE,
  vlm_source_file TEXT,
  classification_classes JSONB,
  created_at BIGINT,
  updated_at BIGINT,
  archived_at BIGINT,
  archive_snapshot JSONB
);

CREATE INDEX IF NOT EXISTS idx_dataset_projects_status ON dataset_projects (status);

CREATE TABLE IF NOT EXISTS folder_project_map (
  folder TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES dataset_projects (id) ON UPDATE CASCADE ON DELETE CASCADE,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_folder_project_map_project_id ON folder_project_map (project_id);

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS project_id TEXT;
-- FK는 기존 행·삭제 순서 때문에 선택 적용 (운영에서 백필 후 필요 시 수동 추가)
CREATE INDEX IF NOT EXISTS idx_tasks_project_id ON tasks (project_id);

COMMIT;
