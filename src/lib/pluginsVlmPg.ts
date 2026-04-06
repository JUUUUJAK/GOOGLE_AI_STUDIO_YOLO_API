import { pgReadQuery } from './pgPool.js';

export async function listVlmExportFilesFromDbPg() {
  const rows = await pgReadQuery<Record<string, unknown>>(
    `
        SELECT
          COALESCE("sourceFile", '') as "sourceFile",
          COUNT(*)::bigint as "totalTasks",
          SUM(CASE WHEN status IN ('SUBMITTED', 'APPROVED') THEN 1 ELSE 0 END)::bigint as "submittedTasks",
          MAX(COALESCE("lastUpdated", 0))::bigint as "lastUpdated"
        FROM vlm_tasks
        WHERE COALESCE("sourceFile", '') <> ''
        GROUP BY COALESCE("sourceFile", '')
        ORDER BY "sourceFile" ASC
      `,
    []
  );
  return rows.map((row) => ({
    sourceFile: String(row.sourceFile || ''),
    totalTasks: Number(row.totalTasks || 0),
    submittedTasks: Number(row.submittedTasks || 0),
    lastUpdated: Number(row.lastUpdated || 0)
  }));
}

/** normalizeJsonItemToTask / migrate 가 만든 taskRecord 를 PG upsert 파라미터 배열로 */
export function vlmMigrateLogToPgParams(log: Record<string, unknown>): unknown[] {
  return [
    log.id,
    log.taskId,
    log.userId,
    log.role,
    log.folder,
    log.action,
    log.timestamp,
    log.durationSeconds,
    log.isModified,
    log.stats,
    log.sourceType
  ];
}

export function vlmTaskRecordToPgParams(rec: Record<string, unknown>): unknown[] {
  return [
    rec.id,
    rec.name,
    rec.folder,
    rec.imageUrl,
    rec.txtPath ?? null,
    rec.assignedWorker ?? null,
    rec.status,
    rec.reviewerNotes ?? null,
    rec.isModified ?? 0,
    rec.lastUpdated,
    rec.sourceType,
    rec.sourceRefId,
    rec.sourceFile,
    rec.sourceData
  ];
}

export const VLM_TASK_UPSERT_IMPORT_PG = `
INSERT INTO vlm_tasks (
  id, name, folder, "imageUrl", "txtPath", "assignedWorker", status, "reviewerNotes", "isModified", "lastUpdated",
  "sourceType", "sourceRefId", "sourceFile", "sourceData"
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  folder = EXCLUDED.folder,
  "imageUrl" = EXCLUDED."imageUrl",
  "txtPath" = EXCLUDED."txtPath",
  "assignedWorker" = COALESCE(vlm_tasks."assignedWorker", EXCLUDED."assignedWorker"),
  status = EXCLUDED.status,
  "reviewerNotes" = EXCLUDED."reviewerNotes",
  "isModified" = EXCLUDED."isModified",
  "lastUpdated" = EXCLUDED."lastUpdated",
  "sourceType" = EXCLUDED."sourceType",
  "sourceRefId" = EXCLUDED."sourceRefId",
  "sourceFile" = EXCLUDED."sourceFile",
  "sourceData" = EXCLUDED."sourceData"
`;

export const VLM_TASK_UPSERT_MIGRATE_PG = `
INSERT INTO vlm_tasks (
  id, name, folder, "imageUrl", "txtPath", "assignedWorker", status, "reviewerNotes", "isModified", "lastUpdated",
  "sourceType", "sourceRefId", "sourceFile", "sourceData"
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  folder = EXCLUDED.folder,
  "assignedWorker" = EXCLUDED."assignedWorker",
  status = EXCLUDED.status,
  "reviewerNotes" = EXCLUDED."reviewerNotes",
  "isModified" = EXCLUDED."isModified",
  "lastUpdated" = EXCLUDED."lastUpdated",
  "sourceType" = EXCLUDED."sourceType",
  "sourceRefId" = EXCLUDED."sourceRefId",
  "sourceFile" = EXCLUDED."sourceFile",
  "sourceData" = EXCLUDED."sourceData"
`;

export const VLM_LOG_UPSERT_MIGRATE_PG = `
INSERT INTO vlm_logs (id, "taskId", "userId", role, folder, action, timestamp, "durationSeconds", "isModified", stats, "sourceType")
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (id) DO UPDATE SET
  "taskId" = EXCLUDED."taskId",
  "userId" = EXCLUDED."userId",
  role = EXCLUDED.role,
  folder = EXCLUDED.folder,
  action = EXCLUDED.action,
  timestamp = EXCLUDED.timestamp,
  "durationSeconds" = EXCLUDED."durationSeconds",
  "isModified" = EXCLUDED."isModified",
  stats = EXCLUDED.stats,
  "sourceType" = EXCLUDED."sourceType"
`;
