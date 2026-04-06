-- YOLO API Studio — SQLite(vite.config 초기화)와 호환되는 PostgreSQL 스키마
-- 적용: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/schema.postgres.sql

BEGIN;

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  folder TEXT NOT NULL,
  "imageUrl" TEXT NOT NULL,
  "txtPath" TEXT,
  "assignedWorker" TEXT,
  status TEXT DEFAULT 'TODO',
  "reviewerNotes" TEXT DEFAULT '',
  "isModified" INTEGER DEFAULT 0,
  "lastUpdated" BIGINT,
  "sourceType" TEXT DEFAULT 'native-yolo',
  "sourceRefId" TEXT,
  "sourceFile" TEXT,
  "sourceData" TEXT,
  CONSTRAINT tasks_imageurl_unique UNIQUE ("imageUrl")
);

CREATE INDEX IF NOT EXISTS idx_tasks_folder ON tasks (folder);
CREATE INDEX IF NOT EXISTS idx_tasks_pagination ON tasks ("lastUpdated" DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_tasks_sourceType ON tasks ("sourceType");

CREATE TABLE IF NOT EXISTS folder_metadata (
  folder TEXT PRIMARY KEY,
  "assignedWorker" TEXT,
  tags TEXT,
  memo TEXT,
  "lastUpdated" BIGINT
);

CREATE TABLE IF NOT EXISTS logs (
  id TEXT PRIMARY KEY,
  "taskId" TEXT,
  "userId" TEXT,
  role TEXT,
  folder TEXT,
  action TEXT,
  "timestamp" BIGINT,
  "durationSeconds" DOUBLE PRECISION,
  "isModified" INTEGER,
  stats TEXT,
  "sourceType" TEXT DEFAULT 'native-yolo'
);

CREATE INDEX IF NOT EXISTS idx_logs_timestamp ON logs ("timestamp");
CREATE INDEX IF NOT EXISTS idx_logs_user ON logs ("userId");
CREATE INDEX IF NOT EXISTS idx_logs_sourceType_ts ON logs ("sourceType", "timestamp");

CREATE TABLE IF NOT EXISTS vlm_tasks (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  folder TEXT NOT NULL,
  "imageUrl" TEXT NOT NULL,
  "txtPath" TEXT,
  "assignedWorker" TEXT,
  status TEXT DEFAULT 'TODO',
  "reviewerNotes" TEXT DEFAULT '',
  "isModified" INTEGER DEFAULT 0,
  "lastUpdated" BIGINT,
  "sourceType" TEXT DEFAULT 'vlm-review',
  "sourceRefId" TEXT,
  "sourceFile" TEXT,
  "sourceData" TEXT
);

CREATE INDEX IF NOT EXISTS idx_vlm_tasks_folder ON vlm_tasks (folder);
CREATE INDEX IF NOT EXISTS idx_vlm_tasks_status ON vlm_tasks (status);
CREATE INDEX IF NOT EXISTS idx_vlm_tasks_pagination ON vlm_tasks ("lastUpdated" DESC, id ASC);

CREATE TABLE IF NOT EXISTS vlm_logs (
  id TEXT PRIMARY KEY,
  "taskId" TEXT,
  "userId" TEXT,
  role TEXT,
  folder TEXT,
  action TEXT,
  "timestamp" BIGINT,
  "durationSeconds" DOUBLE PRECISION,
  "isModified" INTEGER,
  stats TEXT,
  "sourceType" TEXT DEFAULT 'vlm-review'
);

CREATE INDEX IF NOT EXISTS idx_vlm_logs_timestamp ON vlm_logs ("timestamp");
CREATE INDEX IF NOT EXISTS idx_vlm_logs_user ON vlm_logs ("userId");

CREATE TABLE IF NOT EXISTS task_issues (
  id TEXT PRIMARY KEY,
  "taskId" TEXT NOT NULL,
  folder TEXT NOT NULL,
  "imageUrl" TEXT NOT NULL,
  type TEXT NOT NULL,
  "reasonCode" TEXT NOT NULL,
  comment TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'OPEN',
  "createdBy" TEXT NOT NULL,
  "createdAt" BIGINT NOT NULL,
  "resolvedBy" TEXT,
  "resolvedAt" BIGINT,
  "resolutionNote" TEXT
);

CREATE INDEX IF NOT EXISTS idx_task_issues_status_createdAt ON task_issues (status, "createdAt" DESC);
CREATE INDEX IF NOT EXISTS idx_task_issues_taskId ON task_issues ("taskId");

CREATE TABLE IF NOT EXISTS vacations (
  id TEXT PRIMARY KEY,
  "userId" TEXT NOT NULL,
  "startDate" TEXT NOT NULL,
  "endDate" TEXT NOT NULL,
  days DOUBLE PRECISION NOT NULL DEFAULT 1,
  note TEXT DEFAULT '',
  "createdAt" BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS deleted_tasks (
  id TEXT PRIMARY KEY,
  "sourceType" TEXT,
  "timestamp" BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_deleted_tasks_timestamp ON deleted_tasks ("timestamp");

COMMIT;
