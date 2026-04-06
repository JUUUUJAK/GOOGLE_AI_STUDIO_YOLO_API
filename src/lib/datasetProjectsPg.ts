import type { PoolClient } from 'pg';
import { pgTableExists } from './pgPool.js';
import type { DatasetsStore } from './datasetsStore.js';
import { normalizeWorkflowSourceType, projectVlmSourceFilesListFromRow } from './datasetsStore.js';
import { datasetsRelPathToImageUrlLikePrefix, escapeSqlLikePatternPrefix } from './sqlLike.js';

export async function datasetProjectsTablesReady(client: PoolClient): Promise<boolean> {
  return (await pgTableExists('dataset_projects')) && (await pgTableExists('folder_project_map'));
}

/** JSON 기준: 아카이브가 아닌 프로젝트에 매핑된 폴더 키 */
export function listActiveMappedFolderKeysFromStore(store: DatasetsStore): string[] {
  const projects = store.readProjects();
  const map = store.readProjectMap();
  const out: string[] = [];
  for (const [folder, data] of Object.entries(map)) {
    const pid = data?.projectId;
    if (!pid) continue;
    const p = projects[pid];
    const st = String(p?.status || 'ACTIVE').toUpperCase();
    if (st === 'ARCHIVED') continue;
    const norm = String(folder).replace(/\\/g, '/').replace(/\/+$/, '') || folder;
    out.push(norm);
  }
  return [...new Set(out)];
}

/** PG 맵이 비어 있지 않으면 PG, 아니면 store(JSON) */
export async function resolveActiveSyncFolderKeys(
  client: PoolClient,
  store: DatasetsStore
): Promise<string[]> {
  if (await datasetProjectsTablesReady(client)) {
    const c = await client.query(`SELECT COUNT(*)::int AS n FROM folder_project_map`);
    const n = Number(c.rows[0]?.n || 0);
    if (n > 0) return listActiveMappedFolders(client);
  }
  return listActiveMappedFolderKeysFromStore(store);
}

async function upsertOneDatasetProjectRow(
  client: PoolClient,
  id: string,
  r: Record<string, unknown>
): Promise<void> {
  const status =
    String(r?.status || '').toUpperCase() === 'ARCHIVED' ? 'ARCHIVED' : 'ACTIVE';
  const wf = normalizeWorkflowSourceType(r?.workflowSourceType);
  const classes =
    wf === 'image-classification' && Array.isArray(r?.classificationClasses)
      ? JSON.stringify(r.classificationClasses)
      : null;
  const vlmForPg = projectVlmSourceFilesListFromRow(r);

  await client.query(
    `
      INSERT INTO dataset_projects (
        id, name, status, workflow_source_type, target_total, visible_to_workers,
        vlm_source_file, classification_classes, created_at, updated_at, archived_at, archive_snapshot
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12::jsonb)
      ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        status = EXCLUDED.status,
        workflow_source_type = EXCLUDED.workflow_source_type,
        target_total = EXCLUDED.target_total,
        visible_to_workers = EXCLUDED.visible_to_workers,
        vlm_source_file = EXCLUDED.vlm_source_file,
        classification_classes = EXCLUDED.classification_classes,
        created_at = COALESCE(dataset_projects.created_at, EXCLUDED.created_at),
        updated_at = EXCLUDED.updated_at,
        archived_at = EXCLUDED.archived_at,
        archive_snapshot = EXCLUDED.archive_snapshot
    `,
    [
      id,
      String(r?.name || '').trim() || id,
      status,
      wf,
      Math.max(0, Number(r?.targetTotal || 0)),
      r?.visibleToWorkers === undefined ? true : Boolean(r.visibleToWorkers),
      vlmForPg.length > 0 ? vlmForPg[0] : null,
      classes,
      Number(r?.createdAt || 0) || null,
      Number(r?.updatedAt || 0) || null,
      Number(r?.archivedAt || 0) || null,
      r?.archiveSnapshot != null ? JSON.stringify(r.archiveSnapshot) : null
    ]
  );
}

/** 단일 프로젝트 행 upsert (맵 FK 만족용·API 이중 기록) */
export async function upsertDatasetProjectFromStore(
  client: PoolClient,
  store: DatasetsStore,
  projectId: string
): Promise<void> {
  const projects = store.readProjects();
  const row = projects[projectId];
  if (!row) throw new Error(`project not found: ${projectId}`);
  await upsertOneDatasetProjectRow(client, projectId, row as Record<string, unknown>);
}

/** JSON store 내용을 PG에 upsert (시드·배치용; 기존 행은 갱신) */
export async function seedDatasetProjectsFromStore(
  client: PoolClient,
  store: DatasetsStore
): Promise<{ projectsUpserted: number; mapRows: number }> {
  const projects = store.readProjects();
  const map = store.readProjectMap();
  let projectsUpserted = 0;

  for (const [id, row] of Object.entries(projects)) {
    await upsertOneDatasetProjectRow(client, id, row as Record<string, unknown>);
    projectsUpserted += 1;
  }

  let mapRows = 0;
  for (const [folder, entry] of Object.entries(map)) {
    const norm = String(folder || '').replace(/\\/g, '/').replace(/\/+$/, '') || folder;
    const pid = entry?.projectId;
    if (!pid) continue;
    await client.query(
      `
      INSERT INTO folder_project_map (folder, project_id, updated_at)
      VALUES ($1, $2, $3)
      ON CONFLICT (folder) DO UPDATE SET
        project_id = EXCLUDED.project_id,
        updated_at = EXCLUDED.updated_at
    `,
      [norm, String(pid), Number(entry?.updatedAt || Date.now())]
    );
    mapRows += 1;
  }

  return { projectsUpserted, mapRows };
}

/** 아카이브가 아닌 프로젝트에 매핑된 폴더 키 목록 */
export async function listActiveMappedFolders(client: PoolClient): Promise<string[]> {
  const res = await client.query<{ folder: string }>(
    `
    SELECT m.folder
    FROM folder_project_map m
    INNER JOIN dataset_projects p ON p.id = m.project_id
    WHERE COALESCE(p.status, 'ACTIVE') != 'ARCHIVED'
    ORDER BY m.folder
  `
  );
  return res.rows.map((r) => r.folder);
}

export async function deleteFolderProjectMapKeys(client: PoolClient, folderKeys: string[]): Promise<void> {
  const keys = [...new Set(folderKeys.map((k) => String(k || '').replace(/\\/g, '/').replace(/\/+$/, '')).filter(Boolean))];
  if (!keys.length) return;
  await client.query(`DELETE FROM folder_project_map WHERE folder = ANY($1::text[])`, [keys]);
}

export async function upsertFolderProjectMapRow(
  client: PoolClient,
  folderNorm: string,
  projectId: string | null,
  updatedAt: number
): Promise<void> {
  if (!projectId) {
    await deleteFolderProjectMapKeys(client, [folderNorm]);
    return;
  }
  await client.query(
    `
    INSERT INTO folder_project_map (folder, project_id, updated_at)
    VALUES ($1, $2, $3)
    ON CONFLICT (folder) DO UPDATE SET
      project_id = EXCLUDED.project_id,
      updated_at = EXCLUDED.updated_at
  `,
    [folderNorm, projectId, updatedAt]
  );
}

/** tasks.project_id 백필: folder 문자열이 folder_project_map.folder와 정확히 일치할 때 */
export async function backfillTasksProjectId(client: PoolClient): Promise<number> {
  const res = await client.query(`
    UPDATE tasks t
    SET project_id = m.project_id
    FROM folder_project_map m
    WHERE t.folder = m.folder
      AND (t.project_id IS DISTINCT FROM m.project_id)
  `);
  return res.rowCount ?? 0;
}

/**
 * 맵 키(폴더 접두) 아래 native-yolo task에 project_id 반영 또는 해제.
 * folder = 정확히 일치 또는 하위 경로(folder/prefix/...) 일 때 포함.
 */
export async function propagateProjectIdToTasksUnderFolder(
  client: PoolClient,
  folderNorm: string,
  projectId: string | null
): Promise<number> {
  const norm = String(folderNorm || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm) return 0;
  const likePat = escapeSqlLikePatternPrefix(norm);
  const imgLike = datasetsRelPathToImageUrlLikePrefix(norm);
  if (projectId) {
    const res = await client.query(
      `
      UPDATE tasks
      SET project_id = $1
      WHERE COALESCE("sourceType", 'native-yolo') = 'native-yolo'
        AND (
          folder = $2 OR folder LIKE $3 ESCAPE '\\'
          OR ($4::text IS NOT NULL AND "imageUrl" LIKE $4 ESCAPE '\\')
        )
    `,
      [projectId, norm, likePat, imgLike]
    );
    return res.rowCount ?? 0;
  }
  const res = await client.query(
    `
    UPDATE tasks
    SET project_id = NULL
    WHERE COALESCE("sourceType", 'native-yolo') = 'native-yolo'
      AND (
        folder = $1 OR folder LIKE $2 ESCAPE '\\'
        OR ($3::text IS NOT NULL AND "imageUrl" LIKE $3 ESCAPE '\\')
      )
  `,
    [norm, likePat, imgLike]
  );
  return res.rowCount ?? 0;
}

/** PG 맵에서 folderName에 해당하는 가장 긴 접두 매칭 project_id (동기화 시 삽입용) */
export async function loadFolderProjectPrefixes(
  client: PoolClient
): Promise<Array<{ folder: string; project_id: string }>> {
  const res = await client.query<{ folder: string; project_id: string }>(
    `SELECT folder, project_id FROM folder_project_map`
  );
  return res.rows
    .map((r) => ({
      folder: String(r.folder || '').replace(/\\/g, '/').replace(/\/+$/, ''),
      project_id: String(r.project_id || '')
    }))
    .filter((r) => r.folder && r.project_id)
    .sort((a, b) => b.folder.length - a.folder.length);
}

export function resolveProjectIdForFolderName(
  prefixes: Array<{ folder: string; project_id: string }>,
  folderName: string
): string | null {
  const n = String(folderName || '').replace(/\\/g, '/');
  for (const row of prefixes) {
    if (n === row.folder || n.startsWith(row.folder + '/')) return row.project_id;
  }
  return null;
}

/** native-yolo task 서브트리에 작업자 배정 (folder 접두 + 디스크 경로와 맞는 imageUrl) */
export async function propagateAssignedWorkerToNativeSubtree(
  client: PoolClient,
  folderNorm: string,
  assignee: string | null,
  lastUpdated: number
): Promise<number> {
  const norm = String(folderNorm || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm) return 0;
  const likePat = escapeSqlLikePatternPrefix(norm);
  const imgLike = datasetsRelPathToImageUrlLikePrefix(norm);
  const res = await client.query(
    `
    UPDATE tasks
    SET "assignedWorker" = $1, "lastUpdated" = $2
    WHERE COALESCE("sourceType", 'native-yolo') = 'native-yolo'
      AND (
        folder = $3 OR folder LIKE $4 ESCAPE '\\'
        OR ($5::text IS NOT NULL AND "imageUrl" LIKE $5 ESCAPE '\\')
      )
  `,
    [assignee, lastUpdated, norm, likePat, imgLike]
  );
  return res.rowCount ?? 0;
}

/** vlm_tasks 서브트리 배정 (folder 접두 + imageUrl) */
export async function propagateAssignedWorkerToVlmSubtree(
  client: PoolClient,
  folderNorm: string,
  assignee: string | null,
  lastUpdated: number
): Promise<number> {
  const norm = String(folderNorm || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm) return 0;
  const likePat = escapeSqlLikePatternPrefix(norm);
  const imgLike = datasetsRelPathToImageUrlLikePrefix(norm);
  const res = await client.query(
    `
    UPDATE vlm_tasks
    SET "assignedWorker" = $1, "lastUpdated" = $2
    WHERE folder = $3 OR folder LIKE $4 ESCAPE '\\'
       OR ($5::text IS NOT NULL AND "imageUrl" LIKE $5 ESCAPE '\\')
  `,
    [assignee, lastUpdated, norm, likePat, imgLike]
  );
  return res.rowCount ?? 0;
}
