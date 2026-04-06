import type Database from 'better-sqlite3';
import { hasTable } from './dbConnection.js';

const updateTaskSql = `
  UPDATE tasks SET
    status = COALESCE(?, status),
    isModified = COALESCE(?, isModified),
    assignedWorker = COALESCE(?, assignedWorker),
    reviewerNotes = COALESCE(?, reviewerNotes),
    sourceType = COALESCE(?, sourceType),
    sourceRefId = COALESCE(?, sourceRefId),
    sourceFile = COALESCE(?, sourceFile),
    sourceData = COALESCE(?, sourceData),
    lastUpdated = ?
  WHERE id = ? OR imageUrl = ? OR imageUrl = ?
`;

const updateVlmTaskSql = `
  UPDATE vlm_tasks SET
    status = COALESCE(?, status),
    isModified = COALESCE(?, isModified),
    assignedWorker = COALESCE(?, assignedWorker),
    reviewerNotes = COALESCE(?, reviewerNotes),
    sourceType = COALESCE(?, sourceType),
    sourceRefId = COALESCE(?, sourceRefId),
    sourceFile = COALESCE(?, sourceFile),
    sourceData = COALESCE(?, sourceData),
    lastUpdated = ?
  WHERE id = ? OR imageUrl = ? OR imageUrl = ?
`;

export type MetadataUpdateItem = {
  id?: string;
  key?: string | null;
  updates?: Record<string, unknown> | null;
};

/** JSON import 태스크 id(`vlm-json:...`)·마이그레이션 id(`vlm:...`) 모두 vlm_tasks 로 라우팅 */
export function metadataUpdateUsesVlmTable(
  id: unknown,
  updates: Record<string, unknown> | null | undefined
): boolean {
  const sid = String(id || '');
  return (
    String(updates?.sourceType || '').toLowerCase() === 'vlm-review' ||
    sid.startsWith('vlm:') ||
    sid.startsWith('vlm-json:')
  );
}

/** 레거시 vite.config.ts applyTaskMetadataUpdate 와 동일 */
export function createApplyTaskMetadataUpdate(db: Database.Database) {
  const updateTaskMetadataStmt = db.prepare(updateTaskSql);
  const updateVlmTaskMetadataStmt = db.prepare(updateVlmTaskSql);

  return (item: MetadataUpdateItem) => {
    const { id, key, updates } = item;
    const imageUrl = key?.startsWith('/') ? key : key ? '/datasets/' + key : null;
    const useVlmTable = metadataUpdateUsesVlmTable(id, updates);

    if (useVlmTable && !hasTable(db, 'vlm_tasks')) {
      throw new Error('vlm_tasks table does not exist');
    }

    const table = useVlmTable ? 'vlm_tasks' : 'tasks';
    const currentStatus = (
      db.prepare(`SELECT status FROM ${table} WHERE id = ?`).get(id) as { status?: string } | undefined
    )?.status;

    const u = updates ? { ...updates } : {};
    if (
      currentStatus === 'ISSUE_PENDING' &&
      u.status &&
      String(u.status) !== 'ISSUE_PENDING'
    ) {
      console.log(
        `[Guard] Blocking status update for locked task ${id}: ${currentStatus} -> ${u.status}`
      );
      u.status = 'ISSUE_PENDING';
    }

    const stmt = useVlmTable ? updateVlmTaskMetadataStmt : updateTaskMetadataStmt;
    stmt.run(
      u.status ?? null,
      u.isModified !== undefined ? ((u.isModified as boolean) ? 1 : 0) : null,
      u.assignedWorker ?? null,
      u.reviewerNotes ?? null,
      u.sourceType ?? null,
      u.sourceRefId ?? null,
      u.sourceFile ?? null,
      u.sourceData ?? null,
      (u.lastUpdated as number) || Date.now(),
      id || null,
      imageUrl,
      key || null
    );
  };
}
