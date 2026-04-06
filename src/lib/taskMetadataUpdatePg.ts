import type { PoolClient } from 'pg';
import { metadataUpdateUsesVlmTable, type MetadataUpdateItem } from './taskMetadataUpdate.js';

/** PG는 따옴표 없는 식별자를 소문자로 접어 imageUrl → imageurl 오류가 남. 스키마는 "imageUrl" 등 쌍따옴표 컬럼. */
const updateTaskSql = `UPDATE tasks SET
    status = COALESCE($1, status),
    "isModified" = COALESCE($2, "isModified"),
    "assignedWorker" = COALESCE($3, "assignedWorker"),
    "reviewerNotes" = COALESCE($4, "reviewerNotes"),
    "sourceType" = COALESCE($5, "sourceType"),
    "sourceRefId" = COALESCE($6, "sourceRefId"),
    "sourceFile" = COALESCE($7, "sourceFile"),
    "sourceData" = COALESCE($8, "sourceData"),
    "lastUpdated" = $9
  WHERE id = $10 OR "imageUrl" = $11 OR "imageUrl" = $12`;

const updateVlmTaskSql = `UPDATE vlm_tasks SET
    status = COALESCE($1, status),
    "isModified" = COALESCE($2, "isModified"),
    "assignedWorker" = COALESCE($3, "assignedWorker"),
    "reviewerNotes" = COALESCE($4, "reviewerNotes"),
    "sourceType" = COALESCE($5, "sourceType"),
    "sourceRefId" = COALESCE($6, "sourceRefId"),
    "sourceFile" = COALESCE($7, "sourceFile"),
    "sourceData" = COALESCE($8, "sourceData"),
    "lastUpdated" = $9
  WHERE id = $10 OR "imageUrl" = $11 OR "imageUrl" = $12`;

export function createApplyTaskMetadataUpdatePg(client: PoolClient) {
  let vlmExists: boolean | null = null;

  async function ensureVlm(): Promise<boolean> {
    if (vlmExists !== null) return vlmExists;
    const r = await client.query(
      `SELECT 1 AS x FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`,
      ['vlm_tasks']
    );
    vlmExists = (r.rowCount ?? 0) > 0;
    return vlmExists;
  }

  return async (item: MetadataUpdateItem) => {
    const { id, key, updates } = item;
    const imageUrl = key?.startsWith('/') ? key : key ? '/datasets/' + key : null;
    const useVlmTable = metadataUpdateUsesVlmTable(id, updates);

    if (useVlmTable && !(await ensureVlm())) {
      throw new Error('vlm_tasks table does not exist');
    }

    const cur = useVlmTable
      ? await client.query(`SELECT status FROM vlm_tasks WHERE id = $1`, [id])
      : await client.query(`SELECT status FROM tasks WHERE id = $1`, [id]);
    const currentStatus = cur.rows[0]?.status as string | undefined;

    const u = updates ? { ...updates } : {};
    if (currentStatus === 'ISSUE_PENDING' && u.status && String(u.status) !== 'ISSUE_PENDING') {
      console.log(
        `[Guard] Blocking status update for locked task ${id}: ${currentStatus} -> ${u.status}`
      );
      u.status = 'ISSUE_PENDING';
    }

    const sql = useVlmTable ? updateVlmTaskSql : updateTaskSql;
    await client.query(sql, [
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
    ]);
  };
}
